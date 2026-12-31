/**
 * Sandbox helpers shared by the harness tools and plugins. Internal: not exported from the package barrel.
 *
 * `shellOf` tells which shell dialect a sandbox runs commands in. The Sandbox contract names none, so it
 * asks: PowerShell prints its edition (`Desktop` or `Core`), bash prints its version, and a POSIX `sh`
 * such as dash expands both unset variables to nothing. Probed once per sandbox.
 */

import type { Sandbox } from '@strands-agents/sdk'

/** @internal */
export type SandboxShell = 'sh' | 'bash' | 'powershell'

/** @internal Exported for tests. */
export const SHELL_PROBE = 'echo "${PSEdition}|${BASH_VERSION}"'
const shells = new WeakMap<Sandbox, SandboxShell>()

/** @internal The shell `sandbox` runs commands in, probed once per sandbox. */
export async function shellOf(sandbox: Sandbox): Promise<SandboxShell> {
  let shell = shells.get(sandbox)
  if (!shell) {
    // A cold powershell.exe start on a loaded Windows host can take longer than 10 s.
    const result = await sandbox.execute(SHELL_PROBE, { timeout: 30 })
    // A failed probe is inconclusive: answer `sh` for this call but probe again next time.
    if (result.exitCode !== 0) return 'sh'
    shell = dialect(result.stdout)
    shells.set(sandbox, shell)
  }
  return shell
}

const dialect = (probeOutput: string): SandboxShell => {
  const [edition, bashVersion = ''] = probeOutput.trim().split('|')
  if (edition === 'Desktop' || edition === 'Core') return 'powershell'
  return bashVersion ? 'bash' : 'sh'
}
