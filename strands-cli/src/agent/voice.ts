import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import { errorMessage } from '../terminal/text.js'
import { terminateProcessTree } from '../terminal/process-tree.js'
import { checkVoiceReadiness, type VoiceReadiness } from './voice-readiness.js'
import { findUv, setupFailure, setupProgress, technicalDetail, UV_MISSING, voiceEnvironment } from './voice-setup.js'
import { downloadUv } from './voice-uv.js'

// A first start downloads Python and packages. The limit restarts whenever uv reports progress.
const DEFAULT_SETUP_TIMEOUT_MS = 600_000
const SETUP_NOTICE_DELAY_MS = 3_000
const DEFAULT_START_TIMEOUT_MS = 30_000
const DEFAULT_INPUT_TIMEOUT_MS = 30_000
const DEFAULT_STOP_TIMEOUT_MS = 2_000
const STDERR_LIMIT = 8_000
const FIRST_SETUP = 'Setting up voice for first use'
const START_FAILED = 'Voice could not be started. Try /voice on again.'
const MICROPHONE_SILENT =
  process.platform === 'darwin'
    ? 'No sound from the microphone: check Sound and Microphone in System Settings'
    : 'No sound from the microphone: check your sound settings'
export const VOICE_METER_WIDTH = 14

export function voiceMeterFill(inputLevel: number): number {
  return Math.max(0, Math.min(VOICE_METER_WIDTH, Math.round(inputLevel * VOICE_METER_WIDTH)))
}

type VoiceSessionStatus = 'off' | 'connecting' | 'listening' | 'hearing' | 'speaking' | 'muted' | 'error'

export type VoiceEndpointingSensitivity = 'HIGH' | 'MEDIUM' | 'LOW'

export const VOICE_PROVIDERS = ['bedrock', 'openai', 'google'] as const

export type VoiceProvider = (typeof VOICE_PROVIDERS)[number]

/** The models of each provider, its default first. */
export const VOICE_MODEL_OPTIONS = {
  bedrock: [{ label: 'Nova 2.5 Sonic', value: 'amazon.nova-2-5-sonic' }],
  openai: [{ label: 'GPT Realtime 2.1', value: 'gpt-realtime-2.1' }],
  google: [{ label: 'Gemini Live 1', value: 'gemini-live-1' }],
} as const satisfies Record<VoiceProvider, readonly { label: string; value: string }[]>

/** The voices of each provider, under the label that `/voice` shows them with. */
const VOICES = {
  bedrock: {
    'English (US)': ['tiffany', 'matthew'],
    'English (GB)': ['amy'],
    French: ['ambre', 'florian'],
    Italian: ['beatrice', 'lorenzo'],
    German: ['greta', 'lennart'],
    Spanish: ['lupe', 'carlos'],
  },
  openai: {
    OpenAI: ['alloy', 'coral'],
    More: ['sage', 'verse'],
  },
  google: {
    Bright: ['Zephyr', 'Autonoe'],
    Upbeat: ['Puck', 'Laomedeia'],
    Firm: ['Kore', 'Orus'],
    Smooth: ['Algieba', 'Despina'],
    Informative: ['Charon', 'Rasalgethi'],
  },
} as const satisfies Record<VoiceProvider, Record<string, readonly string[]>>

type VoicesOf<Groups> = Groups extends Record<string, readonly (infer Voice)[]> ? Voice : never
export type VoiceId = VoicesOf<(typeof VOICES)[VoiceProvider]>

export function voiceGroups(provider: VoiceProvider): [label: string, voices: readonly VoiceId[]][] {
  return Object.entries(VOICES[provider])
}

const DEFAULT_VOICE_BY_PROVIDER = {
  bedrock: 'tiffany',
  openai: 'coral',
  google: 'Zephyr',
} as const satisfies Record<VoiceProvider, VoiceId>

export type VoiceSupervisorAction = 'get_current_work' | 'send_instruction' | 'cancel_current_work'

export interface VoiceSupervisorRequest {
  requestId: string
  action: VoiceSupervisorAction
  instruction?: string
}

export type VoiceSupervisorResponse = { ok: true; result: unknown } | { ok: false; error: string }

export interface VoiceSessionSnapshot {
  status: VoiceSessionStatus
  muted: boolean
  inputLevel: number
  endpointingSensitivity: VoiceEndpointingSensitivity
  provider: VoiceProvider
  voice: VoiceId
  model: string
  /** Why voice stopped and what to do next. */
  message?: string
  /** The technical error behind `message`, for a bug report. */
  detail?: string
  /** What to know while voice runs, such as a first-time setup. */
  notice?: string
}

export interface VoiceInput {
  readonly subscribe: (listener: () => void) => () => void
  readonly onSupervisorRequest: (listener: (request: VoiceSupervisorRequest) => void) => () => void
  getSnapshot(): VoiceSessionSnapshot
  /** Whether voice can start on this machine. */
  checkReadiness(): Promise<VoiceReadiness>
  /** Download uv for voice alone. Rejects with a message for the user. */
  downloadUv(onProgress: (percent: number) => void): Promise<void>
  /** Rejects when voice fails. The status is then 'error' and says why. */
  start(): Promise<void>
  stop(): Promise<void>
  narrate(text: string): boolean
  resolveSupervisorRequest(requestId: string, response: VoiceSupervisorResponse): boolean
  toggleMuted(): boolean
  setMuted(muted: boolean): boolean
  setEndpointingSensitivity(sensitivity: VoiceEndpointingSensitivity): Promise<boolean>
  setProvider(provider: VoiceProvider): Promise<boolean>
  /** Resolves to false when the provider does not have this model. */
  setModel(model: string): Promise<boolean>
  /** Resolves to false when the provider does not have this voice. */
  setVoice(voice: string): Promise<boolean>
  dispose(): Promise<void>
}

interface PythonVoiceSessionOptions {
  cwd?: string
  command?: string
  args?: readonly string[]
  env?: NodeJS.ProcessEnv
  setupTimeoutMs?: number
  setupNoticeDelayMs?: number
  startTimeoutMs?: number
  inputTimeoutMs?: number
  stopTimeoutMs?: number
}

interface SidecarEvent {
  type?: unknown
  role?: unknown
  current_transcript?: unknown
  is_final?: unknown
  model?: unknown
  message?: unknown
  detail?: unknown
  code?: unknown
  silent?: unknown
  level?: unknown
  reason?: unknown
  request_id?: unknown
  action?: unknown
  instruction?: unknown
}

type VoicePhase = 'preparing' | 'connecting' | 'opening-microphone' | 'connected'

/** What to say when nothing happens in a phase for too long. */
const NO_PROGRESS: Record<VoicePhase, string> = {
  preparing:
    'Setting up voice stopped making progress. Check your internet connection, then try /voice on again. Finished ' +
    'downloads are kept.',
  connecting: 'Voice timed out while connecting. Check your internet connection, then try /voice on again.',
  'opening-microphone':
    'Voice timed out while connecting. If your system is asking for microphone access, allow it, then try /voice on ' +
    'again.',
  connected:
    'The microphone stopped sending audio. It may have been disconnected. Check your input device, then try /voice ' +
    'on again.',
}

interface VoiceProcess {
  child: ChildProcessWithoutNullStreams
  generation: number
  phase: VoicePhase
  ready: Promise<void>
  finishStart(error?: Error): void
  timeout?: ReturnType<typeof setTimeout>
  setupNotice?: ReturnType<typeof setTimeout>
}

export class PythonVoiceSession implements VoiceInput {
  private readonly _listeners = new Set<() => void>()
  private readonly _supervisorListeners = new Set<(request: VoiceSupervisorRequest) => void>()
  private _snapshot: VoiceSessionSnapshot = {
    status: 'off',
    muted: false,
    inputLevel: 0,
    endpointingSensitivity: 'LOW',
    provider: 'bedrock',
    voice: 'tiffany',
    model: VOICE_MODEL_OPTIONS.bedrock[0].value,
  }
  private _process: VoiceProcess | undefined
  private _stdoutBuffer = ''
  private _stderr = ''
  private _desired = { enabled: false, generation: 0 }
  private _lifecycleTask: Promise<void> | undefined
  private _pendingNarrations: string[] = []
  private _notice: string | undefined
  private _uvDownload: Promise<void> | undefined
  private readonly _disposal = new AbortController()

  constructor(private readonly _options: PythonVoiceSessionOptions = {}) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener)
    return () => {
      this._listeners.delete(listener)
    }
  }

  readonly onSupervisorRequest = (listener: (request: VoiceSupervisorRequest) => void): (() => void) => {
    this._supervisorListeners.add(listener)
    return () => {
      this._supervisorListeners.delete(listener)
    }
  }

  getSnapshot(): VoiceSessionSnapshot {
    return { ...this._snapshot }
  }

  checkReadiness(): Promise<VoiceReadiness> {
    return checkVoiceReadiness({ ...process.env, ...this._options.env })
  }

  downloadUv(onProgress: (percent: number) => void): Promise<void> {
    const environment = { ...process.env, ...this._options.env }
    // The user can have installed it since the last check.
    if (findUv(environment)) return Promise.resolve()
    this._uvDownload ??= downloadUv(environment, this._disposal.signal, onProgress).finally(() => {
      this._uvDownload = undefined
    })
    return this._uvDownload
  }

  start(): Promise<void> {
    if (this._disposal.signal.aborted) {
      return Promise.reject(new Error('Voice session has been disposed.'))
    }
    if (this._desired.enabled) {
      return this._lifecycleTask ?? Promise.resolve()
    }
    return this._requestSession(true)
  }

  stop(): Promise<void> {
    return this._requestSession(false)
  }

  narrate(text: string): boolean {
    const clean = text.trim()
    if (!clean || !this._desired.enabled) {
      return false
    }
    if (this._pendingNarrations.length || !this._isCurrent(this._process)) {
      this._pendingNarrations.push(clean)
    } else {
      this._writeControl({ type: 'narrate', text: clean })
    }
    return true
  }

  resolveSupervisorRequest(requestId: string, response: VoiceSupervisorResponse): boolean {
    if (!this._isCurrent(this._process)) {
      return false
    }
    this._writeControl({ type: 'supervisor_result', request_id: requestId, ...response })
    return true
  }

  toggleMuted(): boolean {
    return this.setMuted(!this._snapshot.muted)
  }

  setMuted(muted: boolean): boolean {
    if (!this._desired.enabled) {
      return false
    }
    if (this._snapshot.muted === muted) {
      return true
    }
    this._writeControl({ type: 'set_muted', muted })
    this._setConnectedSnapshot('listening', muted)
    return true
  }

  setEndpointingSensitivity(sensitivity: VoiceEndpointingSensitivity): Promise<boolean> {
    return this._setModelOption('endpointingSensitivity', sensitivity)
  }

  async setProvider(provider: VoiceProvider): Promise<boolean> {
    if (this._snapshot.provider === provider) {
      return true
    }
    this._setSnapshot({
      status: this._statusAfterChange(),
      muted: this._snapshot.muted,
      provider,
      voice: DEFAULT_VOICE_BY_PROVIDER[provider],
      model: VOICE_MODEL_OPTIONS[provider][0].value,
    })
    if (this._desired.enabled) {
      await this._requestSession(true)
    }
    return true
  }

  async setModel(model: string): Promise<boolean> {
    const option = VOICE_MODEL_OPTIONS[this._snapshot.provider].find(({ value }) => value === model)
    return option !== undefined && this._setModelOption('model', option.value)
  }

  async setVoice(name: string): Promise<boolean> {
    const voice = voiceGroups(this._snapshot.provider)
      .flatMap(([, voices]) => voices)
      .find((voice) => voice === name)
    return voice !== undefined && this._setModelOption('voice', voice)
  }

  private async _setModelOption<K extends 'model' | 'voice' | 'endpointingSensitivity'>(
    key: K,
    value: VoiceSessionSnapshot[K]
  ): Promise<boolean> {
    if (this._snapshot[key] === value) {
      return true
    }
    this._setSnapshot({ ...this._snapshot, status: this._statusAfterChange(), [key]: value })
    if (this._desired.enabled) {
      await this._requestSession(true)
    }
    return true
  }

  /** A new choice clears an error, which was about the previous one. */
  private _statusAfterChange(): VoiceSessionStatus {
    return this._snapshot.status === 'error' ? 'off' : this._snapshot.status
  }

  async dispose(): Promise<void> {
    this._disposal.abort()
    await this.stop()
    this._listeners.clear()
    this._supervisorListeners.clear()
  }

  private _requestSession(enabled: boolean): Promise<void> {
    this._desired = { enabled, generation: this._desired.generation + 1 }
    if (!enabled) this._pendingNarrations.length = 0
    this._process?.finishStart()
    this._clearTimers(this._process)
    this._notice = undefined
    this._setSnapshot({
      status: enabled ? 'connecting' : 'off',
      muted: enabled && this._snapshot.muted,
      inputLevel: 0,
    })
    this._lifecycleTask ??= this._reconcile()
    return this._lifecycleTask
  }

  private async _reconcile(): Promise<void> {
    await Promise.resolve()
    try {
      while (true) {
        const current = this._process
        if (current && !this._isCurrent(current)) {
          await this._terminateChild(current)
          continue
        }
        if (!this._desired.enabled || current) {
          // Voice can fail right after it connects, before the caller of start hears of the connection.
          if (this._snapshot.status === 'error') throw new Error(voiceErrorText(this._snapshot))
          return
        }
        let attempt: VoiceProcess
        try {
          attempt = this._startProcess(this._desired.generation)
        } catch (error) {
          // Node throws instead of reporting some failures, such as a uv that is being updated.
          this._fail(START_FAILED, errorMessage(error))
          continue
        }
        try {
          await attempt.ready
        } catch (error) {
          await this._terminateChild(attempt)
          if (attempt.generation === this._desired.generation) {
            throw error
          }
        }
      }
    } finally {
      this._lifecycleTask = undefined
    }
  }

  private _startProcess(generation: number): VoiceProcess {
    this._stdoutBuffer = ''
    this._stderr = ''
    const environment = { ...process.env, ...this._options.env }
    const command = this._options.command ?? findUv(environment) ?? 'uv'
    const args = this._options.args ?? [
      'run',
      '--python',
      '3.13',
      resolveVoiceSidecarPath(),
      '--provider',
      this._snapshot.provider,
      '--endpointing-sensitivity',
      this._snapshot.endpointingSensitivity,
      '--model',
      this._snapshot.model,
      '--voice',
      this._snapshot.voice,
      ...(this._snapshot.muted ? ['--muted'] : []),
    ]
    const child = spawn(command, [...args], {
      cwd: this._options.cwd ?? process.cwd(),
      env: voiceEnvironment(environment),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    let finishStart!: VoiceProcess['finishStart']
    const ready = new Promise<void>((resolveStart, rejectStart) => {
      finishStart = (error?: Error): void => {
        if (error) {
          rejectStart(error)
        } else {
          resolveStart()
        }
      }
    })
    const attempt: VoiceProcess = { child, generation, phase: 'preparing', ready, finishStart }
    this._process = attempt
    this._watchProgress(attempt)
    attempt.setupNotice = setTimeout(() => {
      if (this._isCurrent(attempt) && !this._notice) this._setNotice(`${FIRST_SETUP} (can take a few minutes)`)
    }, this._options.setupNoticeDelayMs ?? SETUP_NOTICE_DELAY_MS)
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this._isCurrent(attempt)) this._readStdout(chunk)
    })
    child.stderr.on('data', (chunk: string) => {
      if (this._process !== attempt) return
      this._stderr = `${this._stderr}${chunk}`.slice(-STDERR_LIMIT)
      if (attempt.phase !== 'preparing' || !this._isCurrent(attempt)) return
      this._watchProgress(attempt)
      const progress = setupProgress(this._stderr)
      if (progress) this._setNotice(`${FIRST_SETUP}: ${progress}`)
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (this._isCurrent(attempt)) {
        this._fail(error.code === 'ENOENT' ? UV_MISSING : START_FAILED, error.message)
      }
    })
    // Not 'exit', after which the reason can still be on its way.
    child.once('close', (code, signal) => {
      if (this._isCurrent(attempt)) this._failAfterExit(attempt, code, signal)
    })
    return attempt
  }

  private async _terminateChild(attempt: VoiceProcess): Promise<void> {
    this._clearTimers(attempt)
    const { child } = attempt
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify({ type: 'stop' })}\n`)
    const timeout = this._options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
    // Until voice itself runs, only uv is listening, and it does not read the request to stop.
    if (!(await waitForExit(child, attempt.phase === 'preparing' ? 0 : timeout))) {
      await terminateProcessTree(child, timeout)
    }
    if (this._process === attempt) {
      this._process = undefined
    }
  }

  private _readStdout(chunk: string): void {
    this._stdoutBuffer += chunk
    const lines = this._stdoutBuffer.split('\n')
    this._stdoutBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!this._isCurrent(this._process)) return
      const event = parseEvent(line)
      if (event) {
        this._handleEvent(event)
      } else if (line.trim()) {
        // Shell wrappers and libraries can print here too. Keep it only to explain a later failure.
        this._stderr = `${this._stderr}${line}\n`.slice(-STDERR_LIMIT)
      }
    }
  }

  private _handleEvent(event: SidecarEvent): void {
    const { type } = event
    if (type === 'starting') {
      this._enterPhase(this._process!, 'connecting')
      this._setNotice(undefined)
      return
    }
    if (type === 'opening_microphone') {
      this._enterPhase(this._process!, 'opening-microphone')
      return
    }
    if (type === 'microphone_silent') {
      this._setNotice(event.silent === true ? MICROPHONE_SILENT : undefined)
      return
    }
    if (type === 'connection_start') {
      this._enterPhase(this._process!, 'connected')
      this._process!.finishStart()
      this._setSnapshot({
        status: this._snapshot.muted ? 'muted' : 'listening',
        muted: this._snapshot.muted,
        ...(typeof event.model === 'string' ? { model: event.model } : {}),
      })
      if (this._isCurrent(this._process)) {
        for (const text of this._pendingNarrations.splice(0)) {
          this._writeControl({ type: 'narrate', text })
        }
      }
      return
    }
    if (type === 'input_level' && typeof event.level === 'number' && Number.isFinite(event.level)) {
      if (this._process?.phase === 'connected') this._watchProgress(this._process)
      const inputLevel = Math.max(0, Math.min(1, event.level))
      const displayedInputLevel = this._snapshot.muted ? 0 : inputLevel
      if (voiceMeterFill(displayedInputLevel) === voiceMeterFill(this._snapshot.inputLevel)) {
        return
      }
      this._setSnapshot({
        ...this._snapshot,
        inputLevel: displayedInputLevel,
      })
      return
    }
    if (type === 'connection_restart') {
      this._enterPhase(this._process!, 'connecting')
      this._setConnectedSnapshot('connecting')
      return
    }
    if (type === 'speech_output_start') {
      this._setConnectedSnapshot('speaking')
      return
    }
    if (type === 'speech_output_complete' || type === 'speech_output_interrupted' || type === 'speech_output_stopped') {
      this._setConnectedSnapshot('listening')
      return
    }
    if (
      type === 'supervisor_request' &&
      typeof event.request_id === 'string' &&
      isVoiceSupervisorAction(event.action)
    ) {
      const request: VoiceSupervisorRequest = {
        requestId: event.request_id,
        action: event.action,
        ...(typeof event.instruction === 'string' ? { instruction: event.instruction } : {}),
      }
      for (const listener of this._supervisorListeners) {
        listener(request)
      }
      return
    }
    if (type === 'transcript' && event.role === 'user') {
      const transcript = typeof event.current_transcript === 'string' ? event.current_transcript.trim() : ''
      // Gemini and OpenAI can deliver the user's transcript after the reply has started playing.
      if (!transcript || this._snapshot.status === 'speaking') {
        return
      }
      if (event.is_final !== true) {
        this._setConnectedSnapshot('hearing')
        return
      }
      this._setConnectedSnapshot('listening')
      return
    }
    if (type === 'fatal_error') {
      const message = typeof event.message === 'string' ? event.message : 'Voice stopped. Try /voice on again.'
      this._fail(message, typeof event.detail === 'string' ? event.detail : '')
      return
    }
    if (type === 'connection_stop') {
      this._fail(
        'The voice service ended the conversation. Try /voice on again.',
        typeof event.reason === 'string' ? `Reason: ${event.reason}` : ''
      )
    }
  }

  private _writeControl(command: Record<string, unknown>): void {
    if (!this._isCurrent(this._process) || !this._process.child.stdin.writable) {
      return
    }
    this._process.child.stdin.write(`${JSON.stringify(command)}\n`)
  }

  private _fail(message: string, technical = this._stderr): void {
    this._desired = { ...this._desired, enabled: false }
    this._pendingNarrations.length = 0
    this._notice = undefined
    const detail = technicalDetail(technical)
    this._setSnapshot({
      status: 'error',
      muted: false,
      inputLevel: 0,
      message,
      ...(detail ? { detail } : {}),
    })
    this._process?.finishStart(new Error(voiceErrorText(this._snapshot)))
    this._lifecycleTask ??= this._reconcile()
    void this._lifecycleTask.catch(() => {})
  }

  private _failAfterExit(attempt: VoiceProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (attempt.phase === 'preparing') {
      this._fail(setupFailure(this._stderr))
      return
    }
    this._fail(
      attempt.phase === 'opening-microphone'
        ? 'Voice stopped while opening the microphone. Check that this terminal app is allowed to use it and that ' +
            'an input device is selected, then try /voice on again.'
        : 'Voice stopped unexpectedly. Try /voice on again.',
      `${this._stderr}\nThe voice process failed with ${signal ?? `exit code ${code ?? 'unknown'}`}.`
    )
  }

  private _isCurrent(attempt: VoiceProcess | undefined): attempt is VoiceProcess {
    return (
      attempt !== undefined &&
      this._process === attempt &&
      this._desired.enabled &&
      attempt.generation === this._desired.generation
    )
  }

  private _enterPhase(attempt: VoiceProcess, phase: VoicePhase): void {
    attempt.phase = phase
    clearTimeout(attempt.setupNotice)
    this._watchProgress(attempt)
  }

  private _watchProgress(attempt: VoiceProcess): void {
    clearTimeout(attempt.timeout)
    const limit = {
      preparing: this._options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS,
      connecting: this._options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
      'opening-microphone': this._options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
      connected: this._options.inputTimeoutMs ?? DEFAULT_INPUT_TIMEOUT_MS,
    }[attempt.phase]
    attempt.timeout = setTimeout(() => {
      if (this._isCurrent(attempt)) this._fail(NO_PROGRESS[attempt.phase])
    }, limit)
  }

  private _clearTimers(attempt: VoiceProcess | undefined): void {
    clearTimeout(attempt?.timeout)
    clearTimeout(attempt?.setupNotice)
  }

  private _setNotice(notice: string | undefined): void {
    if (this._notice === notice) return
    this._notice = notice
    this._setSnapshot(this._snapshot)
  }

  private _setConnectedSnapshot(status: VoiceSessionStatus, muted = this._snapshot.muted): void {
    this._setSnapshot({
      status:
        this._isCurrent(this._process) && this._process.phase === 'connected'
          ? muted
            ? 'muted'
            : status
          : 'connecting',
      muted,
      inputLevel: muted ? 0 : this._snapshot.inputLevel,
    })
  }

  private _setSnapshot(snapshot: Pick<VoiceSessionSnapshot, 'status' | 'muted'> & Partial<VoiceSessionSnapshot>): void {
    this._snapshot = {
      status: snapshot.status,
      muted: snapshot.muted,
      inputLevel: snapshot.inputLevel ?? this._snapshot.inputLevel,
      endpointingSensitivity: snapshot.endpointingSensitivity ?? this._snapshot.endpointingSensitivity,
      provider: snapshot.provider ?? this._snapshot.provider,
      voice: snapshot.voice ?? this._snapshot.voice,
      model: snapshot.model ?? this._snapshot.model,
      ...(snapshot.status === 'error' && snapshot.message ? { message: snapshot.message } : {}),
      ...(snapshot.status === 'error' && snapshot.detail ? { detail: snapshot.detail } : {}),
      ...(this._notice ? { notice: this._notice } : {}),
    }
    for (const listener of this._listeners) {
      listener()
    }
  }
}

function isVoiceSupervisorAction(value: unknown): value is VoiceSupervisorAction {
  return value === 'get_current_work' || value === 'send_instruction' || value === 'cancel_current_work'
}

export function resolveVoiceSidecarPath(moduleDirectory = import.meta.dirname): string {
  const candidates = [
    resolve(moduleDirectory, 'voice-sidecar.py'),
    resolve(moduleDirectory, '../../../src/agent/voice-sidecar.py'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!
}

/** The error with its technical detail, as shown in full. */
export function voiceErrorText({ message, detail }: Pick<VoiceSessionSnapshot, 'message' | 'detail'>): string {
  return [message, detail && `Details: ${detail}`].filter(Boolean).join('\n\n')
}

function parseEvent(line: string): SidecarEvent | undefined {
  try {
    const event: unknown = JSON.parse(line)
    return event && typeof event === 'object' ? event : undefined
  } catch {
    return undefined
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true)
  }
  return new Promise((resolveExit) => {
    const timeout = setTimeout(() => finish(false), timeoutMs)
    const onExit = (): void => finish(true)
    child.once('exit', onExit)

    function finish(exited: boolean): void {
      clearTimeout(timeout)
      child.off('exit', onExit)
      resolveExit(exited)
    }
  })
}
