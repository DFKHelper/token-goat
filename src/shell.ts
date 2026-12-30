// Resolve the shell used to run wrapped bash commands (`token-goat compress`).
//
// The pre-bash hook rewrites a Bash tool call into `token-goat compress -c '<cmd>'`, which re-runs <cmd> via spawnSync. On POSIX, spawnSync's `shell: true` uses /bin/sh, which is dash on Debian and Ubuntu and lacks brace expansion and `time`, so the wrapper runs the command under the user's bash or zsh instead. On Windows, `shell: true` uses cmd.exe (ComSpec), which cannot run the bash the harness wrote: $VAR expansion, $(...), 2>/dev/null redirects, and quoting all differ, so the command either fails ("The system cannot execute the specified program") or returns silently wrong output. This module locates the harness's bash so the wrapper runs <cmd> under the same interpreter that produced it.
//
// Target is Git-Bash / MSYS bash.exe, never the WSL launcher (System32\bash.exe or the WindowsApps alias): WSL bash runs in the Linux filesystem and would resolve the Windows cwd against the WSL root, behaving nothing like the harness. These functions run once per process (one compress invocation, or one PreToolUse hook), so the PATH scan is not memoized.

import * as fs from 'node:fs'
import * as path from 'node:path'

// Final path segments that mark a directory as a WSL bash.exe launcher rather than a real Git-Bash install. Matched as exact path segments (not substrings) so a directory merely containing "system32" in a longer name — e.g. system32-compat — is not wrongly excluded.
const WSL_LAUNCHER_SEGMENTS = new Set(['system32', 'syswow64', 'windowsapps'])

function isExecutable(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

export function resolveGitBashUserland(bash: string, isExe: (p: string) => boolean = isExecutable): string {
  if (!/[\\/]git[\\/]bin[\\/]bash\.exe$/i.test(bash)) return bash
  const direct = path.win32.join(path.win32.dirname(path.win32.dirname(bash)), 'usr', 'bin', 'bash.exe')
  return isExe(direct) ? direct : bash
}

// True when any path segment of *dir* is a known WSL-launcher directory. Splits on both separators via regex (not path.basename, which only splits the host platform's separator) so the check behaves identically when unit-tested on a POSIX runner with Windows-style paths. The two names an app-execution alias may carry for PowerShell: a zero-size alias for any other program (the `python.exe` one, which opens the Store) is never taken for it.
const POWERSHELL_ALIAS_NAMES = new Set(['pwsh.exe', 'powershell.exe'])

type StatFs = Pick<typeof fs, 'statSync' | 'lstatSync'>

// A Store app-execution alias (`pwsh.exe` under a WindowsApps folder) is a reparse point that `statSync` cannot open (EACCES or UNKNOWN) while `lstatSync` finds it, so isExecutable calls it no file. It is taken for PowerShell only when the entry is not a directory, is named pwsh.exe or powershell.exe, and sits in a WindowsApps folder or in a package folder directly under one.
export function isPowerShellExecutable(p: string, fsApi: StatFs = fs): boolean {
  try {
    return fsApi.statSync(p).isFile()
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EACCES' && code !== 'UNKNOWN') return false
  }
  if (!POWERSHELL_ALIAS_NAMES.has(path.basename(p).toLowerCase())) return false
  const dir = path.dirname(p)
  const inWindowsApps = path.basename(dir).toLowerCase() === 'windowsapps' || path.basename(path.dirname(dir)).toLowerCase() === 'windowsapps'
  if (!inWindowsApps) return false
  try {
    return !fsApi.lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

function isWslLauncherDir(dir: string): boolean {
  return dir
    .toLowerCase()
    .split(/[\\/]+/)
    .some((seg) => WSL_LAUNCHER_SEGMENTS.has(seg))
}

// Locate a Git-Bash / MSYS bash.exe from a Windows PATH value, skipping the WSL launchers. Exported for testing with a synthetic PATH; production calls it with process.env.PATH.
export function locateBashOnPath(
  pathValue: string | undefined,
  isExe: (p: string) => boolean = isExecutable,
): string | null {
  for (const dir of (pathValue ?? '').split(path.delimiter)) {
    if (!dir || isWslLauncherDir(dir)) continue
    const cand = path.join(dir, 'bash.exe')
    if (isExe(cand)) return resolveGitBashUserland(cand, isExe)
  }
  return null
}

// Known Git-for-Windows install roots, checked when PATH has no usable bash.
function knownGitBashPaths(): string[] {
  const localPrograms = process.env['LOCALAPPDATA']
    ? path.join(process.env['LOCALAPPDATA'], 'Programs')
    : undefined
  const bases = [
    process.env['ProgramFiles'],
    process.env['ProgramFiles(x86)'],
    process.env['ProgramW6432'],
    localPrograms,
  ]
  const out: string[] = []
  for (const base of bases) {
    if (!base) continue
    out.push(path.join(base, 'Git', 'bin', 'bash.exe'))
    out.push(path.join(base, 'Git', 'usr', 'bin', 'bash.exe'))
  }
  return out
}

// The Windows bash.exe to run wrapped commands under, or null if none is found (Windows only; returns null off-Windows because `shell: true` already selects a POSIX shell there). TOKEN_GOAT_BASH overrides the search for unusual installs.
export function resolveWindowsBash(): string | null {
  if (process.platform !== 'win32') return null
  const override = process.env['TOKEN_GOAT_BASH']
  if (override && isExecutable(override)) return resolveGitBashUserland(override)
  const onPath = locateBashOnPath(process.env['PATH'])
  if (onPath) return onPath
  for (const cand of knownGitBashPaths()) {
    if (isExecutable(cand)) return resolveGitBashUserland(cand)
  }
  return null
}

/** What wrappedShell reads, injectable so every platform's rows run anywhere. */
export interface WrappedShellInputs {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  isExe?: (p: string) => boolean
  windowsBash?: () => string | null
  /** The host the command runs for (a HarnessName); absent means the host is unknown and $SHELL applies. */
  host?: string
}

// Hosts shown to run their shell tool under bash whatever $SHELL says (Copilot CLI 1.0.129 names COPILOT_BASH_PATH and bash paths, no $SHELL); a host not listed keeps $SHELL.
const BASH_ONLY_HOSTS: ReadonlySet<string> = new Set(['copilot_cli'])

// The bash or zsh the user's own shell is: $SHELL when absolute, named bash or zsh, and present. Anything else (unset, relative, fish, dash, missing) falls through to the next choice.
function userShellFromEnv(env: NodeJS.ProcessEnv, isExe: (p: string) => boolean): string | null {
  const own = env['SHELL']
  if (!own || !own.startsWith('/')) return null
  const name = own.slice(own.lastIndexOf('/') + 1)
  return (name === 'bash' || name === 'zsh') && isExe(own) ? own : null
}

// A bash that exists: /bin/bash, then the first absolute PATH entry holding one.
function findPosixBash(env: NodeJS.ProcessEnv, isExe: (p: string) => boolean): string | null {
  if (isExe('/bin/bash')) return '/bin/bash'
  for (const dir of (env['PATH'] ?? '').split(':')) {
    if (!dir.startsWith('/')) continue
    const cand = path.posix.join(dir, 'bash')
    if (isExe(cand)) return cand
  }
  return null
}

// The value for spawnSync's `shell` option when running a wrapped command. POSIX: for a host in BASH_ONLY_HOSTS (Copilot CLI) its COPILOT_BASH_PATH or a bash that exists, never $SHELL; for any other host $SHELL when it is an existing bash or zsh, else a bash that exists (/bin/bash, then PATH), else `true` (/bin/sh, which is dash on Debian and Ubuntu and so lacks brace expansion). Windows: the resolved bash.exe, or `true` (cmd.exe) as a last resort when no bash is found — the rewrite hook declines in that case (see canRunWrappedShell), so the last-resort branch only applies to a direct `token-goat compress` invocation.
export function wrappedShell(inputs: WrappedShellInputs = {}): string | boolean {
  const platform = inputs.platform ?? process.platform
  if (platform === 'win32') return (inputs.windowsBash ?? resolveWindowsBash)() ?? true
  const env = inputs.env ?? process.env
  const isExe = inputs.isExe ?? isExecutable
  const host = inputs.host
  if (host !== undefined && BASH_ONLY_HOSTS.has(host)) {
    const told = env['COPILOT_BASH_PATH']
    if (host === 'copilot_cli' && told && told.startsWith('/') && isExe(told)) return told
    return findPosixBash(env, isExe) ?? true
  }
  return userShellFromEnv(env, isExe) ?? findPosixBash(env, isExe) ?? true
}

// Whether the compress-rewrite can run the inner command under a bash-compatible shell. POSIX always can (/bin/sh); Windows only when a bash.exe is resolvable. The rewrite hook gates on this so it never rewrites a command into a form that would run under cmd.exe.
export function canRunWrappedShell(): boolean {
  return process.platform !== 'win32' || resolveWindowsBash() !== null
}

// Resolve the PowerShell executable to run wrapped PowerShell commands under. Windows: checks TOKEN_GOAT_POWERSHELL/PWSH override, then PATH for pwsh.exe, then System32 WindowsPowerShell, falling back to powershell.exe. POSIX: checks TOKEN_GOAT_POWERSHELL/PWSH override, then PATH for pwsh, then standard install locations.
export function resolvePowerShell(
  env: NodeJS.ProcessEnv = process.env,
  isExe: (p: string) => boolean = (p) => isPowerShellExecutable(p, fsApi),
  fsApi: StatFs = fs,
): string {
  const override = env['TOKEN_GOAT_POWERSHELL'] || env['TOKEN_GOAT_PWSH']
  if (override && isExe(override)) return override

  if (process.platform === 'win32') {
    for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
      if (!dir) continue
      const cand = path.join(dir, 'pwsh.exe')
      if (isExe(cand)) return cand
    }
    const systemRoot = env['SystemRoot'] ?? env['windir'] ?? 'C:\\Windows'
    const defaultPs = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (isExe(defaultPs)) return defaultPs
    return 'powershell.exe'
  }

  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (!dir) continue
    const cand = path.join(dir, 'pwsh')
    if (isExe(cand)) return cand
  }
  for (const cand of ['/usr/bin/pwsh', '/usr/local/bin/pwsh', '/opt/microsoft/powershell/7/pwsh']) {
    if (isExe(cand)) return cand
  }
  return 'pwsh'
}

export function canRunPowerShell(
  env: NodeJS.ProcessEnv = process.env,
  isExe: (p: string) => boolean = isExecutable,
): boolean {
  if (process.platform === 'win32') return true
  try {
    const ps = resolvePowerShell(env, isExe)
    return isExe(ps)
  } catch {
    return false
  }
}


/** The arguments that run a PowerShell command without a profile and without waiting on input. */
export function powerShellCommandArgs(command: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-Command', command]
}
