/** Root paths, command words and option tables for the unbounded-walk guard, split out of unbounded_walk.ts. */
import { MAX_NESTING, type Segment, type Word, type WalkContext } from './unbounded_walk_scan.js'

/** True for a filesystem root or the home directory as a start path. A wildcard directly under a drive root (`C:\*.log`) counts when `glob` is set, because `dir /s` and `findstr /s` take it as a search spec. A lone `/x` is a Windows option, not an MSYS drive root, when `winOptions` is set. */
export function isRoot(spelled: string, glob = false, winOptions = false): boolean {
  if (winOptions && /^\/[A-Za-z]$/.test(spelled)) return false
  const text = spelled.replace(PS_PROVIDER, '')
  return isRootSpelling(text, glob) || (hasDotSegment(text) && isRootAfterDots(text, glob))
}

// A PowerShell provider prefix names the same path: Windows PowerShell 5.1 listed C:\ for `Get-ChildItem FileSystem::C:\` (94506acf0).
const PS_PROVIDER = /^(?:Microsoft\.PowerShell\.Core[\\/])?FileSystem::/i

/** The words an unquoted brace list stands for (`/{,tmp}` is `/` and `/tmp`). */
const bracesOf = (text: string): string[] => {
  const out: string[] = []
  // The cap is applied while expanding, so a long list of groups stops at its 65th word instead of building all 2^n. A path through `d` replacements means the word holds more than `d` lists, and each list adds a word, so 64 deep is past the cap and the recursion stops there.
  const walk = (t: string, d: number): boolean => {
    const m = /\{([^{},]*,[^{}]*)\}/.exec(t)
    if (m === null) {
      out.push(t)
      return out.length <= 64
    }
    return d < 64 && m[1]!.split(',').every((alt) => walk(t.replace(m[0], () => alt), d + 1))
  }
  if (walk(text, 0)) return out
  // limit: 64 expansions; a product past it fails to root. revisit-when: a real command needs more.
  const groups = text.match(/\{[^{},]*,[^{}]*\}/g) ?? []
  // A second '{' means nested groups: expanding the lone one would leave braces in the word.
  if (groups.length !== 1 || text.indexOf('{') !== text.lastIndexOf('{')) return ['/']
  return groups[0]!.slice(1, -1).split(',').map((alt) => text.replace(groups[0]!, () => alt))
}

/** The paths a word names once the shell has expanded its braces; a quoted word stays as typed. */
export const expandWord = (w: Word): string[] => (w.quoted ? [w.text] : bracesOf(w.text))

const hasDotSegment = (text: string): boolean => /(^|[\\/])\.\.?([\\/]|$)/.test(text)

const HOME_NAMES =
  String.raw`~[A-Za-z0-9_.-]*|~[+]|\$\{?HOME\}?|\$(?:env:)?(?:USERPROFILE|HOME)|%USERPROFILE%|` +
  String.raw`%HOME(?:DRIVE|PATH)%(?:%HOMEPATH%)?|\$(?:env:)?HOME(?:DRIVE|PATH)(?:\$(?:env:)?HOMEPATH)?`
const HOME_PREFIX = HOME_NAMES + String.raw`|[A-Za-z]:`
// A glob in the first segment under `/` or a home path stands for every entry there (`/*/`, `/[!.]*`, `~/*`); under a drive it is a root only when it can name nothing but directories (`C:/*/`, `/c/*/`).
const GLOB_SEGMENT = String.raw`[^\\/*?[]*[*?[][^\\/]*`
const GLOB_UNDER_ROOT = new RegExp(String.raw`^(?![\\/]{2}[?.][\\/])(?:/+|(?:${HOME_NAMES})[\\/]+)${GLOB_SEGMENT}(?:[\\/].*)?$`, 'i')
const GLOB_DIR_UNDER_DRIVE = new RegExp(
  String.raw`^(?:/(?:mnt|cygdrive)/+[A-Za-z]|/[A-Za-z]|[A-Za-z]:)[\\/]+${GLOB_SEGMENT}[\\/].*$`,
  'i',
)
const DOTTED_PATH = new RegExp(String.raw`^(?:(/)(.*)|(${HOME_PREFIX})(?:[\\/](.*))?)$`, 'i')

/** A path naming a root once `.` and `..` are resolved (`/.`, `/usr/..`, `~/..`); `..` above home counts. */
function isRootAfterDots(text: string, glob: boolean): boolean {
  const m = DOTTED_PATH.exec(text)
  if (m === null) return false
  const prefix = m[1] ?? m[3]!
  const kept: string[] = []
  for (const part of (m[2] ?? m[4] ?? '').split(/[\\/]+/)) {
    if (part === '' || part === '.') continue
    if (part !== '..') kept.push(part)
    else if (kept.length > 0) kept.pop()
    else if (prefix !== '/' && !/^[A-Za-z]:$/.test(prefix)) return true
  }
  return isRootSpelling(prefix === '/' ? '/' + kept.join('/') : prefix + '/' + kept.join('/'), glob)
}

function isRootSpelling(text: string, glob: boolean): boolean {
  if (/^\/+\*?$/.test(text) || /^\/[A-Za-z]\/*$/.test(text)) return true
  if (/^\/(mnt|cygdrive)\/+[A-Za-z]\/*$/i.test(text)) return true
  // `/mnt` and `/cygdrive` hold every drive; a UNC share and `//?/C:/` name a volume; `C:.` is a drive dir.
  if (/^\/(mnt|cygdrive)\/*$/i.test(text) || /^[\\/]{2}[?.][\\/]+[A-Za-z]:[\\/]*$/.test(text)) return true
  if (/^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]+[\\/]*$/.test(text) || /^[A-Za-z]:(\.{1,2})?[\\/]*$/.test(text)) {
    return true
  }
  // `/proc/<pid>/root` is the root itself, `//?/UNC/host/share` a share, `/mnt/wsl` and `/Volumes` mounts.
  if (/^\/proc\/+(self|thread-self|[0-9]+)\/+root\/*$/i.test(text)) return true
  if (/^\/mnt\/+wsl\/*$/i.test(text)) return true
  if (/^\/Volumes(\/+[^/]+)?\/*$/i.test(text)) return true
  // `/home` and `/Users` (also under a drive) hold every user's home directory.
  if (/^\/+(home|Users)\/*$/i.test(text)) return true
  const drive = String.raw`^(?:[A-Za-z]:|\/(?:mnt|cygdrive)\/+[A-Za-z]|\/[A-Za-z])`
  if (new RegExp(drive + String.raw`[\\/]+(home|Users)[\\/]*$`, 'i').test(text)) return true
  return /^[\\/]{2}[?.][\\/]+UNC[\\/]+[^\\/]+[\\/]+[^\\/]+[\\/]*$/i.test(text) || isHomeOrGlobRoot(text, glob)
}

function isHomeOrGlobRoot(text: string, glob: boolean): boolean {
  if (GLOB_UNDER_ROOT.test(text) || GLOB_DIR_UNDER_DRIVE.test(text)) return true
  // `~` is home and `~name` is that user's home, which the shell expands before the tool sees it.
  if (/^~[A-Za-z0-9_.-]*[\\/]*$/.test(text) || /^\$\{?HOME\}?[\\/]*$/.test(text)) return true
  if (/^\$(env:)?(USERPROFILE|HOME)[\\/]*$/i.test(text) || /^%USERPROFILE%[\\/]*$/i.test(text)) return true
  // The system drive, the profile path, and the two together.
  if (/^%HOME(DRIVE|PATH)%(%HOMEPATH%)?[\\/]*$/i.test(text)) return true
  if (/^\$(env:)?HOME(DRIVE|PATH)(\$(env:)?HOMEPATH)?[\\/]*$/i.test(text)) return true
  // A wildcard right after a UNC share is the share root as `C:\*.log` is the drive root.
  return glob && (/^[A-Za-z]:[\\/]+[^\\/*?]*[*?][^\\/]*$/.test(text) || /^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/*]+[\\/]+\*$/.test(text))
}

/** The file name of a command word without its directory or `.exe`, lower-cased, and the directory it came from. */
export function commandName(text: string): { name: string; dir: string } {
  const cut = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) + 1
  return { name: text.slice(cut).toLowerCase().replace(/\.exe$/, ''), dir: text.slice(0, cut) }
}

export const SKIPPED_KEYWORDS = new Set([
  '{', '!', 'then', 'do', 'else', 'elif', 'if', 'while', 'until',
  'time', 'command', 'builtin', 'exec', 'nohup', 'setsid', 'call', 'stdbuf', 'busybox',
])
/** The options a wrapper keyword takes before its command: each name lists those with a separate value. */
const KEYWORD_OPTIONS = new Map<string, readonly string[]>([
  ['time', ['-f', '-o', '--format', '--output']], ['command', []], ['exec', ['-a']], ['setsid', []],
  ['stdbuf', ['-i', '-o', '-e', '--input', '--output', '--error']],
])
const ENV_VALUED = ['-u', '-C', '-S', '-P', '-a', '--unset', '--chdir', '--split-string', '--argv0']
const SUDO_VALUED = [
  '-u', '-g', '-C', '-h', '-p', '-U', '-D', '-R', '-T', '--user', '--group', '--host', '--prompt',
  '--chdir', '--chroot', '--role', '--type', '--other-user', '--close-from', '--command-timeout']

/** A PowerShell assignment: the word holding its value, and the text after its operator in that word. */
interface PsAssignment {
  readonly word: number
  readonly rest: string
}

/** The length of the operator at `text[k]` (`=`, `+=` and kin, `??=`); 0 for none, -1 for `==`. */
function operatorLength(text: string, k: number): number {
  if (text[k] === '=') return text[k + 1] === '=' ? -1 : 1
  if ('+-*/%'.includes(text[k]!) && text[k + 1] === '=') return 2
  return text.startsWith('??=', k) ? 3 : 0
}

/** Whether the words from `start` open a variable target: `$name`, or bracketed casts before one (`[int][string]$x`, `[int] [string] $x`); `obscured` for an unmatched `]`. */
function startsVariableTarget(words: readonly Word[], start: number): boolean | 'obscured' {
  let depth = 0
  for (let j = start; j < words.length; j++) {
    const text = words[j]!.text
    for (let k = 0; k < text.length; k++) {
      const c = text[k]!
      if (depth === 0 && c === '$') return true
      if (depth === 0 && c !== '[') return c === ']' ? 'obscured' : false
      if (c === '[') {
        depth++
      } else if (c === ']') depth--
    }
  }
  return depth > 0 ? 'obscured' : false
}

/** The assignment whose target starts at word `start`: its operator is the first `=` outside brackets. */
export function psAssignment(words: readonly Word[], start: number): PsAssignment | 'unbalanced' | null {
  const target = startsVariableTarget(words, start)
  if (target !== true) return target === 'obscured' ? 'unbalanced' : null
  let depth = 0
  let named = false
  for (let j = start; j < words.length; j++) {
    const text = words[j]!.text
    // Whitespace at depth zero may only sit between casts and the target, or before the operator.
    let edge = j > start && depth === 0 && (named || !(text.startsWith('[') || text.startsWith('$')))
    for (let k = 0; k < text.length; k++) {
      if (edge && operatorLength(text, k) === 0) return null
      edge = false
      const c = text[k]!
      if (c === '[') depth++
      else if (c === ']') {
        if (--depth < 0) return 'unbalanced'
      } else if (depth === 0) {
        if (c === '$') named = true
        const length = operatorLength(text, k)
        if (length < 0) return null
        if (length > 0) return { word: j, rest: text.slice(k + length) }
      }
    }
  }
  return depth > 0 ? 'unbalanced' : null
}

/** The words a segment runs once its PowerShell assignment prefix is gone (`$x = cd C:\` runs `cd C:\`); `obscured` past the nesting limit. */
export function runWords(words: readonly Word[], ctx: { readonly powershell: boolean }): readonly Word[] | 'obscured' | 'unbalanced' {
  if (!ctx.powershell) return words
  let run = words
  for (let n = 0; ; n++) {
    let at = 0
    while (at < run.length && SKIPPED_KEYWORDS.has(commandName(run[at]!.text).name)) at++
    const ps = psAssignment(run, at)
    if (ps === 'unbalanced') return 'unbalanced'
    if (ps === null) return run
    if (n >= MAX_NESTING) return 'obscured'
    const after = run.slice(ps.word + 1)
    run = ps.rest === '' ? after : [{ text: ps.rest, quoted: false }, ...after]
  }
}

/** The text of the command word a segment runs once its PowerShell assignment prefix is removed, or '' when it has none or is obscured. */
export function commandWord(words: readonly Word[], ctx: { readonly powershell: boolean }): string {
  const run = runWords(words, ctx)
  return typeof run === 'string' ? '' : run[commandIndex(run)]?.text ?? ''
}

/** Whether the options from `from` are only `-p`, `-v` and `-V` (glued runs too) and one of them looks the name up. */
function lookupOnly(words: readonly Word[], from: number): boolean {
  let lookup = false
  for (let k = from; k < words.length && words[k]!.text.startsWith('-'); k++) {
    if (!/^-[pvV]+$/.test(words[k]!.text)) return false
    lookup ||= /[vV]/.test(words[k]!.text)
  }
  return lookup
}

/** The index of the command a segment runs, past the words that only prefix it: assignments, keywords, and wrappers such as `sudo`, `env`, `nice`, `timeout` and `wsl`. */
export function commandIndex(words: readonly Word[]): number {
  let i = 0
  const skipOptions = (valued: readonly string[]): void => {
    while (i < words.length && words[i]!.text.startsWith('-')) i += valued.includes(words[i]!.text) ? 2 : 1
  }
  while (i < words.length) {
    const text = words[i]!.text
    const { name } = commandName(text)
    // `command -v NAME` and `-V` only describe a name and run nothing: no word of the segment is a command.
    if (name === 'command' && text === 'command' && !words[i]!.quoted && lookupOnly(words, i + 1)) return words.length
    if (/^[A-Za-z_]\w*=/.test(text) || SKIPPED_KEYWORDS.has(name)) {
      i++
      if (KEYWORD_OPTIONS.has(name)) skipOptions(KEYWORD_OPTIONS.get(name)!)
    } else if (name === 'sudo' || name === 'doas') {
      i++
      skipOptions(SUDO_VALUED)
    } else if (name === 'env') {
      i++
      while (i < words.length && (words[i]!.text.startsWith('-') || words[i]!.text.includes('='))) {
        i += ENV_VALUED.includes(words[i]!.text) ? 2 : 1
      }
    } else if (name === 'nice') {
      i++
      skipOptions(['-n', '--adjustment'])
    } else if (name === 'ionice') {
      i++
      skipOptions(['-c', '-n', '-p', '-P', '-u'])
    } else if (name === 'timeout') {
      i++
      skipOptions(['-s', '-k', '--signal', '--kill-after'])
      if (/^\d/.test(words[i]?.text ?? '')) i++
    } else if ((name === 'function' || name === 'filter') && words[i + 2]?.text === '{') {
      // `function f { body }` is read as running its body: the guard does not follow the later call.
      i += 3
    } else if (name === 'watch') {
      const at = i++
      skipOptions(['-n', '--interval'])
      // A quoted operand with a space is a command line watch runs in a shell: the head is watch.
      if (words[i]?.quoted && /\s/.test(words[i]!.text)) return at
    } else if (name === 'taskset') {
      const first = ++i
      skipOptions(['-c', '--cpu-list'])
      // `-c LIST` carries the CPU list; without it the first operand is the mask.
      if (!words.slice(first, i).some((w) => /^(-c|--cpu-list)$/.test(w.text))) i++
    } else if (name === 'flock') {
      const at = i++
      skipOptions(['-w', '--wait', '--timeout', '-E', '--conflict-exit-code'])
      // The lock file or directory comes before the command.
      i++
      // `flock file -c script` runs a shell script, which the nested-script reader takes from the flock word itself.
      if (words[i]?.text === '-c' || words[i]?.text === '--command') return at
    } else if (name === 'wsl') {
      i++
      skipOptions(['-d', '--distribution', '-u', '--user', '--cd'])
      if (words[i]?.text === '--') i++
    } else {
      break
    }
  }
  return i
}

/** The lower-cased cmd switch names in a word, glued runs included (`/s/b` is `s` and `b`, `/a:d/s` is `a` and `s`); a `:` value runs to the next `/`. */
export const cmdSwitches = (word: string): string[] =>
  word.startsWith('/') ? word.slice(1).split('/').map((p) => p.replace(/:.*$/, '').toLowerCase()) : []

// A PowerShell path parameter in its `-Name:value` form, by its name or any unambiguous abbreviation: `-Path:`, `-Pa:`, `-LiteralPath:`, `-L:`, `-LP:`, `-PSPath:`.
const PS_PATH_PARAM = /^-(?:pa|pat|path|l|li|lit|lite|liter|litera|literal|literalp|literalpa|literalpat|literalpath|lp|ps|psp|pspa|pspat|pspath):(.*)$/is

/** The arguments that are not options, skipping the value of each option that takes one in its separate-word form. A PowerShell `-Path:value` is the path `value`. */
export function positionals(args: readonly Word[], valued: ReadonlySet<string>, slashOptions = false): Word[] {
  const out: Word[] = []
  let literal = false
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text
    if (!literal && t === '--') {
      literal = true
      continue
    }
    const named = literal ? null : PS_PATH_PARAM.exec(t)
    if (named !== null) {
      // `-Path: value` with a space after the colon takes the next word as the value.
      const value = named[1] === '' ? args[++i] : { text: named[1]!, quoted: args[i]!.quoted }
      if (value !== undefined) out.push(value)
      continue
    }
    if (!literal && t.length > 1 && t.startsWith('-')) {
      if (valued.has(t)) i++
      continue
    }
    if (!literal && slashOptions && /^\/[A-Za-z?]+(:.*)?$/.test(t)) continue
    out.push(args[i]!)
  }
  return out
}

const CD_COMMANDS = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl'])

// Folds a folder spelling the way `cwdIsRootOrHome` does (slashes forward, no trailing one, lower case on Windows), and on Windows reads Git Bash `/c/...` and WSL `/mnt/c/...` as `c:/...`.
const foldFolder = (p: string, windows: boolean): string => {
  const slashed = p.replace(/\\/g, '/').replace(/\/+$/, '')
  return windows ? slashed.replace(/^\/(?:mnt\/)?([A-Za-z])(?=\/|$)/, '$1:').toLowerCase() : slashed
}

/** Whether a `cd` target is the home folder by its full path; a folder inside it, or a name that merely starts the same, is not. */
const isHomeFolder = (target: string, ctx: WalkContext): boolean =>
  ctx.home !== undefined && ctx.home !== '' && foldFolder(target, ctx.windows) === foldFolder(ctx.home, ctx.windows)

/** Whether a directory-changing command leaves the shell in a filesystem root or the home directory (`wasRoot` is where it started, which `cd ..` keeps), or null when the segment changes no directory. `cd -`, `popd` and anything else that lands somewhere unknown count as not a root, so only a visible root target is refused. */
export function cdLandsAtRoot(seg: Segment, wasRoot: boolean, ctx: WalkContext): boolean | null {
  const run = runWords(seg.words, ctx)
  if (typeof run === 'string') return null
  const at = commandIndex(run)
  const head = run[at]
  if (head === undefined) return null
  const { name } = commandName(head.text)
  if (!CD_COMMANDS.has(name)) return null
  const operands = positionals(run.slice(at + 1), new Set<string>())
  // cmd's `cd /d X` takes the drive switch before the directory; a lone `/d` is the MSYS drive D.
  const target = /^\/d$/i.test(operands[0]?.text ?? '') && operands[1] !== undefined ? operands[1] : operands[0]
  // A bare `cd` goes home in a POSIX shell, but PowerShell 5.1 only prints the location.
  if (target === undefined) return !ctx.powershell && name !== 'popd' && name !== 'pushd'
  if (isRoot(target.text) || isHomeFolder(target.text, ctx)) return true
  if (!wasRoot) return false
  // From a root a target that resolves lexically back to the start keeps the root, as does one that cannot be resolved.
  return isRelativeStart(target.text) || (!/^[\\/]|^[A-Za-z]:/.test(target.text) && /[$`*?[]/.test(target.text))
}

/** A find start that is the working directory itself or only steps up from it (`.`, `./`, `..`, `../..`), as opposed to a subdirectory of it. */
export const isRelativeStart = (start: string): boolean => {
  if (/^[\\/~$%]|^[A-Za-z]:/.test(start)) return false
  const kept: string[] = []
  let segments = 0
  for (const part of start.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue
    segments++
    if (part !== '..') kept.push(part)
    else if (kept.length > 0) kept.pop()
  }
  // Lexical only: the start names the working directory or an ancestor when no named directory is left.
  return kept.length === 0 && (segments > 0 || start.includes('.'))
}

export const texts = (words: readonly Word[]): string[] => words.map((w) => w.text)
export const anyRoot = (words: readonly Word[], glob = false, winOptions = false): boolean => words.some((w) => expandWord(w).some((x) => isRoot(x, glob, winOptions)))

export const FD_VALUED = new Set(['-d', '--max-depth', '--min-depth', '--exact-depth', '-e', '--extension', '-E', '--exclude', '-t', '--type', '-x', '--exec', '-X', '--exec-batch', '-S', '--size', '-c', '--color', '-j', '--threads', '-o', '--owner', '--changed-within', '--changed-before', '--ignore-file', '--base-directory', '--search-path', '--format', '--max-results'])
export const RG_VALUED = new Set(['-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not', '--type-add', '--type-clear', '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-e', '--regexp', '-f', '--file', '-j', '--threads', '-M', '--max-columns', '-d', '--max-depth', '--maxdepth', '-E', '--encoding', '--ignore-file', '-r', '--replace', '--sort', '--sortr', '--pre', '--pre-glob', '--path-separator', '--color', '--colors', '--max-filesize', '--context-separator', '--field-context-separator', '--field-match-separator', '--engine', '--dfa-size-limit', '--regex-size-limit', '--hostname-bin', '--hyperlink-format'])
export const GREP_VALUED = new Set(['-e', '--regexp', '-f', '--file', '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-d', '--directories', '-D', '--devices', '--include', '--exclude', '--exclude-dir', '--exclude-from', '--label', '--binary-files'])
export const DU_VALUED = new Set(['-d', '--max-depth', '-B', '--block-size', '-t', '--threshold', '--exclude', '-X', '--exclude-from', '--files0-from', '--time-style', '--time'])
export const TREE_VALUED = new Set(['-L', '-P', '-I', '-o', '--charset', '--filelimit', '--timefmt', '--sort', '--fromfile'])
export const LS_VALUED = new Set(['-I', '--ignore', '-w', '--width', '-T', '--tabsize', '--block-size', '--time', '--time-style', '--sort', '--format', '--color', '--hide', '--indicator-style', '--quoting-style'])
export const PS_LISTING_VALUED = new Set<string>()

/** True when the word is a short-option cluster (`-rn`, `-lR`) holding one of `letters`. */
export function clusterHas(t: string, letters: string): boolean {
  return /^-[A-Za-z0-9]+$/.test(t) && !t.startsWith('--') && [...t.slice(1)].some((c) => letters.includes(c))
}

/** The primaries that take a value, so a `-maxdepth` right after one is that value and no bound. */
export const VALUED_PRIMARY = new RegExp(
  '^-(i?(name|path|wholename|regex|lname)|x?type|newer.*|[acm](time|min)|user|group|perm|size|links|' +
    'inum|fstype|printf|samefile|uid|gid|used|context)$',
)
export const EXEC_PRIMARY = /^-(exec|execdir|ok|okdir)$/
/** Words that end a `-exec` payload: `;`, an escaped `;` (a lone backslash word when read literally), `+`. */
export const EXEC_END = new Set([';', '\\;', '+', '\\'])
