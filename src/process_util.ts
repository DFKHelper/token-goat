/** Process and OS execution utilities. Extracted from src/util.ts as part of modular decomposition. */

import { spawnSync } from 'node:child_process'
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import * as path from 'node:path'

import { quotedArg } from './hint_suggestion_guard.js'
import { foldPath } from './path_containment.js'
import { windowsSystem32Exe } from './windows_system32.js'

export { sleepSync } from './process_gone.js'

/** Check if running on Windows. */
export function isWindows(): boolean {
  return process.platform === 'win32'
}

/** Windows creation flags for suppressing console windows (CREATE_NO_WINDOW). */
export function noWindowCreationFlags(): number {
  return isWindows() ? 0x08000000 : 0
}

/** Encode an argument safely for Windows cmd.exe invocations. */
export function windowsCmdQuoteArg(arg: string): string {
  if (arg === '') return '""'
  if (arg[0] === '"' && arg[arg.length - 1] === '"') {
    throw new Error(`windowsCmdQuoteArg: cannot faithfully encode an argument that both starts and ends with a literal double quote for cmd.exe: ${JSON.stringify(arg)}`)
  }
  let out = ''
  let inQuote = false
  let backslashes = 0

  const flushBackslashesPlain = (): void => {
    if (backslashes > 0) {
      out += '\\'.repeat(backslashes)
      backslashes = 0
    }
  }
  const flushBackslashesDoubled = (): void => {
    out += '\\'.repeat(backslashes * 2)
    backslashes = 0
  }
  const ensureQuoteOpen = (): void => {
    if (!inQuote) {
      flushBackslashesDoubled()
      out += '"'
      inQuote = true
    } else {
      flushBackslashesPlain()
    }
  }
  const ensureQuoteClosed = (): void => {
    if (inQuote) {
      flushBackslashesDoubled()
      out += '"'
      inQuote = false
    } else {
      flushBackslashesPlain()
    }
  }

  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++
      continue
    }
    if (ch === '"') {
      flushBackslashesDoubled()
      if (inQuote) {
        out += '"'
        inQuote = false
      }
      out += '\\^"'
      continue
    }
    if (ch === '%' || ch === '!') {
      ensureQuoteClosed()
      out += `^${ch}`
      continue
    }
    ensureQuoteOpen()
    out += ch
  }
  ensureQuoteClosed()
  return out
}

/** A device prefix on a Windows path: `\\?\C:\x` or `//?/C:/x` for a drive, `\\?\UNC\host\share` for a share. Node 22.23.5 cannot load either as a script path (`EISDIR: lstat 'C:'` or `'UNC'`). */
const DEVICE_DRIVE_PREFIX = /^(?:\\\\\?\\|\/\/\?\/)(?=[A-Za-z]:[\\/])/
const DEVICE_UNC_PREFIX = /^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/i

/** The plain spelling of a device-prefixed path (`C:\x`, `\\host\share\x`), shared by every hook-command quoter; a prefix that is not at the start is left as written. */
export function plainWindowsPath(value: string): string {
  return value.replace(DEVICE_DRIVE_PREFIX, '').replace(DEVICE_UNC_PREFIX, '\\\\')
}

/** The running Node binary as an install writes it into a config, shim or sidecar: `process.execPath` with its device prefix stripped. */
export function installNodePath(): string {
  return plainWindowsPath(process.execPath)
}

/** The running token-goat entry (`process.argv[1]`) as an install writes it into a config, shim or sidecar; undefined when there is none. */
export function installEntryPath(entry: string | undefined = process.argv[1], follow: (p: string) => string = resolveSymlinkChain, exists: (p: string) => boolean = existsSync): string | undefined {
  if (!entry) return undefined
  let bundle = entry
  // A link that cannot be followed (a loop, no permission) is the path as it was: the lookups then fail as they did before, and nothing throws on an install or hook path.
  try { bundle = follow(entry) } catch { /* the entry as written */ }
  // A followed path that does not exist is worse than the entry as written, which at least ran before.
  if (bundle !== entry && !exists(bundle)) bundle = entry
  return plainWindowsPath(bundle)
}

/** Follows `p` through any chain of symlinks to the path a write has to land on, resolving a relative link against the directory that holds it. A link whose target does not exist yet resolves to that missing target, which is why this is not `realpathSync`: that throws on a dangling link, and the write would then replace the link instead of creating the file it points at. A path that is not a link, or does not exist, comes back unchanged. On POSIX a link owned by another user is not followed and comes back as itself, so the rename replaces it (or the sticky bit refuses it) as before: `fetch-image` writes into the shared temp directory, where anyone can plant a link at a predictable name pointing at the victim's own files, the attack the kernel's `protected_symlinks` blocks for `open()` but not for a readlink-then-rename done in user space. Lives here, not in util.ts, because util.ts imports this module. */
export function resolveSymlinkChain(p: string): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  let current = p
  for (let hops = 0; hops < 40; hops++) {
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return current
      throw err
    }
    if (!st.isSymbolicLink() || (uid !== undefined && st.uid !== uid && st.uid !== 0)) return current
    // A relative target is resolved by the system against the real folder holding the link, which differs from its spelling when that folder is itself a link.
    let holder = path.dirname(current)
    try { holder = realpathSync(holder) } catch { /* the folder as spelled */ }
    current = path.resolve(holder, readlinkSync(current))
  }
  throw Object.assign(new Error(`ELOOP: too many levels of symbolic links, resolving ${p}`), { code: 'ELOOP' })
}

/** A win32 path that cannot go in a hook command; its message names the path and the refused character. */
export class UnquotablePathError extends Error {}

/** The win32 reader of a quoted path: a hook command line, or a batch file that doubles % itself. */
export type ShellPathReader = 'hookCommand' | 'batchFile'

/** Characters each reader cannot take inside double quotes. */
const UNQUOTABLE_CHARS: Record<ShellPathReader, RegExp> = {
  hookCommand: /[$`"%]/,
  batchFile: /[$`"]/,
}

/** Wraps a path in double quotes for a generated hook command line or batch file, after plainWindowsPath. */
export function quoteShellPath(value: string, reader: ShellPathReader = 'hookCommand'): string {
  value = plainWindowsPath(value)
  // limit: win32 hook paths with $, backtick, quote or % refused revisit-when: hook shell pinned per install
  const refused = process.platform === 'win32' ? UNQUOTABLE_CHARS[reader].exec(value) : null
  if (refused !== null) throw new UnquotablePathError(`path cannot be quoted safely for a hook command on win32: ${value} contains ${quotedArg(refused[0])}`)
  if (process.platform === 'win32') return `"${value}"`
  return `"${value.replace(/[\\$`"]/g, '\\$&')}"`
}

/** How a batch shim ends: `propagate` returns the command's exit code, `none` ends on the command's own code. */
export type BatchShimExit = 'propagate' | 'none'

/** Body lines of a Windows batch shim running one command; non-ASCII text runs under UTF-8 (cmd reads the file in the console page). */
export function batchShimBody(command: string, exit: BatchShimExit): string {
  if (!/[\u0080-\uffff]/.test(command)) return `${command}\r\n` + (exit === 'propagate' ? '@exit /b %ERRORLEVEL%\r\n' : '')
  // The digits only: German Windows prints "Aktive Codepage: 850." and set /a drops the blank before the number.
  return `@for /f "tokens=2 delims=:." %%c in ('chcp') do @set /a "TG_CP=%%c"\r\n@chcp 65001 >nul\r\n` +
    `${command}\r\n@set "TG_RC=%ERRORLEVEL%"\r\n@chcp %TG_CP% >nul\r\n@exit /b %TG_RC%\r\n`
}

/** Wraps a word in single quotes for a POSIX shell, on every platform (Claude Code runs Windows hooks through Git Bash): nothing inside them is special, and a single quote is written as `'\''`. */
export function quotePosixShellWord(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** The variables cmd.exe expands though no environment entry holds them (see `set /?`), lower-cased. */
const CMD_DYNAMIC_NAMES = [
  'cd', 'date', 'time', 'random', 'errorlevel', 'cmdcmdline', 'cmdextversion',
  'highestnumanodenumber', 'highestnumanodeid',
]

/** True when cmd.exe would expand a `%NAME%` pair of the word, reading it left to right as cmd.exe does. */
function expandsUnderCmd(value: string, env: NodeJS.ProcessEnv): boolean {
  const defined = new Set([...Object.keys(env).map((k) => k.toLowerCase()), ...CMD_DYNAMIC_NAMES])
  for (let at = value.indexOf('%'); at >= 0; at = value.indexOf('%', at + 1)) {
    const close = value.indexOf('%', at + 1)
    if (close < 0) return false
    const name = value.slice(at + 1, close).toLowerCase()
    const colon = name.indexOf(':')
    if (defined.has(name) || (colon > 0 && defined.has(name.slice(0, colon)))) return true
  }
  return false
}

/** Double-quotes a word for cmd.exe, or null when it cannot (a defined %NAME%, line break, NUL, `&|<>^()`). */
export function quoteCmdWord(value: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (/[\r\n\0]/.test(value) || expandsUnderCmd(value, env)) return null
  const body = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  const quoted = ['"', body, '"'].join('')
  let inside = false
  for (const ch of quoted) {
    if (ch === '"') inside = !inside
    else if (!inside && /[&|<>^()]/.test(ch)) return null
  }
  return quoted
}

/** Wraps a path in single quotes for embedding in a generated PowerShell command. */
export function quotePowershellPath(value: string): string {
  value = plainWindowsPath(value)
  return `'${value.replace(/'/g, "''")}'`
}

/** What follows the program call in every PowerShell hook command line token-goat writes (see {@link powershellHookLine}). `powershell -Command` exits 1 for any nonzero native exit, which turns a hook's exit 2 (block) into exit 1 (a non-blocking error), so the line exits with the native code itself. Written without a `$` because Grok refuses to run a hook whose command names a variable it cannot resolve at load time; and guarded, because LASTEXITCODE is never set when the binary could not be started, where a bare `exit (Get-Variable LASTEXITCODE -ValueOnly)` exits 0 and a missing binary would pass as a hook that allowed the call. */
export const POWERSHELL_EXIT_SUFFIX = '; if (Get-Variable LASTEXITCODE -ErrorAction Ignore) { exit (Get-Variable LASTEXITCODE -ValueOnly) }; exit 1'

/** A complete PowerShell hook command line for `call`, a program and its arguments each already quoted for PowerShell: the call operator, since PowerShell reads two adjacent quoted strings as a parse error rather than a program and its argument, then POWERSHELL_EXIT_SUFFIX. The one shape of every PowerShell line token-goat writes, the native client's and the Node command's alike. */
export function powershellHookLine(call: string): string {
  return `& ${call}${POWERSHELL_EXIT_SUFFIX}`
}

/** Which words a direct gate checks before it runs: the program, and for `program-and-shim` also argv[0], the script it runs. */
export type DirectHookChecks = 'program' | 'program-and-shim'

/** Characters cmd.exe reads as syntax, or a line break: a word holding one takes the guarded shell pair, not a gate. */
const GATE_UNSAFE_WORD = /[\r\n\0%!&|<>()@^",;=]/

/** The POSIX gate for one program: runs it only when executable, passes exit 2 through, and exits 0 otherwise. */
const POSIX_GATE_PROGRAM = '[ -x "$1" ] || exit 0; "$@"; rc=$?; [ "$rc" -eq 2 ] && exit 2; exit 0'
/** The POSIX gate for a program and the script it runs first: both must exist before the program runs. */
const POSIX_GATE_SHIM = '[ -x "$1" ] && [ -f "$2" ] || exit 0; "$@"; rc=$?; [ "$rc" -eq 2 ] && exit 2; exit 0'

/** Direct hook entry: runs `program` with `argv` if it exists; exit 2 passes through, other failures exit 0 silently. */
export function directHookGate(
  program: string,
  argv: readonly string[],
  checks: DirectHookChecks,
): { exec: string; args: string[] } | undefined {
  if ([program, ...argv].some((word) => GATE_UNSAFE_WORD.test(word))) return undefined
  const shim = checks === 'program-and-shim' ? argv[0] : undefined
  if (process.platform !== 'win32') {
    const script = shim === undefined ? POSIX_GATE_PROGRAM : POSIX_GATE_SHIM
    return { exec: '/bin/sh', args: ['-c', script, 'token-goat-hook', program, ...argv] }
  }
  const cmd = `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\cmd.exe`
  const shimCheck = shim === undefined ? [] : ['if', 'exist', shim]
  // Exit 2 passes through; any other program exit, or a missing program or shim, exits 0.
  return {
    exec: cmd,
    args: [
      '/d', '/c', '(', 'if', 'exist', program, ...shimCheck, program, ...argv, ')',
      '&', '(', 'if', 'errorlevel', '2', 'if', 'not', 'errorlevel', '3', 'exit', '2', ')',
      '&', 'exit', '0',
    ],
  }
}

/** The program and argv a direct hook gate runs, read back from the exec and args `directHookGate` wrote. */
export interface DirectHookGate {
  readonly program: string
  readonly argv: readonly string[]
  readonly checks: DirectHookChecks
}

/** The gate behind a direct hook entry, or undefined unless `directHookGate` rebuilds these exact words. */
export function unwrapDirectHookGate(exec: string, args: readonly string[]): DirectHookGate | undefined {
  const candidate = gateCandidate(exec, args)
  if (candidate === undefined) return undefined
  // Only a matching rebuild proves a gate: a hand-written entry that only looks like one stays unwrapped.
  const rebuilt = directHookGate(candidate.program, candidate.argv, candidate.checks)
  if (rebuilt === undefined || rebuilt.exec !== exec || rebuilt.args.length !== args.length) return undefined
  return rebuilt.args.every((word, i) => word === args[i]) ? candidate : undefined
}

/** The program, argv and checks at a gate's positions; `unwrapDirectHookGate` verifies them by rebuilding. */
function gateCandidate(exec: string, args: readonly string[]): DirectHookGate | undefined {
  const program = args[exec === '/bin/sh' ? 3 : 5]
  if (program === undefined) return undefined
  if (exec === '/bin/sh') {
    const checks = args[1] === POSIX_GATE_SHIM ? 'program-and-shim' : args[1] === POSIX_GATE_PROGRAM ? 'program' : undefined
    if (checks === undefined || args[0] !== '-c' || args[2] !== 'token-goat-hook') return undefined
    return { program, argv: args.slice(4), checks }
  }
  // cmd.exe: `( if exist P P argv )`, or `( if exist P if exist S P argv )`; a gate's argv holds no `)`.
  const close = args.indexOf(')')
  if (!/(^|[\\/])cmd\.exe$/i.test(exec) || args.slice(0, 3).join(' ') !== '/d /c (' || close < 0) return undefined
  if (args[6] === program) return { program, argv: args.slice(7, close), checks: 'program' }
  if (args[6] === 'if' && args[7] === 'exist' && args[9] === program) {
    return { program, argv: args.slice(10, close), checks: 'program-and-shim' }
  }
  return undefined
}

// limit: 30 s per gh or ffprobe call (git's one-shot bound). revisit-when: a gh or ffprobe call runs past 30 s
export const EXTERNAL_TOOL_TIMEOUT_MS = 30_000

/** The PATH executable for `label`, or an absent path, so a win32 spawn never runs a cwd binary. */
export function resolveSpawnTarget(label: string): string {
  return resolveOnPath(label, 'no-shell') ?? absentExecutable(label)
}

/** An absolute placeholder naming no file: System32 on Windows, the filesystem root elsewhere. */
export function absentExecutable(label: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return windowsSystem32Exe(`token-goat-${label}-not-on-path`, `${label}.exe`)
  return path.join(path.parse(process.execPath).root, `token-goat-${label}-not-on-path`, `${label}.exe`)
}

const BATCH_FILE = /\.(?:cmd|bat)$/i

/** 'no-shell' skips .cmd and .bat hits: Node refuses to spawn them without a shell. */
export type PathHits = 'any' | 'no-shell'

/** True when `hits` rules out `file`: on win32 a no-shell caller never receives a batch file. */
function ruledOut(file: string, hits: PathHits): boolean {
  return hits === 'no-shell' && process.platform === 'win32' && BATCH_FILE.test(file)
}

/** Resolve `label` to an executable **on PATH**, never one sitting in the current directory. */
export function resolveOnPath(label: string, hits: PathHits = 'any'): string | null {
  if (path.isAbsolute(label)) {
    if (!existsSync(label) || ruledOut(label, hits)) return null
    if (process.platform === 'win32') return label
    // On POSIX a file without an execute bit is no executable, as in the PATH loop below.
    try { accessSync(label, constants.X_OK); return label } catch { return null }
  }
  if (label.includes('/') || label.includes('\\')) return null

  const onWindows = process.platform === 'win32'
  const exts = onWindows ? (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e.trim() !== '') : ['']
  const labelExt = onWindows ? path.win32.extname(label).toLowerCase() : ''
  const searchExts = onWindows && exts.some((ext) => ext.toLowerCase() === labelExt) ? [''] : exts
  let cwd: string
  try { cwd = realpathSync(process.cwd()) } catch { cwd = path.resolve(process.cwd()) }

  for (const rawDir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (dir === '' || dir === '.') continue
    let resolvedDir: string
    try { resolvedDir = realpathSync(path.resolve(dir)) } catch { continue }
    if (foldPath(resolvedDir) === foldPath(cwd)) continue
    for (const ext of searchExts) {
      const candidate = path.join(resolvedDir, label + ext)
      if (ruledOut(candidate, hits)) continue
      try {
        if (statSync(candidate).isFile()) {
          if (!onWindows) accessSync(candidate, constants.X_OK) // a non-executable file on PATH is no match
          return candidate
        }
      } catch { /* not an executable file here: try the next extension */ }
    }
  }
  return null
}

/** The clause naming the batch file that no-shell skipped for label, or '' when there is none. */
export function batchSkipNote(label: string): string {
  if (resolveOnPath(label, 'no-shell') !== null) return ''
  const hit = resolveOnPath(label)
  if (hit === null || !BATCH_FILE.test(hit)) return ''
  return ` (skipped ${hit}: a batch file cannot be spawned without a shell)`
}

/** Run `resolved`, a program {@link resolveOnPath} found, with `args` and no shell. A Windows `.cmd` or `.bat` shim, which is what a global npm install puts on PATH, cannot be spawned directly (Node refuses batch files with EINVAL since 20.12 and 21.7), so it runs through System32's cmd.exe by absolute path, never a bare `cmd.exe` the current directory could supply. `/s /c` strips the first and last quote on the line and runs the rest, so the line is quoted whole around words each encoded by {@link windowsCmdQuoteArg} and passed verbatim; passed as separate arguments instead, the two quotes stripped were the ones around the shim's path, and a shim in a directory with a space in its path ran as the path up to the space. */
/** The file, argv and verbatim-arguments flag that run `program` with `args` and no shell: a Windows `.cmd` or `.bat` shim goes through System32's cmd.exe with the line quoted once (see spawnResolvedSync), any other program runs as given. */
export function spawnCommandFor(program: string, args: readonly string[]): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (!isWindows() || !BATCH_FILE.test(program)) return { file: program, args: [...args], windowsVerbatimArguments: false }
  const comspec = path.join(process.env['SystemRoot'] ?? process.env['windir'] ?? 'C:\\Windows', 'System32', 'cmd.exe')
  const line = [program, ...args].map(windowsCmdQuoteArg).join(' ')
  return { file: existsSync(comspec) ? comspec : 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true }
}

export function spawnResolvedSync(resolved: string, args: readonly string[], callerOptions: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string> {
  // The kill signal is forced after the caller's options, so a timed call always ends its child with SIGKILL.
  const options = { ...callerOptions, killSignal: 'SIGKILL' as const }
  const command = spawnCommandFor(resolved, args)
  return spawnSync(command.file, command.args, command.windowsVerbatimArguments ? { ...options, windowsVerbatimArguments: true } : options)
}

/** Swallow EPIPE on stdio streams. */
export function installEpipeGuard(streams?: Array<NodeJS.WriteStream | undefined>): Array<NodeJS.WriteStream> {
  const targets = (streams ?? [process.stdout, process.stderr]).filter((s): s is NodeJS.WriteStream => s !== undefined)
  for (const stream of targets) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') {
        process.exitCode = 0
        return
      }
      throw err
    })
  }
  return targets
}
