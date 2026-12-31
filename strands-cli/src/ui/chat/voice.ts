import type { ChatController } from './controller.js'
import type { ChatPanelRow, ChatVoiceStore, NewChatPanel } from './types.js'
import type { ChatTurn } from '../../agent/types.js'
import { errorMessage } from '../../terminal/text.js'
import type { VoiceReadiness } from '../../agent/voice-readiness.js'
import { canDownloadUv } from '../../agent/voice-uv.js'
import {
  VOICE_MODEL_OPTIONS,
  VOICE_PROVIDERS,
  type VoiceId,
  type VoiceInput,
  type VoiceProvider,
  type VoiceSupervisorRequest,
  voiceErrorText,
  voiceGroups,
} from '../../agent/voice.js'
import { VOICE_CHECK, VOICE_INSTALL } from './panel-state.js'
import { conversationStatus } from './state.js'

const PROVIDER_LABELS: Record<VoiceProvider, string> = { bedrock: 'Nova', openai: 'OpenAI', google: 'Gemini' }

const ENDPOINTING_OPTIONS = [
  { label: 'Fast', value: 'HIGH' },
  { label: 'Balanced', value: 'MEDIUM' },
  { label: 'Patient', value: 'LOW' },
] as const

type RunCommand = (command: readonly string[]) => Promise<void>

export class ConversationVoice {
  readonly store?: ChatVoiceStore
  snapshot: ReturnType<VoiceInput['getSnapshot']> | undefined
  private readonly _listeners = new Set<() => void>()
  private readonly _voiceUnsubscribers: (() => void)[] = []
  /**
   * Goes to the chat that takes over the session. `requests` counts what the user asked of voice, so that a check that
   * ends late does not undo a newer request.
   */
  private _shared = { paused: false, requests: 0 }
  private _onChange = (): void => {}
  /** What the setup panel is about, and whether voice was asked to start. */
  private _need: { readiness: VoiceReadiness; start: boolean } | undefined
  private _runCommand: RunCommand | undefined

  constructor(
    private _voice: VoiceInput | undefined,
    private readonly _active: () => { id: string; controller: ChatController },
    private readonly _panels: {
      panel(panel?: NewChatPanel): void
      openKind(): string | undefined
      error(title: string, label: string, message: string): void
    }
  ) {
    this.snapshot = _voice?.getSnapshot()
    if (_voice) {
      this.store = {
        subscribe: (listener): (() => void) => {
          this._listeners.add(listener)
          return () => {
            this._listeners.delete(listener)
          }
        },
        getSnapshot: (): ReturnType<VoiceInput['getSnapshot']> => this.snapshot!,
      }
    }
  }

  connect(onChange: () => void): void {
    this._onChange = onChange
    if (this._voice) {
      this._voiceUnsubscribers.push(
        this._voice.subscribe(() => {
          const previous = this.snapshot!
          this.snapshot = this._voice!.getSnapshot()
          for (const listener of this._listeners) {
            listener()
          }
          if (sameVoiceState(previous, this.snapshot)) {
            return
          }
          onChange()
          // Voice can fail minutes after it was turned on, so leave a panel that the user opened since then in place.
          if (this.snapshot.status === 'error' && previous.status !== 'error' && this._mayOpenPanel()) {
            this._panels.error('voice failed', '/voice', voiceErrorText(this.snapshot))
          }
        }),
        this._voice.onSupervisorRequest((request) => {
          this._handleSupervisorRequest(request)
        })
      )
    }
  }

  attachCommandRunner(run: RunCommand): () => void {
    this._runCommand = run
    return () => {
      if (this._runCommand === run) this._runCommand = undefined
    }
  }

  /** After a change in the setup, an earlier error, such as a missing key, may no longer be true. */
  pauseInput(setupChanged = false): () => void {
    if (setupChanged && this.snapshot?.status === 'error') void this.stop()
    const shared = this._shared
    shared.paused = true
    return (): void => {
      shared.paused = false
    }
  }

  /** Go on with the session of the chat that this one replaces. That chat no longer hears or answers it. */
  adopt(previous: ConversationVoice): void {
    const voice = previous._voice
    if (!voice || !this._voice) return
    previous.disconnect()
    previous._voice = undefined
    this.disconnect()
    void this._voice.dispose()
    this._voice = voice
    this._shared = previous._shared
    this.connect(this._onChange)
    this.snapshot = voice.getSnapshot()
    this._onChange()
  }

  async handleCommand(argument: string): Promise<void> {
    if (!this._voice) {
      this._panels.error('voice unavailable', '/voice', 'This build does not include voice.')
      return
    }
    const action = argument.trim().toLowerCase()
    if (action === 'off') {
      this._panels.panel()
      await this.stop()
      return
    }
    if (!action || action === 'status') {
      if (this._on) this._panels.panel(this._settings())
      else await this._open(this._voice, false)
      return
    }
    if (action !== 'on') {
      this._panels.error(
        'unknown voice command',
        `/voice ${argument}`,
        'Use /voice, /voice on, /voice off, or /voice status.'
      )
      return
    }

    this._panels.panel()
    if (!this._on) await this._open(this._voice, true)
  }

  async handlePanelAction(value: string): Promise<boolean> {
    if (!this._voice) {
      return false
    }
    const [action, selected] = value.split('=')
    try {
      switch (action) {
        case 'voice:enabled': {
          if (selected !== undefined && selected !== 'on' && selected !== 'off') return false
          const active = this._on
          const enabled = selected === undefined ? !active : selected === 'on'
          if (enabled !== active) {
            await (enabled ? this._voice.start() : this._voice.stop())
          }
          return true
        }
        case VOICE_INSTALL:
          return await this._install(this._voice)
        case VOICE_CHECK:
          await this._open(this._voice, this._need?.start ?? false, this._need?.readiness)
          return true
        case 'voice:endpointing': {
          const sensitivity = ENDPOINTING_OPTIONS.find((option) => option.value === selected)?.value
          return sensitivity ? await this._voice.setEndpointingSensitivity(sensitivity) : false
        }
        case 'voice:provider': {
          const provider = VOICE_PROVIDERS.find((provider) => provider === selected)
          return provider ? await this._voice.setProvider(provider) : false
        }
        case 'voice:model':
          return selected ? await this._voice.setModel(selected) : false
        case 'voice:voice':
          return selected ? await this._voice.setVoice(selected) : false
        default:
          return false
      }
    } catch {
      // The status of voice says why.
      return false
    }
  }

  /** Start voice or open its settings, or show what it needs first. `tried` is what an install was meant to bring. */
  private async _open(voice: VoiceInput, start: boolean, tried?: VoiceReadiness): Promise<void> {
    const request = ++this._shared.requests
    const replaced = this._panels.openKind()
    const readiness = await voice.checkReadiness()
    if (request !== this._shared.requests) return
    const open = this._panels.openKind()
    // Closing the setup panel takes the request back.
    if (replaced === 'voice-setup' && open !== replaced) return
    if (!readiness.missing && start) {
      if (open === 'voice-setup') this._panels.panel()
      // The status of voice says why it failed.
      await voice.start().catch(() => {})
      return
    }
    if (readiness.missing) this._need = { readiness, start }
    if (open !== replaced && !this._mayOpenPanel()) return
    const problem = tried?.missing === readiness.missing ? (tried?.command ? INSTALL_FAILED : STILL_MISSING) : undefined
    this._panels.panel(readiness.missing ? setupPanel(readiness, start, problem) : this._settings())
  }

  private async _install(voice: VoiceInput): Promise<boolean> {
    const need = this._need
    if (!need) return false
    const { readiness } = need
    // Another Enter must not install it again before the check after it ends.
    this._need = undefined
    if (readiness.command) {
      if (!this._runCommand) return false
      await this._runCommand(readiness.command)
    } else if (!(await this._download(voice, need))) {
      return true
    }
    // Voice can have been asked for again during a download, with or without starting it.
    await this._open(voice, (this._need ?? need).start, readiness)
    return true
  }

  /** Whether uv is there and still wanted. Closing the panel takes the request back, but lets the download finish. */
  private async _download(voice: VoiceInput, need: { readiness: VoiceReadiness; start: boolean }): Promise<boolean> {
    const wanted = (): boolean => this._panels.openKind() === 'voice-setup'
    try {
      await voice.downloadUv((percent) => {
        if (wanted()) this._panels.panel(downloadPanel(percent, need.start))
      })
      return wanted()
    } catch (error) {
      if (wanted()) {
        this._need = need
        this._panels.panel(setupPanel(need.readiness, need.start, errorMessage(error)))
      }
      return false
    }
  }

  private _mayOpenPanel(): boolean {
    return [undefined, 'voice', 'voice-setup'].includes(this._panels.openKind())
  }

  private _settings(): NewChatPanel {
    return { kind: 'voice', title: 'Voice', rows: this.rows() }
  }

  private get _on(): boolean {
    const status = this._voice?.getSnapshot().status
    return status !== undefined && status !== 'off' && status !== 'error'
  }

  rows(): ChatPanelRow[] {
    if (!this._voice) {
      return []
    }
    const voice = this._voice.getSnapshot()
    return [
      {
        label: 'Voice',
        description: voice.status,
        value: 'voice:enabled',
        control: {
          kind: 'segmented',
          options: [
            { label: 'Off', value: 'off', active: !this._on },
            { label: 'On', value: 'on', active: this._on },
          ],
        },
      },
      {
        label: 'provider',
        description: PROVIDER_LABELS[voice.provider],
        value: 'voice:provider',
        section: 'Voice',
        control: {
          kind: 'segmented',
          options: VOICE_PROVIDERS.map((provider) => ({
            label: PROVIDER_LABELS[provider],
            value: provider,
            ...(voice.provider === provider ? { active: true } : {}),
          })),
        },
      },
      ...modelRows(voice.provider, voice.model),
      ...voiceRows(voice.provider, voice.voice),
      {
        label: 'end of turn',
        description: {
          HIGH: 'fast',
          MEDIUM: 'balanced',
          LOW: 'patient',
        }[voice.endpointingSensitivity],
        value: 'voice:endpointing',
        section: 'Listening',
        control: {
          kind: 'segmented',
          options: ENDPOINTING_OPTIONS.map((option) => ({
            ...option,
            ...(voice.endpointingSensitivity === option.value ? { active: true } : {}),
          })),
        },
      },
    ]
  }

  followConversation(controller: ChatController, isActive: () => boolean): () => void {
    // A fork, a saved session, and a reload bring answers that were already spoken or are old.
    let narratedTurnId = controller.getSnapshot().completedTurns.at(-1)?.id
    return (): void => {
      const snapshot = controller.getSnapshot()
      const turn = snapshot.activeTurn ?? snapshot.completedTurns.at(-1)
      // The turns after /clear have the ids of the ones before it.
      if (!turn) narratedTurnId = undefined
      if (!turn || turn.status === 'running' || narratedTurnId === turn.id) {
        return
      }
      narratedTurnId = turn.id

      if (!this._voice || !this._on || !isActive() || turn.source === 'background' || turn.status === 'cancelled') {
        return
      }
      const narration = harnessNarration(turn)
      if (narration) {
        this._voice.narrate(narration)
      }
    }
  }

  toggleMuted(): boolean {
    return this._voice?.toggleMuted() ?? false
  }

  stop(): Promise<void> | undefined {
    this._shared.requests++
    return this._voice?.stop()
  }

  disconnect(): void {
    for (const unsubscribe of this._voiceUnsubscribers) {
      unsubscribe()
    }
    this._voiceUnsubscribers.length = 0
  }

  dispose(): Promise<void> {
    if (!this._voice) return Promise.resolve()
    this._shared.requests++
    return this._voice.dispose()
  }

  clearListeners(): void {
    this._listeners.clear()
  }

  private _handleSupervisorRequest(request: VoiceSupervisorRequest): void {
    if (!this._voice) {
      return
    }
    try {
      if (this._shared.paused) {
        throw new Error('The harness agent is reloading. Try again after the reload finishes.')
      }
      const result =
        request.action === 'get_current_work'
          ? this._currentWork()
          : request.action === 'cancel_current_work'
            ? this._cancelCurrentWork()
            : this._delegate(request.instruction)
      this._voice.resolveSupervisorRequest(request.requestId, { ok: true, result })
    } catch (error) {
      this._voice.resolveSupervisorRequest(request.requestId, { ok: false, error: errorMessage(error) })
    }
  }

  private _currentWork(): Record<string, unknown> {
    const { controller } = this._active()
    const snapshot = controller.getSnapshot()
    const turn = snapshot.activeTurn
    const lastTurn = snapshot.completedTurns.at(-1)
    return {
      conversation: controller.backend.name,
      status: conversationStatus(snapshot).label,
      ...(turn ? { active_request: spokenExcerpt(turn.prompt) } : {}),
      active_tools:
        turn?.entries.flatMap((entry) => (entry.type === 'tool' && entry.status === 'running' ? [entry.name] : [])) ??
        [],
      queued_requests: snapshot.queuedPrompts.length,
      pending_steering: snapshot.pendingSteering.length,
      background_tasks: snapshot.tasks
        .filter((task) => !['completed', 'failed', 'cancelled'].includes(task.status))
        .map((task) => ({ label: task.label, status: task.status })),
      ...(lastTurn ? { latest_result: spokenExcerpt(harnessNarration(lastTurn), 800) } : {}),
    }
  }

  private _delegate(instruction: string | undefined): Record<string, unknown> {
    const request = instruction?.trim()
    if (!request) {
      throw new Error('The voice delegation did not include an instruction.')
    }
    const { controller } = this._active()
    if (controller.getSnapshot().status === 'closed') {
      throw new Error('The active harness conversation is closed.')
    }
    const queued = controller.busy
    void controller.submit(request).catch((error: unknown) => {
      this._voice?.narrate(`The delegated harness request failed: ${errorMessage(error)}`)
    })
    return {
      accepted: true,
      state: queued ? 'queued' : 'started',
      conversation: controller.backend.name,
    }
  }

  private _cancelCurrentWork(): Record<string, unknown> {
    const { controller } = this._active()
    const cancelled = controller.cancel()
    return {
      cancelled,
      state: cancelled ? 'cancelled' : 'idle',
      conversation: controller.backend.name,
    }
  }
}

function sameVoiceState(
  left: ReturnType<VoiceInput['getSnapshot']>,
  right: ReturnType<VoiceInput['getSnapshot']>
): boolean {
  return (
    left.status === right.status &&
    left.muted === right.muted &&
    left.endpointingSensitivity === right.endpointingSensitivity &&
    left.provider === right.provider &&
    left.voice === right.voice &&
    left.model === right.model &&
    left.message === right.message &&
    left.notice === right.notice
  )
}

const STILL_MISSING = 'Still not found.'
const INSTALL_FAILED = "The install didn't finish. You can try again."

const UV_SITE = 'https://docs.astral.sh/uv'

/** A terminal carries only text, so the sound of the user's own computer does not reach a remote one. */
const NOT_LOCAL: NewChatPanel = {
  kind: 'voice-setup',
  title: 'Voice needs a local microphone',
  body: "It doesn't work over SSH or in the cloud.",
  rows: [],
}

function setupPanel({ missing, command, remote }: VoiceReadiness, start: boolean, problem?: string): NewChatPanel {
  if (missing === 'sound' || (missing === 'microphone' && remote)) return NOT_LOCAL
  const kind = 'voice-setup'
  const title = 'Set up voice'
  const checkAgain = [{ label: 'Check again', description: '', value: VOICE_CHECK }]
  const failed = problem ? { note: { text: problem, tone: 'danger' as const } } : {}
  if (missing === 'microphone') {
    return { kind, title: 'No microphone found', body: 'Connect one to use voice.', rows: checkAgain, ...failed }
  }
  if (missing === 'uv') {
    if (!canDownloadUv) {
      const body = 'Voice needs uv to download its speech packages.'
      return { kind, title, body, detail: `Get it at ${UV_SITE}`, rows: checkAgain, ...failed }
    }
    return {
      kind,
      title,
      body: 'Voice needs a one-time download of about 100 MB.',
      detail: problem ? `Or install uv yourself: ${UV_SITE}` : 'It brings uv, Python, and speech packages.',
      rows: [{ label: 'Download', description: '', value: VOICE_INSTALL }],
      ...turnsOn(start),
      ...failed,
    }
  }
  const body = 'Voice needs a sound library to use your microphone and speaker.'
  if (!command) {
    const detail = "Install libpulse.so.0 from your system's packages"
    return { kind, title, body, detail, rows: checkAgain, ...failed }
  }
  return {
    kind,
    title,
    body,
    command: command.join(' '),
    rows: [{ label: 'Install', description: '', value: VOICE_INSTALL }],
    ...turnsOn(start),
    ...failed,
  }
}

function downloadPanel(percent: number, start: boolean): NewChatPanel {
  const body = `Downloading uv: ${percent}%`
  return { kind: 'voice-setup', title: 'Set up voice', body, rows: [], ...turnsOn(start) }
}

function turnsOn(start: boolean): { note?: { text: string; tone: 'muted' } } {
  return start ? { note: { text: 'Voice turns on when this finishes.', tone: 'muted' } } : {}
}

function modelRows(provider: VoiceProvider, activeModel: string): ChatPanelRow[] {
  return VOICE_MODEL_OPTIONS[provider].map((model) => ({
    label: model.label,
    description: model.value,
    value: `voice:model=${model.value}`,
    section: 'Model',
    ...(model.value === activeModel
      ? {
          current: true,
          badge: { text: 'current', tone: 'success' as const },
        }
      : {}),
  }))
}

function harnessNarration(turn: ChatTurn): string {
  if (turn.status === 'error') {
    return `The harness request failed: ${turn.error ?? 'Unknown error'}`
  }
  return turn.entries
    .filter((entry) => entry.type === 'assistant')
    .map((entry) => entry.text)
    .join('\n\n')
    .trim()
}

function spokenExcerpt(text: string, limit = 400): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit - 3)}...`
}

function voiceRows(provider: VoiceProvider, activeVoice: VoiceId): ChatPanelRow[] {
  return voiceGroups(provider).map(([label, voices]) => ({
    label,
    description: voices.join(' / '),
    value: 'voice:voice',
    section: 'Voice',
    control: {
      kind: 'segmented',
      options: voices.map((voice) => ({
        label: voice,
        value: voice,
        ...(voice === activeVoice ? { active: true } : {}),
      })),
    },
  }))
}
