/** Refuses a shell command that walks a whole filesystem root or the home directory with no depth bound, or that starts the Windows `find.exe` text search with nothing to read, because both outlive a timed-out shell and keep burning CPU. The scanner here is its own because the shared ones lose what this rule reads: `shlexSplit` consumes backslashes (so `C:\` and `C:\Windows\System32\find.exe` stop being paths) and `splitShellSegments` drops which operator joined two commands (a piped `find "x"` reads stdin, a chained one waits on it forever) and does not split a subshell. */
import { refuse, scan, MAX_NESTING, type Segment, type Word, type WalkContext, type WalkRefusal } from './unbounded_walk_scan.js'
import { anyRoot, cdLandsAtRoot, commandIndex, commandName, commandWord, EXEC_END, EXEC_PRIMARY, expandWord, isRelativeStart, isRoot, literalVariableWords, runWords, SKIPPED_KEYWORDS, texts, VALUED_PRIMARY, variableHeadName } from './unbounded_walk_words.js'
import {
  atNestingLimit, envOptions, EXTRA_WALKERS, fedText, inspectDu, inspectFd, inspectFindstr, inspectGrep,
  inspectListing, inspectRecursive, inspectRg, inspectTree, isDepthBound, nestedScript, SHELLS, WALKER_WORD,
} from './unbounded_walk_tools.js'
import {
  listerProven, nonRecursiveUnderUnprovenLister, PLAIN_COMMAND, PLAIN_COMMAND_DIR, STDIN_ROOT, walkerWithFlagsOnly,
  FILE_LIST_COMMANDS, WALKER_FAMILY, WALKER_NAMES, WRAPPER_NAMES, XARGS_FILE_OPTION, XARGS_SHELL_NAMES, XARGS_VALUED,
  XARGS_WALKERS,
  xargsCommand,
} from './unbounded_walk_xargs.js'

/** Whether an unbalanced PowerShell segment can still walk: it names a walker, or runs a variable command. */
function hidesWalk(words: readonly Word[]): boolean {
  const text = words.map((w) => w.text).join(' ')
  const named = text.split(/[^\w$.:\\/-]+/).some((t) => !t.startsWith('$') && WALKER_FAMILY.has(commandName(t).name))
  const bracket = text.search(/[[\]]/)
  return named || (bracket >= 0 && /\$\S+\s+\S/.test(text.slice(bracket)))
}

export type { WalkContext, WalkRefusal } from './unbounded_walk_scan.js'

function inspectFind(
  args: readonly Word[],
  dir: string,
  seg: Segment,
  ctx: WalkContext,
  fromRoot: boolean,
  depth: number,
): WalkRefusal | null {
  const t = texts(args)
  const system32 = /[\\/](system32|syswow64|windows)[\\/]$/i.test(dir)
  const qualified = dir !== '' && !system32
  // Windows `find.exe` takes only slash options, so a `-name`-style primary (or `!`) is how POSIX find shows itself.
  const primary = t.some((x) => /^-[A-Za-z_]{2,}$/.test(x) || x === '!')
  const winOption = t.some((x) => /^\/(v|c|n|i|off|offline)$/i.test(x))
  // A slash option beside a quoted search string is the Windows tool; the same words in Git Bash may be Git find, so only PowerShell (where a bare `find` is find.exe) or an explicit System32 path is refused for it.
  if (system32 || (ctx.windows && winOption && !primary && !qualified && args.some((w) => w.quoted))) {
    if (!ctx.windows || (!system32 && !ctx.powershell)) return null
    const given = args.filter((w) => !/^\/[A-Za-z]+$/.test(w.text))
    return given.length <= 1 && !seg.pipedIn && !seg.redirectedIn ? refuse('find-stdin') : null
  }
  const starts: string[] = []
  let at = 0
  for (; at < t.length; at++) {
    const x = t[at]!
    // BSD find: `-E -s -X -x -d` are flags before the paths, and `-f path` names one. `--` ends the options and the words after it are still the start paths (`find -- /`).
    if (/^-([HLPEXsxd]|O\d)$/.test(x) || x === '--') continue
    if (x === '-D' || x === '-f') {
      if (x === '-f' && t[at + 1] !== undefined) starts.push(...expandWord(args[++at]!))
      else at++
      continue
    }
    if (x.startsWith('-') || x === '!' || x.startsWith('\\(')) break
    starts.push(...expandWord(args[at]!))
  }
  // A bound is `-maxdepth` with digits, outside an `-exec` payload and not another primary's value.
  let bounded = false
  const payloads: Word[][] = []
  for (let i = at; i < t.length; i++) {
    if (EXEC_PRIMARY.test(t[i]!)) {
      let end = i + 1
      while (end < t.length && !EXEC_END.has(t[end]!)) end++
      payloads.push(args.slice(i + 1, end))
      i = end
    } else if (t[i] === '-maxdepth' && !VALUED_PRIMARY.test(t[i - 1] ?? '') && isDepthBound(t[i + 1] ?? '')) {
      bounded = true
    }
  }
  // After `cd /` a find with no path, or a `.`-relative one, starts at that root.
  const atRoot = starts.some((s) => isRoot(s))
  const afterCd = fromRoot && (starts.length === 0 || starts.some(isRelativeStart))
  if ((atRoot || afterCd) && !bounded) return refuse('find')
  // The `-exec` command runs once per start path in the walk, with `{}` standing for it.
  for (const payload of payloads) {
    for (const target of starts.length > 0 ? starts : ['.']) {
      const words = payload.map((w) => ({ text: w.text.split('{}').join(target), quoted: w.quoted }))
      const hit = inspectSegment({ ...seg, words, pipedIn: false, stdin: [], subs: [] }, ctx, depth, fromRoot)
      if (hit !== null) return hit
    }
  }
  // PowerShell runs a bare `find "text"` as the Windows find.exe, which reads standard input when it is given no file.
  const sole = args.length === 1 ? args[0]! : null
  if (ctx.powershell && !primary && !winOption && !qualified && sole !== null && sole.quoted && !seg.pipedIn && !seg.redirectedIn) return refuse('find-stdin')
  return null
}

/** Class C only: whether a walker word among the xargs words would walk a root on stdin; each is tried. */
function xargsStdinWalks(
  args: readonly Word[],
  seg: Segment,
  ctx: WalkContext,
  proven: boolean,
  depth: number,
): boolean {
  for (let j = 0; j < args.length; j++) {
    const { name } = commandName(args[j]!.text)
    const own = args.slice(j + 1)
    const script = own.map((w) => w.text).join(' ').replace(/[\\'"]/g, '')
    if (XARGS_SHELL_NAMES.has(name) && WALKER_WORD.test(script)) return true
    // The other recursive commands are tried only when no proven lister vouches for what they are given.
    if (!WALKER_NAMES.includes(name) && !(EXTRA_WALKERS.has(name) && !proven)) continue
    // A `find` and an `rg` always count: an own start path is no proof, stdin words may add start paths.
    if (name === 'find' || name === 'rg') return true
    if (inspectWalker(name, '', [...own, STDIN_ROOT, STDIN_ROOT], seg, ctx, false, depth) !== null) return true
  }
  return false
}

/** `xargs <command>`: A obscured or unknown word, B walker family, C any other plain word; see Ruling 50. */
function inspectXargs(
  args: readonly Word[],
  seg: Segment,
  ctx: WalkContext,
  depth: number,
  fromRoot: boolean,
  prev: Segment | undefined,
): WalkRefusal | null {
  let i = 0
  while (i < args.length && args[i]!.text.startsWith('-')) {
    if (args[i]!.text === '--') {
      i++
      break
    }
    i += XARGS_VALUED.test(args[i]!.text) ? 2 : 1
  }
  const rest = args.slice(i)
  // No command word: a bare `xargs` runs echo; a backtick command split off its segment is judged as a segment of its own.
  if (rest.length === 0) return null
  // A list read from a file is not the lister's output, so no lister can vouch for it; only a non-walking command may take one.
  const fromFile = args.slice(0, i).some((w) => XARGS_FILE_OPTION.test(w.text))
  if (fromFile && (rest[0]!.quoted || !FILE_LIST_COMMANDS.has(rest[0]!.text))) return refuse('xargs')
  const inner: Segment = { ...seg, words: rest, pipedIn: true, stdin: [], subs: [], xargsInner: true }
  // `xargs xargs xargs ...` recurses once per word, so it stops at the nesting limit like a nested script does.
  const hit = depth < MAX_NESTING ? inspectSegment(inner, ctx, depth + 1, false) : atNestingLimit(rest.map((w) => w.text).join(' '))
  if (hit !== null) return hit
  const proven = listerProven(seg, prev, fromRoot, ctx)
  const parsed = xargsCommand(args)
  // A replace string (`-I{}`) is understood only for grep behind a proven lister; otherwise it is unparsed.
  const first = parsed === null ? undefined : parsed.words[0]
  const firstName = commandName(first?.text ?? '')
  // A plain command outside the walker family, past any timeout or nice, is judged as without a replace string.
  const stepped = parsed === null ? undefined : parsed.words[commandIndex(parsed.words)]
  const steppedName = commandName(stepped?.text ?? '')
  const plainWord = (w: Word | undefined, n: { name: string; dir: string }, stepName: boolean): boolean =>
    w !== undefined && !w.quoted && PLAIN_COMMAND.test(n.name) && PLAIN_COMMAND_DIR.test(n.dir)
    && (!WALKER_FAMILY.has(n.name) || (stepName && (n.name === 'timeout' || n.name === 'nice')))
  const plainOwn = plainWord(first, firstName, true) && plainWord(stepped, steppedName, false)
  const replaceOk = parsed?.replace == null
    || (proven && ['grep', 'egrep', 'fgrep'].includes(firstName.name))
    || plainOwn
  const command = replaceOk ? parsed?.words ?? null : null
  if (command === null || command.length === 0) {
    // The options do not parse, so the command word is unknown: refuse when any word names the family.
    if (args.some((w) => WALKER_FAMILY.has(commandName(w.text).name))) return refuse('xargs')
    return proven ? null : refuse('xargs')
  }
  const head = command[0]!
  const { name, dir } = commandName(head.text)
  if (WALKER_FAMILY.has(name) && !(plainOwn && parsed?.replace != null)) {
    const spec = head.text === name && !head.quoted ? XARGS_WALKERS.get(name) : undefined
    if (spec === undefined) return refuse('xargs')
    const allowed = (proven && walkerWithFlagsOnly(command, spec, parsed!.replace)) || nonRecursiveUnderUnprovenLister(command)
    return allowed
      ? null
      : refuse('xargs')
  }
  const plain = !head.quoted && PLAIN_COMMAND.test(name) && PLAIN_COMMAND_DIR.test(dir)
  if (!plain) return proven ? null : refuse('xargs')
  return xargsStdinWalks(args, seg, ctx, proven, depth) ? refuse('xargs') : null
}

function inspectSegment(
  seg: Segment,
  ctx: WalkContext,
  depth: number,
  fromRoot: boolean,
  next?: Segment,
  prev?: Segment,
  whole?: readonly Segment[],
): WalkRefusal | null {
  // A PowerShell assignment is a statement whose value, or the command it runs, is the text after its operator.
  const run = runWords(seg.words, ctx)
  const words = typeof run === 'string' ? seg.words : run
  const at = commandIndex(words)
  const env = envOptions(words, at)
  const root = fromRoot || (env.chdir !== undefined && isRoot(env.chdir))
  const sub = (script: string, inner: WalkContext = ctx): WalkRefusal | null =>
    depth < MAX_NESTING ? detectUnboundedWalk(script, inner, depth + 1, root) : atNestingLimit(script)
  // Scripts from `$(...)`, backticks in double quotes, heredocs and `env -S` run whatever the command is.
  for (const script of [...seg.subs, ...(env.split === undefined ? [] : [env.split])]) {
    const hit = sub(script)
    if (hit !== null) return hit
  }
  if (run === 'obscured') return refuse('obscured')
  // An unbalanced bracket hides a walk only when the segment also names a walker or runs a variable command.
  if (run === 'unbalanced') return hidesWalk(seg.words) ? refuse('obscured') : null
  const head = words[at]
  if (head === undefined) return null
  // A command word that is a variable (or the argument list) is judged by its one literal value when the same command sets it once, up front.
  const variable = whole === undefined || ctx.powershell || seg.endOp === '|' ? null : variableHeadName(head)
  if (variable !== null) {
    const value = literalVariableWords(whole!, variable)
    // Only a clean result frees the line: a refusal keeps the reason a variable command word always had.
    if (value !== null && inspectSegment({ ...seg, words: [...words.slice(0, at), ...value, ...words.slice(at + 1)] }, ctx, depth, fromRoot, next, prev) === null) return null
  }
  const { name, dir } = commandName(head.text)
  const args = words.slice(at + 1)
  const script = nestedScript(name, args, ctx.windows || ctx.powershell)
  // A script a PowerShell launcher runs is read as PowerShell, whatever the outer harness is.
  const shellCtx: WalkContext = name === 'powershell' || name === 'pwsh' ? { ...ctx, powershell: true } : ctx
  // A shell reads a script from a heredoc, a `<<<` string or a pipe from `echo`, `printf` or `cat`.
  if (SHELLS.has(name) && script === null) {
    const fed = seg.pipedIn && prev !== undefined ? fedText(prev, ctx) : []
    for (const text of [...seg.stdin.map((s) => s.text), ...fed]) {
      const hit = sub(text, shellCtx)
      if (hit !== null) return hit
    }
  }
  // A variable command word (`$F /`) cannot be read statically; refused when its args could walk.
  const headVariable = name.includes('$') && name !== '$'
    && !(ctx.powershell && (seg.group !== 0 || /[.[(]/.test(name) || args.every((w) => w.text === '}')))
    && !(args.length === 0 && seg.endOp === '|'
      && /^([%?]|[A-Z][A-Za-z]+-[A-Z][A-Za-z]+)$/.test(next === undefined ? '' : commandWord(next.words, ctx)))
  if (headVariable && (args.length === 0 || anyRoot(args, false, ctx.powershell)
    || (root && args.some((w) => isRelativeStart(w.text))))) return refuse('obscured')
  if (script !== null) {
    const hit = sub(script, shellCtx)
    if (hit !== null) return hit
    // A script that leaves a quote open in both readings is not one the check can vouch for.
    const open = scan(script, true, shellCtx.powershell).open && scan(script, false, shellCtx.powershell).open
    return open ? refuse('unparsed') : null
  }
  // An xargs command word with a substitution is refused whatever the lister; quoted xargs never gets here.
  if (name === 'xargs' && (seg.substituted || seg.subs.length > 0)) return refuse('xargs')
  if (name === 'xargs') return inspectXargs(args, seg, ctx, depth, root, prev)
  return inspectWalker(name, dir, args, seg, ctx, root, depth)
}

function inspectWalker(
  name: string,
  dir: string,
  args: readonly Word[],
  seg: Segment,
  ctx: WalkContext,
  fromRoot: boolean,
  depth: number,
): WalkRefusal | null {
  switch (name) {
    case 'find':
      return inspectFind(args, dir, seg, ctx, fromRoot, depth)
    case 'fd':
    case 'fdfind':
      return inspectFd(args, fromRoot)
    case 'rg':
      return inspectRg(args, fromRoot, (seg.pipedIn || seg.redirectedIn) && seg.xargsInner !== true)
    case 'grep':
    case 'egrep':
    case 'fgrep':
      return inspectGrep(args, fromRoot)
    case 'du':
      return inspectDu(args, fromRoot)
    case 'tree':
      return inspectTree(args, ctx, fromRoot)
    case 'ls':
    case 'dir':
    case 'gci':
    case 'get-childitem':
      return inspectListing(name, args, ctx, fromRoot)
    case 'findstr':
      return inspectFindstr(args)
    default:
      return EXTRA_WALKERS.has(name) ? inspectRecursive(name, args, fromRoot) : null
  }
}

/** The refusal for a command that starts an unbounded walk of a filesystem root or the home directory, in any pipeline stage, chain or subshell, or null when it does not. A `find` with no path or a `.`-relative one is refused after a `cd` to a root or the home directory; `startsAtRoot` carries that state into a nested `bash -c` script. */
export function detectUnboundedWalk(command: string, ctx: WalkContext, depth = 0, startsAtRoot = false): WalkRefusal | null {
  // Literal backslashes, POSIX escapes (`f\ind`) and, in PowerShell, backticks are all read; any walk refuses.
  const readings: [boolean, boolean][] = [[false, false], [true, false]]
  if (ctx.powershell) readings.push([false, true], [true, true])
  for (const [posix, psEscape] of readings) {
    const hit = walkScan(command, ctx, depth, startsAtRoot, posix, psEscape)
    if (hit !== null) return hit
  }
  return null
}

function walkScan(
  command: string,
  ctx: WalkContext,
  depth: number,
  startsAtRoot: boolean,
  posix: boolean,
  psEscape: boolean,
): WalkRefusal | null {
  // Whether the shell sits in a root or the home directory, per `( ... )` group: a subshell starts from its parent's state and its `cd` does not reach the commands after it.
  const atRoot = new Map<number, boolean>([[0, startsAtRoot]])
  const { segments } = scan(command, posix, psEscape, !ctx.powershell)
  // A `cd` before `||` lands only if it worked: the command right after it runs in the old folder, and the statements after that may be in the new one.
  let deferred: { group: number; value: boolean } | null = null
  for (const [n, seg] of segments.entries()) {
    const prior = deferred
    deferred = null
    if (!atRoot.has(seg.group)) atRoot.set(seg.group, atRoot.get(seg.parentGroup) ?? startsAtRoot)
    const fromRoot = atRoot.get(seg.group)!
    const hit = inspectSegment(seg, ctx, depth, fromRoot, segments[n + 1], segments[n - 1], segments)
    if (hit !== null) return hit
    // A `cd` piped to or from another command, or sent to the background, runs in its own process and leaves the shell where it was; one followed by `||` leaves what follows to run only after it failed.
    const landed = seg.pipedIn || seg.endOp !== '' ? null : cdLandsAtRoot(seg, fromRoot, ctx)
    if (landed !== null) atRoot.set(seg.group, landed)
    if (!seg.pipedIn && seg.endOp === '||') {
      const value = cdLandsAtRoot(seg, fromRoot, ctx)
      if (value !== null) deferred = { group: seg.group, value }
    }
    if (prior !== null) atRoot.set(prior.group, prior.value || (prior.group === seg.group && landed === true))
  }
  return null
}

/** Every command name the guard acts on, so a test can hold hooks_bash.ts's load prefilter to it. */
export const WALK_TRIGGER_NAMES: readonly string[] = [
  ...WALKER_NAMES,
  ...WRAPPER_NAMES,
  ...XARGS_WALKERS.keys(),
  ...EXTRA_WALKERS,
  ...[...SKIPPED_KEYWORDS].filter((k) => !/^(if|then|do|else|elif|while|until)$/.test(k)),
  ...SHELLS,
]
