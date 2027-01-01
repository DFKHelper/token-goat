/** Recognising, reading and ending token-goat's own resident background processes (the worker daemon and the hook servers) by command line. A process counts only when its command line both names a resident entry (`--worker-daemon`, `hook-server run`) and names this install's launcher script, never on its name alone: a node process that is not ours must never be signalled. Imports only Node built-ins and the Windows helpers, so worker_lifecycle.ts can use it on a hook's eager path. */

import { type ChildProcess, type SpawnSyncReturns, spawnSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { hookBudgetMs } from './hook_budget.js'
import { nativeProcessInfo, splitQueryBudget } from './native_process_query.js'
import { GONE_BUDGET_MS, LEADER_TREE_END, cLocaleEnv, psBinary, stillRunning, type TreeEndSeam } from './process_gone.js'
import { powerShellTextQueryArgs, windowsPowerShellPath } from './windows_powershell.js'
import { windowsSystem32Exe } from './windows_system32.js'

export type ResidentKind = 'worker' | 'hook-server'

export const RESIDENT_MAX_OLD_SPACE_MB = 640

export function withResidentHeapCap(env: NodeJS.ProcessEnv, maxOldSpaceMb = RESIDENT_MAX_OLD_SPACE_MB): NodeJS.ProcessEnv {
  const nodeOptionsKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'node_options')
  const previousValues = nodeOptionsKeys.map((key) => env[key]).filter((value): value is string => value !== undefined)
  const previous = previousValues.length === 0 ? undefined : previousValues.join(' ')
  let foundHeapSize = false
  const normalizedOptions = (previous ?? '').replace(
    /(^|\s)--max-old-space-size(?:=(\S*)|\s+(\S+))?(?=\s|$)/gi,
    (_match, separator: string, equalsValue: string | undefined, spacedValue: string | undefined) => {
      foundHeapSize = true
      const rawValue = equalsValue ?? spacedValue
      const requestedMb = rawValue === undefined ? Number.NaN : Number(rawValue.replace(/^['"]|['"]$/g, ''))
      const boundedMb = Number.isSafeInteger(requestedMb) && requestedMb > 0
        ? Math.min(requestedMb, maxOldSpaceMb)
        : maxOldSpaceMb
      return `${separator}--max-old-space-size=${boundedMb}`
    },
  ).trim()
  const nextOptions = foundHeapSize
    ? normalizedOptions
    : [normalizedOptions, `--max-old-space-size=${maxOldSpaceMb}`].filter(Boolean).join(' ')
  const capped = { ...env }
  for (const key of nodeOptionsKeys) delete capped[key]
  capped['NODE_OPTIONS'] = nextOptions
  if (nextOptions !== (previous ?? '')) {
    capped['TG_SYNTHETIC_HEAP_CAP'] = '1'
    if (previous !== undefined) capped['TG_ORIG_NODE_OPTIONS'] = previous
    else delete capped['TG_ORIG_NODE_OPTIONS']
  }
  return capped
}

export function restoreCallerNodeOptions(env: NodeJS.ProcessEnv = process.env): void {
  if (env['TG_SYNTHETIC_HEAP_CAP'] !== '1') return

  const nodeOptionsKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'node_options')
  const original = env['TG_ORIG_NODE_OPTIONS']
  if (original === undefined) {
    for (const key of nodeOptionsKeys) delete env[key]
  } else {
    const key = nodeOptionsKeys[0] ?? 'NODE_OPTIONS'
    for (const duplicate of nodeOptionsKeys) {
      if (duplicate !== key) delete env[duplicate]
    }
    env[key] = original
  }
  delete env['TG_SYNTHETIC_HEAP_CAP']
  delete env['TG_ORIG_NODE_OPTIONS']
}

/** How long a one-process query or a taskkill may run. */
export const PROCESS_QUERY_TIMEOUT_MS = 15_000

/** The cap on one process query now: a hook's budget lowers it, never to 0 (Node's "no limit"). */
export function processQueryTimeoutMs(): number {
  const budget = hookBudgetMs()
  return budget === undefined ? PROCESS_QUERY_TIMEOUT_MS : Math.max(1, Math.min(PROCESS_QUERY_TIMEOUT_MS, budget))
}

/** Which resident token-goat process a command line starts, or null when it starts neither. */
export function residentKindOf(cmd: string): ResidentKind | null {
  if (/--worker-daemon(?![\w-])/.test(cmd)) return 'worker'
  if (/\bhook-server\s+run(?![\w-])/.test(cmd)) return 'hook-server'
  return null
}

/** The launcher path and kind of a resident command line, or null for any other line. */
export function residentLauncherOf(cmd: string): { launcher: string; kind: ResidentKind } | null {
  const rest = afterNodeExecutable(cmd)
  if (rest === null) return null
  const kind = /\s(--worker-daemon|hook-server\s+run)(?=\s|$)/.exec(rest)
  if (kind === null) return null
  const head = rest.slice(0, kind.index).trim()
  const quoted = /^(["'])(.*)\1$/.exec(head)
  const launcher = quoted === null ? head : (quoted[2] ?? '')
  if (launcher === '') return null
  return { launcher, kind: kind[1] === '--worker-daemon' ? 'worker' : 'hook-server' }
}

/** Determines whether a process command line belongs to one of token-goat's resident background processes (such as the detached indexer worker daemon or the detached hook server). */
export function isTokenGoatResidentProcess(cmd: string): boolean {
  return residentKindOf(cmd) !== null
}

function foldForMatch(text: string, platform: NodeJS.Platform = process.platform): string {
  const slashed = text.replace(/\\/g, '/')
  return platform === 'win32' ? slashed.toLowerCase() : slashed
}

/** The resident token that follows a launcher on a line: `--worker-daemon`, or `hook-server run`. */
const KIND_TOKEN = /\s+(?:--worker-daemon|hook-server\s+run)(?=\s|$)/

/** Splits the text after node into an unquoted launcher and what follows it. Windows keeps an unquoted launcher to its first space, as that system reads it. Elsewhere `ps` prints the arguments without quotes, so a launcher under a folder with a space runs up to the resident token. */
function splitUnquotedLauncher(text: string, platform: NodeJS.Platform): { script: string; tail: string } | null {
  const at = platform === 'win32' ? text.search(/\s/) : (KIND_TOKEN.exec(text)?.index ?? -1)
  if (at < 0) return null
  const script = text.slice(0, at)
  // A finished script name followed by an absolute path is a wrapper script that carries our launcher as an argument, not a folder with a space in its name.
  if (/\.(?:m?js|cjs)\s+(?:\/|[a-z]:[\\/])/i.test(script)) return null
  return { script, tail: text.slice(at) }
}

const NODE_EXECUTABLE = /^(?:node|nodejs)(?:\.exe)?$/i

/** What follows the executable in `cmd` when that executable is a node binary, else null. The executable is a quoted string, this process's own node path (which may hold spaces, and `ps` does not quote), or the first whitespace-free token; its last path segment must be node, so `sh -c ... node` is not node. */
function afterNodeExecutable(cmd: string): string | null {
  const text = cmd.trimStart()
  let exe: string
  let rest: string
  const quote = text[0]
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, 1)
    if (close < 0) return null
    exe = text.slice(1, close)
    rest = text.slice(close + 1)
  } else if (foldForMatch(text).startsWith(foldForMatch(process.execPath)) && /^\s/.test(text.slice(process.execPath.length))) {
    exe = process.execPath
    rest = text.slice(process.execPath.length)
  } else {
    const token = /^\S+/.exec(text)
    if (token === null) return null
    exe = token[0]
    rest = text.slice(exe.length)
  }
  if (rest !== '' && !/^\s/.test(rest)) return null
  return NODE_EXECUTABLE.test(exe.split(/[\\/]/).pop() ?? '') ? rest : null
}

/** True when `cmd` is exactly `node <entryScript> <kind token>` [more arguments]: argv[0] a node binary, argv[1] equal to the launcher of this install (slashes normalised, case ignored on Windows), and the next argument exactly `--worker-daemon` or `hook-server run`. A line that merely contains these words, as `grep -- --worker-daemon <launcher>` or `sh -c "... <launcher> --worker-daemon"` does, is not a resident process, and neither is one run from another install, so two installs sharing a machine never retire each other's processes. */
export function isResidentOfInstall(cmd: string, entryScript: string, kinds: readonly ResidentKind[], platform: NodeJS.Platform = process.platform): boolean {
  const rest = afterNodeExecutable(cmd)
  if (rest === null) return false
  const args = foldForMatch(rest.trimStart())
  const script = foldForMatch(entryScript)
  const quote = args[0] === '"' || args[0] === "'" ? args[0] : ''
  if (args.startsWith(script, quote.length)) {
    let tail = args.slice(quote.length + script.length)
    if (quote !== '') {
      if (tail[0] !== quote) return false
      tail = tail.slice(1)
    }
    if (!/^\s/.test(tail)) return false
    const kind = /^\s+(?:(--worker-daemon)|(hook-server\s+run))(?=\s|$)/.exec(tail)
    if (kind === null) return false
    return kinds.includes(kind[1] === undefined ? 'hook-server' : 'worker')
  }

  const text = rest.trimStart()
  let candidateScript: string
  let tail: string
  const candidateQuote = text[0] === '"' || text[0] === "'" ? text[0] : ''
  if (candidateQuote !== '') {
    const closingQuote = text.indexOf(candidateQuote, 1)
    if (closingQuote < 0) return false
    candidateScript = text.slice(1, closingQuote)
    tail = text.slice(closingQuote + 1)
  } else {
    const split = splitUnquotedLauncher(text, platform)
    if (split === null) return false
    candidateScript = split.script
    tail = split.tail
  }
  if (!/^\s/.test(tail)) return false
  const kindTail = foldForMatch(tail.trimStart())
  const worker = /^--worker-daemon(?=\s|$)/.test(kindTail)
  const hookServer = /^hook-server\s+run(?=\s|$)/.test(kindTail)
  const kind: ResidentKind | null = worker ? 'worker' : hookServer ? 'hook-server' : null
  if (kind === null || !kinds.includes(kind)) return false
  try {
    const realpath = fs.realpathSync.native ?? fs.realpathSync
    return foldForMatch(realpath(candidateScript)) === foldForMatch(realpath(entryScript))
  } catch {
    return false
  }
}

/** True when `cmd` launches a token-goat resident from any bundle using its immediate resident token. */
export function isResidentCommand(cmd: string, kinds: readonly ResidentKind[], platform: NodeJS.Platform = process.platform): boolean {
  const rest = afterNodeExecutable(cmd)
  if (rest === null) return false
  const text = rest.trimStart()
  let script: string
  let tail: string
  const quote = text[0] === '"' || text[0] === "'" ? text[0] : ''
  if (quote !== '') {
    const closingQuote = text.indexOf(quote, 1)
    if (closingQuote < 0) return false
    script = text.slice(1, closingQuote)
    tail = text.slice(closingQuote + 1)
  } else {
    const split = splitUnquotedLauncher(text, platform)
    if (split === null) return false
    script = split.script
    tail = split.tail
  }
  if (!/^\s/.test(tail)) return false
  const basename = foldForMatch(script.split(/[\\/]/).pop() ?? '')
  if (!['token-goat.mjs', 'token-goat.js', 'cli.js'].includes(basename)) return false
  const kindTail = foldForMatch(tail.trimStart())
  const worker = /^--worker-daemon(?=\s|$)/.test(kindTail)
  const hookServer = /^hook-server\s+run(?=\s|$)/.test(kindTail)
  const kind: ResidentKind | null = worker ? 'worker' : hookServer ? 'hook-server' : null
  return kind !== null && kinds.includes(kind)
}

/** Whether two data-dir spellings name one directory: resolved; case-folded on Windows, as foldForMatch. */
export function sameDataDir(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const key = (dir: string): string => (platform === 'win32' ? foldForMatch(path.resolve(dir), platform) : path.resolve(dir))
  return key(a) === key(b)
}

/** What asking the system for one process's command line found: the line (empty when the process exists but the system would not show it), that no such process exists, or that the question itself failed. A reader that folds the last two into one null is the bug class that let a failed query pass as a dead process. */
export type CommandLineQuery = { readonly status: 'found'; readonly commandLine: string } | { readonly status: 'gone' } | { readonly status: 'failed' }

const WINDOWS_GONE_MARK = 'gone'
const WINDOWS_FOUND_MARK = 'found:'

/** What one `ps -ww -o args= -p PID` run left behind: its exit status (null when it was killed or never started), trimmed stdout and raw stderr. */
export type PsRun = { readonly status: number | null; readonly stdout: string; readonly stderr: string }

/** Whether the kernel itself reports no process `pid`: `process.kill(pid, 0)` sends no signal and throws ESRCH only when there is no such process, while EPERM means the process exists and is not ours (Node's process.kill documents signal 0 as the existence test; kill(2) names ESRCH and EPERM). Any other throw, as a pid Node refuses, is not evidence of absence. */
export function processAbsentInKernel(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** Reads one POSIX `ps -p` run. Exit 0 is the command line. Exit 1 with nothing on stdout or stderr is the pid not existing, which Linux procps and the macOS ps (adv_cmds-237 ps.c: nkept == 0 reaches exit(1) after printheader, which prints nothing when every column header is empty) both do. macOS also exits 1 for a pid above its 99999 ceiling, but with "ps: process id too large: N" on stderr (adv_cmds-237 ps.c addelem_pid, then exit(1) on optfatal), which a bare stderr test reads as a failed query; there only the kernel's ESRCH, asked through `absentInKernel`, counts as proof of absence. Every other outcome stays failed, so a query that told us nothing is never taken for a dead process. */
export function classifyPosixPsRun(run: PsRun, platform: NodeJS.Platform, absentInKernel: () => boolean): CommandLineQuery {
  if (run.status === 0) return { status: 'found', commandLine: run.stdout }
  if (run.status !== 1 || run.stdout !== '') return { status: 'failed' }
  if (run.stderr.trim() === '') return { status: 'gone' }
  return platform === 'darwin' && absentInKernel() ? { status: 'gone' } : { status: 'failed' }
}

/** Looks up the command line of process `pid`, telling a process that does not exist from a query that did not work. Windows: the CIM row is absent for a gone process and an error stops the script (non-zero exit). POSIX: `ps -p` exits 1 with no output and no error text for a pid that does not exist, and anything else non-zero, or a spawn error, is a failure; macOS also exits 1 but names a pid above its 99999 ceiling on stderr, which {@link classifyPosixPsRun} settles by asking the kernel. */
export function queryProcessCommandLine(pid: number): CommandLineQuery {
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'gone' }
  const win = process.platform === 'win32'
  const budget = splitQueryBudget(processQueryTimeoutMs())
  // Windows: a pid the kernel no longer has is gone without starting PowerShell.
  if (win && processAbsentInKernel(pid)) return { status: 'gone' }
  // Windows: the packaged tg-hook answers first; PowerShell is asked only when it gives no exact answer.
  const native = win ? nativeProcessInfo(pid, budget.nativeMs) : null
  if (native?.status === 'gone') return { status: 'gone' }
  if (native?.status === 'found') return { status: 'found', commandLine: native.commandLine.trim() }
  const ps = win ? windowsPowerShellPath() : psBinary()
  if (ps === null) return { status: 'failed' }
  // The script's 'gone' and 'found:' are spelled out to match WINDOWS_GONE_MARK and WINDOWS_FOUND_MARK above, since the pid is the only value this template may interpolate (the hand-quoted-value guard). Windows PowerShell 5.1 writes a pipe in the console's OEM code page (437 here), where a launcher path with an accented or non-Latin character comes back as 0x82 or '?' and never matches the install's entry script; UTF-8 without a BOM is what the decode below reads.
  const script = `$ErrorActionPreference = 'Stop'; $id = ${pid}; $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id); if ($null -eq $p) { 'gone' } else { 'found:' + $p.CommandLine }`
  const args = win ? powerShellTextQueryArgs(script) : ['-ww', '-o', 'args=', '-p', String(pid)]
  const res = spawnSync(ps, args, { encoding: 'utf8', windowsHide: true, timeout: win ? budget.remainingMs() : processQueryTimeoutMs(), killSignal: 'SIGKILL' })
  if (res.error !== undefined) return { status: 'failed' }
  const out = res.stdout.trim()
  if (win) {
    if (res.status !== 0) return { status: 'failed' }
    if (out === WINDOWS_GONE_MARK) return { status: 'gone' }
    return out.startsWith(WINDOWS_FOUND_MARK) ? { status: 'found', commandLine: out.slice(WINDOWS_FOUND_MARK.length).trim() } : { status: 'failed' }
  }
  return classifyPosixPsRun({ status: res.status, stdout: out, stderr: res.stderr }, process.platform, () => processAbsentInKernel(pid))
}

/** Stands a reader that folds gone and failed into one null in for {@link queryProcessCommandLine}: null reads as gone, so a caller handed such a reader (a test seam) never sees a failure. */
export function lineReaderAsQuery(read: (pid: number) => string | null): (pid: number) => CommandLineQuery {
  return (pid) => {
    const line = read(pid)
    return line === null ? { status: 'gone' } : { status: 'found', commandLine: line }
  }
}

/** The usable command line of a query, or null when there is none. This folds gone and failed into one null, so use it only where neither outcome decides a kill or restart (an identity probe that leaves an unreadable process alone); a decision that acts on the process reads the `status` of {@link queryProcessCommandLine} itself. */
export function commandLineOf(query: CommandLineQuery): string | null {
  return query.status === 'found' && query.commandLine !== '' ? query.commandLine : null
}

/** Whether /proc lists processes here, which makes {@link zombiePids} a file read instead of a `ps` run. */
const HAS_PROCFS = process.platform === 'linux'

/** True when the text of /proc/PID/stat shows state Z: the state letter follows the last `)`, because the command name before it may itself hold parentheses and spaces. */
export function statIsZombie(stat: string): boolean {
  const close = stat.lastIndexOf(')')
  return close >= 0 && stat.slice(close + 2, close + 3) === 'Z'
}

/** The zombie pids in the rows `ps -o pid=,stat=` prints: a state starting with Z. */
export function zombiesInPsRows(stdout: string): number[] {
  return stdout.split('\n').flatMap((line) => {
    const row = /^\s*(\d+)\s+(\S+)/.exec(line)
    return row !== null && row[2]?.startsWith('Z') === true ? [Number(row[1])] : []
  })
}

/** The pids among `pids` that are zombies: exited but not yet reaped by their parent, which `kill(pid, 0)` still reports as alive. Reads /proc on Linux; elsewhere on POSIX runs one `ps` unless `cheapOnly`, which answers none there. Always none on Windows, which has no zombies. */
export function zombiePids(pids: readonly number[], cheapOnly: boolean): number[] {
  if (process.platform === 'win32' || pids.length === 0) return []
  if (HAS_PROCFS) {
    return pids.filter((pid) => {
      try {
        return statIsZombie(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))
      } catch {
        return false
      }
    })
  }
  if (cheapOnly) return []
  const ps = psBinary()
  if (ps === null) return []
  const res = spawnSync(ps, ['-o', 'pid=,stat=', '-p', pids.join(',')], { encoding: 'utf8', timeout: processQueryTimeoutMs(), killSignal: 'SIGKILL' })
  return res.error !== undefined || typeof res.stdout !== 'string' ? [] : zombiesInPsRows(res.stdout)
}

/** Polls the group for the sync budget after the leader exits; busy or unreadable once spent is a survivor. */
export async function terminateOwnedTree(child: ChildProcess, force: boolean): Promise<boolean> {
  const pid = child.pid
  if (pid === undefined || pid <= 1 || pid === process.pid) return false
  if (process.platform === 'win32') return terminateProcessTree(pid, force)
  const target = signalOwnedTree(pid, force ? 'SIGKILL' : 'SIGTERM')
  if (target === 'none') return force
  if (!force) return true
  if (child.exitCode === null && child.signalCode === null) await exitWithin(child, GONE_BUDGET_MS)
  if (target === 'leader') return child.exitCode !== null || child.signalCode !== null
  return stillRunning([pid], LEADER_TREE_END).length === 0
}

/** Signals the process group of pid, or pid alone when it leads no group, and reports which took the signal. */
function signalOwnedTree(pid: number, signal: NodeJS.Signals): 'group' | 'leader' | 'none' {
  try {
    process.kill(-pid, signal)
    return 'group'
  } catch {
    // No group carries this id, so the child did not lead one.
  }
  try {
    process.kill(pid, signal)
    return 'leader'
  } catch {
    return 'none'
  }
}

/** Resolves on the child's exit event or after budgetMs, whichever comes first, leaving no timer or listener behind. */
function exitWithin(child: ChildProcess, budgetMs: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      child.off('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, budgetMs)
    child.once('exit', finish)
  })
}

/** Ends process `pid` and its children. Windows: `taskkill /T /F`, which is always forceful, so it is true only once the pid is observed gone. POSIX: the signal to the process group the detached daemon leads, else to the pid alone; SIGTERM unless `force`. A `force` kill on POSIX is true only once the pid is observed gone; otherwise true when the OS accepted the request, not when the process is already gone. On Windows `outcome.taskkillOk` is set to whether taskkill ran and exited 0. */
export function terminateProcessTree(pid: number, force: boolean, outcome?: { taskkillOk?: boolean }): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return false
  if (process.platform === 'win32') {
    const taskkill = spawnSync(windowsSystem32Exe('taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: processQueryTimeoutMs(), killSignal: 'SIGKILL' })
    if (outcome !== undefined) outcome.taskkillOk = taskkill.error === undefined && taskkill.status === 0
    return endedAfterKill(pid)
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM'
  try {
    process.kill(-pid, signal)
  } catch {
    // Not a group leader (or the group is gone): signal the pid itself.
    try {
      process.kill(pid, signal)
    } catch {
      return false
    }
    return force ? endedAfterKill(pid) : true
  }
  return force ? endedAfterKill(pid, LEADER_TREE_END) : true
}

/** After a SIGKILL, whether *pid* (and, for a group kill, its group) is observed gone; one still seen running past the bounded checks is named on stderr. */
export function endedAfterKill(pid: number, seam: TreeEndSeam = {}): boolean {
  const survivors = stillRunning([pid], seam)
  if (survivors.length === 0) return true
  process.stderr.write(`[token-goat: pid ${pid} still running after SIGKILL]\n`)
  return false
}

/** Each owned Linux child carries this variable with a comma-separated chain of per-spawn tokens (outermost owner first), so an orphan is still found and a nested runner's tree is also found by the outer owner. Lives here, not in process_tree.ts, so a hook's detached spawn can drop it without that module joining the eager bundle. */
export const OWNER_TOKEN_VAR = 'TOKEN_GOAT_OWNED_BY'

/** A copy of `env` without the owner token, so a child meant to outlive its launcher survives it. */
export function withoutOwnerToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== OWNER_TOKEN_VAR))
}

/** The instant (epoch ms) the shim that ran a hook ends it; a resident started inside that hook must not keep it, since it is past within seconds and every deadline check then reads as unknown. */
const HOOK_DEADLINE_VAR = 'TOKEN_GOAT_HOOK_DEADLINE_AT'

/** A copy of `env` without the hook's deadline, for a child meant to outlive the hook that starts it. */
export function withoutHookDeadline(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== HOOK_DEADLINE_VAR))
}

/** Drops the hook's deadline from `env` in place: a resident's own start, for a launcher that did not strip it (the native wake, an older client). A hook server gets each request's deadline with the request, so it loses nothing. */
export function clearInheritedHookDeadline(env: NodeJS.ProcessEnv = process.env): void {
  delete env[HOOK_DEADLINE_VAR]
}

/** Whether `cmd` has `--install-id <id>` (or `=<id>`) as its own argument, with `id` exactly. */
export function ownsInstallId(cmd: string, id: string): boolean {
  if (!INSTALL_ID_PATTERN.test(id)) return false
  const args = argvOf(cmd)
  return args.some((arg, i) => arg === `--install-id=${id}` || (arg === '--install-id' && args[i + 1] === id))
}

/** Whether `cmd` carries a `--data-dir` argument resolving to `dir`. Off Windows `ps` prints the arguments without quotes, so the value is the text after the flag up to the next argument that starts with two dashes, or the end: a folder with a space is one value, and a longer path that only starts with ours is not ours. */
export function ownsDataDir(cmd: string, dir: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') {
    // limit: a folder whose own name holds " --" is cut there; revisit-when: POSIX argv is read from /proc/PID/cmdline or kept with quotes
    for (const match of cmd.matchAll(/(?:^|\s)--data-dir(?:=|\s)/g)) {
      const rest = cmd.slice(match.index + match[0].length)
      const cut = rest.search(/\s--\S/)
      const text = (cut < 0 ? rest : rest.slice(0, cut)).trim()
      const value = /^(["'])(.*)\1$/.exec(text)?.[2] ?? text
      if (value !== '' && sameDataDir(value, dir, platform)) return true
    }
    return false
  }
  const args = argvOf(cmd)
  return args.some((arg, i) => {
    if (arg.startsWith('--data-dir=')) return sameDataDir(arg.slice('--data-dir='.length), dir, platform)
    const value = args[i + 1]
    return arg === '--data-dir' && value !== undefined && sameDataDir(value, dir, platform)
  })
}

// MSVCRT argv split: spaces split outside double quotes; 2n backslashes before a quote leave n, then toggle.
function argvOf(cmd: string): string[] {
  // limit: POSIX ps args= drops quotes, so a quoted pair reads as ours; revisit-when: POSIX argv keeps quotes
  const args: string[] = []
  let arg = ''
  let started = false
  let quoted = false
  let slashes = 0
  for (const ch of cmd) {
    if (ch === '\\') {
      slashes++
      continue
    }
    if (ch === '"') {
      arg += '\\'.repeat(slashes >> 1)
      if (slashes % 2 === 1) arg += '"'
      else quoted = !quoted
      started = true
      slashes = 0
      continue
    }
    arg += '\\'.repeat(slashes)
    if (slashes > 0) started = true
    slashes = 0
    if (!quoted && (ch === ' ' || ch === '\t')) {
      if (started) args.push(arg)
      arg = ''
      started = false
      continue
    }
    arg += ch
    started = true
  }
  arg += '\\'.repeat(slashes)
  if (started || slashes > 0) args.push(arg)
  return args
}

/** Whether `cmd` carries an `--install-id` with any value: a resident with none is unconfirmed. */
export function hasInstallIdToken(cmd: string): boolean {
  return /(?:^|\s)--install-id(?:\s+|=)\S/.test(cmd)
}

/** The start time of `pid` as the system reports it, or null when gone or unreadable; equality only. */
export function queryProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === 'win32') {
    const budget = splitQueryBudget(processQueryTimeoutMs())
    if (processAbsentInKernel(pid)) return null
    const native = nativeProcessInfo(pid, budget.nativeMs)
    if (native !== null) return native.status === 'found' ? native.createdIso : null
    const script = `$ErrorActionPreference = 'Stop'; $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + ${pid}); if ($null -ne $p -and $null -ne $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }`
    const powershell = windowsPowerShellPath()
    if (powershell === null) return null
    return queryOutput(spawnSync(powershell, powerShellTextQueryArgs(script), { encoding: 'utf8', windowsHide: true, timeout: budget.remainingMs(), killSignal: 'SIGKILL' }))
  }
  const ps = psBinary()
  if (ps === null) return null
  return queryOutput(spawnSync(ps, ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: processQueryTimeoutMs(), killSignal: 'SIGKILL', env: cLocaleEnv() }))
}

/** Resident set size of `pid` in bytes, or null when gone or unreadable (POSIX ps reports KiB). */
export function queryProcessRssBytes(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === 'win32') {
    const budget = splitQueryBudget(processQueryTimeoutMs())
    if (processAbsentInKernel(pid)) return null
    const native = nativeProcessInfo(pid, budget.nativeMs)
    if (native !== null) return native.status === 'found' ? native.rssBytes : null
    const script = `$ErrorActionPreference = 'Stop'; $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + ${pid}); if ($null -ne $p) { [string]$p.WorkingSetSize }`
    const powershell = windowsPowerShellPath()
    if (powershell === null) return null
    return wholeNumber(queryOutput(spawnSync(powershell, powerShellTextQueryArgs(script), { encoding: 'utf8', windowsHide: true, timeout: budget.remainingMs(), killSignal: 'SIGKILL' })))
  }
  const ps = psBinary()
  if (ps === null) return null
  const kib = wholeNumber(queryOutput(spawnSync(ps, ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: processQueryTimeoutMs(), killSignal: 'SIGKILL' })))
  return kib === null ? null : kib * 1024
}

/** A query's printed number, or null when it printed anything but a plain run of digits. */
function wholeNumber(out: string | null): number | null {
  return out !== null && /^\d+$/.test(out) ? Number(out) : null
}

/** The trimmed stdout of a process query, or null when it failed or printed nothing. */
function queryOutput(res: SpawnSyncReturns<string>): string | null {
  if (res.error !== undefined || res.status !== 0) return null
  const out = res.stdout.trim()
  return out === '' ? null : out
}

/** The data-dir file holding the install id: 32 lowercase hex characters, written once, never replaced. */
export const INSTALL_ID_FILE = 'install-id'
/** The shape of an install id: 128 random bits as 32 lowercase hex characters. */
export const INSTALL_ID_PATTERN = /^[0-9a-f]{32}$/

export type InstallIdRead = { status: 'ok'; id: string } | { status: 'absent' } | { status: 'unknown'; reason: string }

export function installIdPath(dir: string): string {
  return path.join(dir, INSTALL_ID_FILE)
}

/** Reads the id without creating it: absent when no file exists, unknown when unreadable or malformed. */
export function readInstallId(dir: string): InstallIdRead {
  let text: string
  try {
    text = fs.readFileSync(installIdPath(dir), 'utf8')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENOENT' ? { status: 'absent' } : { status: 'unknown', reason: code ?? 'the file cannot be read' }
  }
  const id = text.trim()
  return INSTALL_ID_PATTERN.test(id) ? { status: 'ok', id } : { status: 'unknown', reason: 'the file does not hold a 32-character lowercase hex id' }
}

const STAGED_INSTALL_ID = new RegExp(`^${INSTALL_ID_FILE}\\.(\\d+)\\.[0-9a-f]{8}\\.tmp$`)

/** Removes staged names in `dir` whose writer exited (interrupted writes leave them): one listing, no walk. */
function sweepStagedInstallIds(dir: string): void {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`[token-goat: cannot list ${dir}: ${(e as Error).message}]\n`)
    return
  }
  for (const name of names) {
    const match = STAGED_INSTALL_ID.exec(name)
    if (match === null) continue
    const writer = Number(match[1])
    // Only a pid above 1 that the kernel reports absent proves its writer gone; anything else keeps the name.
    if (!Number.isSafeInteger(writer) || writer <= 1 || !processAbsentInKernel(writer)) continue
    const stray = path.join(dir, name)
    try {
      fs.rmSync(stray, { force: true })
    } catch (e) {
      process.stderr.write(`[token-goat: could not remove stray install id file ${stray}: ${(e as Error).message}]\n`)
    }
  }
}

/** Reads the id, creating it whole via a private file hard-linked into place; a malformed file is kept. */
export function ensureInstallId(dir: string): InstallIdRead {
  sweepStagedInstallIds(dir)
  const current = readInstallId(dir)
  if (current.status !== 'absent') return current
  const id = crypto.randomBytes(16).toString('hex')
  const staged = path.join(dir, `${INSTALL_ID_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(staged, `${id}\n`, { flag: 'wx' })
    // limit: no hard links leaves the id unknown (residents unconfirmed); revisit-when: one is reported
    fs.linkSync(staged, installIdPath(dir))
    return { status: 'ok', id }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return { status: 'unknown', reason: (e as Error).message }
    const raced = readInstallId(dir)
    return raced.status === 'absent' ? { status: 'unknown', reason: 'the file vanished while it was being created' } : raced
  } finally {
    // The status above stands: an undeleted staged name is logged, and swept once its writer has exited.
    try {
      fs.rmSync(staged, { force: true })
    } catch (e) {
      process.stderr.write(`[token-goat: could not remove ${staged}: ${(e as Error).message}]\n`)
    }
  }
}

/** The argv pair a resident spawn carries; empty when the id is unknown, so a sweep never ends it. */
export function installIdArgs(dir: string): string[] {
  const read = ensureInstallId(dir)
  return read.status === 'ok' ? ['--install-id', read.id] : []
}

/** The id a sweep ends residents by (null when unreadable: none ended), and the notice for a bad file. */
export function sweepInstallId(dir: string): { installId: string | null; notice: string | null } {
  const read = readInstallId(dir)
  if (read.status === 'ok') return { installId: read.id, notice: null }
  if (read.status === 'absent') return { installId: null, notice: null }
  return { installId: null, notice: 'Install id unreadable, so no stray was ended.' }
}
