// Shell / file-tool filter family (Batch H): grep/rg, ls/eza/tree/fd, wc, bat, delta, fzf, lazygit, jq, yq, curl/wget, rsync, diff, ffmpeg, xxd/hexdump, file, ps/top.
//
// Ported faithfully from the Python bash_compress.py shell/file family. Dispatch ordering note: RgFilter must precede GrepFilter — both claim `rg`/`grep`, but RgFilter's matches() only claims commands that carry a context flag (-A/-B/-C/--context) for its context-line stripping; GrepFilter is the catch-all for plain rg/grep matches plus ag/ack/egrep/fgrep and git grep. EzaFilter must precede LsFilter — both claim `ls` (an aliased `alias ls=eza` shell setup means token-goat only ever sees the literal "ls ..." command text), but EzaFilter's matches() only claims a bare 'ls' invocation when an eza-only flag (--tree/--icons/--git/--level/...) is present; a plain `ls` with none of those falls through to LsFilter's simpler truncation.

import { countNoun } from '../util.js'
import { ToolFilter, type CompressContext } from './base.js'
import { collapseDiffBlocksToCap, isDiffAdd, isDiffRemove } from './diff_blocks.js'
import { loadConfig } from '../config.js'
import { gitSubcommandSplit } from './git.js'
import {
  formatPlaces,
  headTailCompress,
  maybeNote,
  normalise,
  pathName,
  pathStem,
  splitGrepArgs,
  truncateMiddle,
  clipGrepLines,
  clipPlainLine,
  capLongLines,
  INPUT_MAX_LINE_CHARS,
} from './helpers.js'
import { stripAnsiEscapes } from '../render/ansi.js'

// --------------------------------------------------------------------------- Grep / rg constants ---------------------------------------------------------------------------

const _GREP_COMPRESS_THRESHOLD = 30
const _GREP_MAX_FILE_LINES = 20
const _GREP_KEEP_HIT_LINES = 20
const _GREP_HIT_LINE_CHARS = 240
// limit: diagnostic lines shown per search. revisit-when: a needed error line is elided
const _GREP_MAX_DIAGNOSTIC_LINES = 10
// Failure diagnostics (denied, cannot open, fatal) that are listed ahead of routine notices under the cap.
const _GREP_ERROR_LINE_RE = /\b(?:error|fatal|cannot|denied|no such|failed|invalid|unmatched)\b/i
// grep 3.0 and ripgrep print binary-file notices on stdout; newer grep sends its notice to stderr.
const _GREP_BINARY_NOTICE_RE = /^(?:Binary file .+ matches|binary file matches \(found )/

/** What a search names to look in: the operands left after the pattern (none is the pattern when `-e`/`-f` supplied it), with flag values stepped over and, for `git`, its global options and the subcommand too. `uncertain` is set when an operand may not be one file (a glob, or for git a revision), so no name may be read out of it. */
function grepSearchTargets(argv: string[]): { files: string[]; uncertain: boolean } {
  const isGit = pathStem(argv[0] ?? '').toLowerCase() === 'git'
  const split = splitGrepArgs(isGit ? (gitSubcommandSplit(argv.slice(1))?.rest ?? []) : argv.slice(1), isRgCommand(argv))
  const before = split.patternByFlag ? split.operands : split.operands.slice(1)
  // For git, what stands before `--` is a revision; only what follows it is a path.
  const candidates = isGit && split.paths !== null ? split.paths : [...before, ...(split.paths ?? [])]
  const revisionLike = isGit && split.paths === null
  const files = candidates.filter((o) => !_GREP_UNCERTAIN_OPERAND_RE.test(o) && !(revisionLike && _gitRevisionLike(o)))
  const hiddenRevision = isGit && split.paths !== null && before.length > 0
  return { files, uncertain: files.length !== candidates.length || hiddenRevision }
}

// A glob character or a revision spelling (`HEAD~2`, `a^`, `$VAR`): the operand may stand for several files or none.
const _GREP_UNCERTAIN_OPERAND_RE = /[*?[{~$]/

/** A `git grep` operand with no `--` before it may be a revision: a hash, a ref spelling, or a bare word such as `HEAD` or `main`. A name with a dot or a slash is taken as a path. */
function _gitRevisionLike(operand: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(operand) || /[\^@:]|\.\./.test(operand) || /^[^./\\]+$/.test(operand)
}

/** True when a grep/rg command asks for one of the two output shapes whose lines are not matches. `-l`/`--files-with-matches` emits a bare path per line and `-c`/`--count` emits `path:count`. Neither is a `path:lineno:text` match line, and GrepFilter's summarizer reads every line as one match on the text before its first colon. So `-l` attributed all 385 paths of an `rg -l export src/` to `src/` -- the search root, which is not a file -- and reported "385 matches across 1 file(s)", destroying the only thing the caller asked for. `-c` was worse in kind: each `path:6` became one match for `path`, so every real count printed as 1, the header's total was the file count, and the top-20 cap then ranked on a number the filter had fabricated. Short flags are matched inside a cluster, not just alone: `grep -rl` and `grep -rc` are the ordinary spellings and an exact-token test misses both. Case is load-bearing -- `-c` is count, `-C` is context. A cluster is only flags up to the first one that takes a value, because that flag consumes the rest of the token: `rg -tcss` is `--type=css`, not `-t -c -s -s`, and reading a `c` out of `css` claimed a match-listing search was a count-only one and shipped every match line uncompressed. Which letters eat the rest is a property of the tool, so the caller passes its own set: {@link _GREP_GLUED_VALUE_SHORT_FLAGS} or {@link _RG_GLUED_VALUE_SHORT_FLAGS}. */
/** A search operand without a leading `./` and trailing separators; the empty string stands for the working folder. */
function _grepOperandRoot(operand: string): string {
  const root = operand.replace(/^(?:\.[\\/])+/, '').replace(/[\\/]+$/, '')
  return root === '.' ? '' : root
}

/** True when `candidate` is the operand root itself or lies below it. */
function _grepPathUnder(candidate: string, root: string): boolean {
  const c = candidate.replace(/^(?:\.[\\/])+/, '')
  if (root === '') return true
  return c === root || c.startsWith(root + '/') || c.startsWith(root + '\\')
}

/** Where the file name ends in a match line: the first colon, skipping the one right after a Windows drive letter (`C:\a.py:12:x`, `C:/a.py:12:x`). */
function _grepPathColon(line: string): number {
  return line.indexOf(':', /^[A-Za-z]:[\\/]/.test(line) ? 2 : 0)
}

/** The file-name field of a match line, or the whole line when it has no separator. */
function _grepLinePath(line: string): string {
  const idx = _grepPathColon(line)
  return idx < 0 ? line : line.slice(0, idx)
}

function grepFlagInCluster(argv: string[], short: string, long: string): boolean {
  const glued = gluedValueShortFlags(argv)
  for (const a of argv) {
    if (a === long || a.startsWith(long + '=')) return true
    if (a.startsWith('--') || !a.startsWith('-') || a.length < 2) continue
    if (!/^-[A-Za-z]+$/.test(a)) continue
    for (const ch of a.slice(1)) {
      if (ch === short) return true
      if (glued.includes(ch)) break
    }
  }
  return false
}

/** Short flags whose value may be glued to the letter, so everything after one in a cluster is that value rather than more flags. The two tools disagree, and one shared set could only ever be wrong for one of them, so each gets its own. grep's are `-A`/`-B`/`-C` (NUM), `-D`/`-d` (ACTION), `-e` (PATTERN), `-f` (FILE), `-m` (NUM) -- the eight entries `grep --help` prints with a value placeholder. `-T` is *not* among them: it is `--initial-tab`, a boolean, so `grep -Tc` is a real count-only search and `grep -Tl` a real files-only one. Treating `T` as value-taking here broke the scan before the `c`/`l` that followed it and handed a count list to the summarizer, which reprinted every file's count as 1. `-g` is the ninth entry and is here for `ack`/`ag`, which read it as a pattern. grep defines no `-g` at all, so carrying it costs grep nothing and keeps those two reading a glued `-gPATTERN` the way they did under the single shared set. */
const _GREP_GLUED_VALUE_SHORT_FLAGS = 'ABCDdefgm'

/** rg's own set, from the synopsis: `-A`/`-B`/`-C`/`-d`/`-j`/`-m`/`-M` (NUM), `-E` (ENCODING), `-e` (PATTERN), `-f` (PATTERNFILE), `-g` (GLOB), `-r` (REPLACEMENT_TEXT), `-t`/`-T` (TYPE). `-r` belongs here and could not be in the shared set it replaces: rg reads it as `--replace`, but grep reads it as `--recursive`, a boolean, and `grep -rl` is the single most common spelling this scan exists to match. Splitting the sets per tool is what lets both be right, so `rg -rlfoo` now reads `lfoo` as replacement text instead of finding a `--files-with-matches` inside it. */
const _RG_GLUED_VALUE_SHORT_FLAGS = 'ABCEMTdefgjmrt'

/** Which set applies is a property of the command, read off `argv[0]` -- not of the filter class that happens to be handling it. GrepFilter's binaries include `rg` and RgFilter's include `grep`, so either class can be handed either tool and "which filter am I" answers the wrong question. */
function gluedValueShortFlags(argv: string[]): string {
  return isRgCommand(argv) ? _RG_GLUED_VALUE_SHORT_FLAGS : _GREP_GLUED_VALUE_SHORT_FLAGS
}

/** Which tool `argv` actually runs, read off `argv[0]`. Several flag letters mean different things in the two tools, so every rule that differs between them asks this rather than the filter class handling the command. */
function isRgCommand(argv: string[]): boolean {
  return pathStem(argv[0] ?? '').toLowerCase() === 'rg'
}

/** Every line is a bare path, never a match. Three spellings produce that shape. `-l`/`--files-with-matches` is the original. Its two siblings were missed when it was fixed and failed the same way at scale: `rg --files-without-match` over `src` reported `394 matches across 1 file(s)` with all 394 paths attributed to the search root, and `rg --files` reported `394 matches across 0 file(s)` with `(unattributed lines: 394)` underneath. Both destroyed the listing the caller asked for; the second is the filter stating outright that it had parsed nothing and shipping a summary regardless. `-L` is grep's short spelling of the inverse listing, but rg reads `-L` as `--follow`, so matching it for both tools would pass an ordinary symlink-following search through whole and suppress real compression. The short form is grep's alone and the long form is shared. `--files` is rg's bare listing and grep has no equivalent, so an exact token test covers it. */
function isFilesOnlySearch(argv: string[]): boolean {
  if (grepFlagInCluster(argv, 'l', '--files-with-matches')) return true
  if (argv.includes('--files')) return true
  if (isRgCommand(argv)) return argv.includes('--files-without-match')
  return grepFlagInCluster(argv, 'L', '--files-without-match')
}

/** Every line is `path:count`, and the count is the answer. `--count-matches` is rg's per-file total of matches rather than matching lines. It shares `-c`'s shape exactly but is spelled independently, so the cluster walk's `--count` test does not see it, and it fell through to the summarizer: `rg --count-matches function src` reported `372 matches across 372 file(s)` with every file printed as `1 match(es)`, because each `path:N` line was read as a single match on `path`. The true total was 4466. grep has no such flag, so the token test needs no tool check. */
function isCountOnlySearch(argv: string[]): boolean {
  return grepFlagInCluster(argv, 'c', '--count') || argv.includes('--count-matches')
}

/** rg's `--json` (or `--json=<value>`) emits one JSON object per line, not `path:line:text` matches. */
function isStructuredOutputSearch(argv: string[]): boolean {
  return argv.some((a) => a === '--json' || a.startsWith('--json='))
}

// --------------------------------------------------------------------------- GrepFilter ---------------------------------------------------------------------------

export class GrepFilter extends ToolFilter {
  readonly name = 'grep'
  override readonly binaries = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ack-grep', 'ug', 'ugrep', 'ast-grep'])

  // A search row whose hit could not be found keeps the input width (4000), because a blind cut at the general 1000 can remove the hit; a row whose hit is found was already clipped around it.
  protected override longLineCap(_argv: string[]): number {
    return INPUT_MAX_LINE_CHARS
  }

  override matches(argv: string[]): boolean {
    if (!argv.length) return false
    const stem = pathStem(argv[0] ?? '').toLowerCase()
    if (this.binaries.has(stem)) return true
    // git grep, also when git's global options come first (git -C dir grep)
    if (stem === 'git') return gitSubcommandSplit(argv.slice(1))?.sub === 'grep'
    return false
  }

  override compress(stdout: string, stderr: string, _exitCode: number, argv: string[], ctx: CompressContext = {}): string {
    const text = this.combineOutput(stdout, stderr)
    // Released whole: the per-file summary below is a lossy restatement of match lines, and neither of these shapes has any. A files-only list IS the answer, and a count list is already one short line per file, so summarising either can only subtract. apply()'s line and byte caps still bound the result, and they disclose what they drop.
    if (isFilesOnlySearch(argv) || isCountOnlySearch(argv) || isStructuredOutputSearch(argv)) return text
    const lines = text.split('\n')
    const nonEmpty = lines.filter(l => l.trim())
    // Under the summarise threshold the raw output ships verbatim, which used to include a 5,000-char hit inside a minified bundle at full length: neither this filter nor apply()'s line/byte caps ever looks at an individual line. Clip those to a window centred on the match instead. The >30-line branch below needs nothing, since it already discards line content entirely.
    if (nonEmpty.length <= _GREP_COMPRESS_THRESHOLD) return clipGrepLines(text, argv)

    // Stderr holds only the tool's diagnostics, and a binary-file notice names no match count: both are shown verbatim and kept out of the totals. A notice used to count as one match in the file it named.
    const diagnosticLines = [
      ...stdout.split('\n').filter(l => _GREP_BINARY_NOTICE_RE.test(l)),
      ...stderr.split('\n').filter(l => l.trim()),
    ]
    // Failure lines come first, so the cap below elides a routine notice before it elides the error.
    const diagnostics = [
      ...diagnosticLines.filter(l => _GREP_ERROR_LINE_RE.test(l)),
      ...diagnosticLines.filter(l => !_GREP_ERROR_LINE_RE.test(l)),
    ]
    const matchLines = stdout.split('\n').filter(l => l.trim() && !_GREP_BINARY_NOTICE_RE.test(l))
    const fileCounts = new Map<string, number>()
    let unattributed = 0
    // grep only prefixes a filename when the search covers more than one file, so a single-file search (e.g. `grep -n alpha b1.txt`) emits bare `12:text` or `12-text` lines with nothing to attribute -- every such line used to fall into the unattributed bucket even though the target file is right there in argv. When the command names exactly one file, attribute those bare lines to it instead.
    const targets = grepSearchTargets(argv)
    const searchFiles = targets.files
    // The one-operand shortcut needs exactly one certain operand: a glob or a revision beside it may stand for many files.
    const singleFile = searchFiles.length === 1 && !targets.uncertain ? searchFiles[0] : undefined
    const operandRoots = searchFiles.map(_grepOperandRoot)
    // With an operand that may stand for many files, any name the rows carry is taken from the rows.
    const searchesCwd = operandRoots.length === 0 || operandRoots.includes('') || targets.uncertain
    // One operand that no output line starts under is a file: every line belongs to it, and no name is read out of the text.
    const singleIsFile = singleFile !== undefined && !matchLines.some((l) => _grepPathUnder(_grepLinePath(l), operandRoots[0]!))
    for (const line of matchLines) {
      if (singleIsFile) {
        fileCounts.set(singleFile!, (fileCounts.get(singleFile!) ?? 0) + 1)
        continue
      }
      // A Windows absolute path (C:\foo\bar.py:12:text) has its own colon right after the single-letter drive, which line.indexOf(':') would otherwise pick up as the field separator -- leaving candidate as just "C" (no '.', '/', or '\\') and silently dumping every match on such a path into the unattributed bucket. Skip past a leading drive-letter colon before looking for the real path/lineno separator.
      const colonIdx = _grepPathColon(line)
      if (colonIdx > 0) {
        const candidate = line.slice(0, colonIdx)
        // Only a path among the operands or below one is a file; a sentence such as `Release v1.2: shipped` has the same shape. A search of the working folder has no operand to compare with, so a name there must at least hold no space.
        const pathLike = candidate.includes('.') || candidate.includes('/') || candidate.includes('\\')
        const belongs = searchesCwd ? !/\s/.test(candidate) : operandRoots.some((r) => _grepPathUnder(candidate, r))
        if (pathLike && belongs) {
          fileCounts.set(candidate, (fileCounts.get(candidate) ?? 0) + 1)
          continue
        }
      }
      if (singleFile !== undefined && (/^\d+[:-]/.test(line) || colonIdx <= 0)) {
        fileCounts.set(singleFile, (fileCounts.get(singleFile) ?? 0) + 1)
        continue
      }
      unattributed++
    }

    const totalMatches = [...fileCounts.values()].reduce((a, b) => a + b, 0) + unattributed
    const numFiles = fileCounts.size
    // These counts are the answer the caller wanted, not a description of what this filter did, so when the clamp dropped part of the input they are a floor and have to say so. Stated flat, a 985,533-byte search of 9,000 matching lines reported `grep: 4685 matches across 40 file(s)`, and the per-file counts below are understated the same way. No file is certain: the count stands alone, since "across 0 files" would be a claim about files that no row or operand backs.
    const acrossFiles = numFiles > 0 ? ` across ${countNoun(numFiles, 'file')}` : ''
    const outLines: string[] = ctx.inputTruncated
      ? [`grep: at least ${countNoun(totalMatches, 'match', 'matches')}${acrossFiles} (counted over a truncated input; per-file counts below are lower bounds)`]
      : [`grep: ${countNoun(totalMatches, 'match', 'matches')}${acrossFiles}`]

    outLines.push(...diagnostics.slice(0, _GREP_MAX_DIAGNOSTIC_LINES))
    if (diagnostics.length > _GREP_MAX_DIAGNOSTIC_LINES) {
      const hidden = diagnostics.length - _GREP_MAX_DIAGNOSTIC_LINES
      outLines.push(`[token-goat: +${countNoun(hidden, 'more diagnostic line')} elided]`)
    }
    const sorted = [...fileCounts.entries()].sort((a, b) => b[1] - a[1])
    const shown = sorted.slice(0, _GREP_MAX_FILE_LINES)
    for (const [fname, count] of shown) {
      outLines.push(`  ${fname}: ${countNoun(count, 'match', 'matches')}`)
    }
    if (sorted.length > _GREP_MAX_FILE_LINES) {
      const remaining = sorted.length - _GREP_MAX_FILE_LINES
      // `-C`/`--context` prints more surrounding lines per match -- it has nothing to do with narrowing which FILES a search touches, so telling the user to reach for it here (the too-many-distinct-files case) never actually helped. A more specific pattern or a path/glob restriction (--include, or a narrower search root) is what actually reduces the file count this elision message is reporting.
      outLines.push(
        `  [token-goat: +${countNoun(remaining, 'more file')} elided; use a more specific pattern or --include=<glob> to narrow]`,
      )
    }
    if (unattributed) {
      outLines.push(`  (unattributed lines: ${unattributed})`)
    }
    const footer = (n: number): string => `[token-goat: grep output compressed from ${nonEmpty.length} lines to ${n} — disable via TOKEN_GOAT_BASH_COMPRESS]`
    // The first match lines ride beside the counts so the model need not ask again; each is cut to a window around the match.
    const hitLines = matchLines.slice(0, _GREP_KEEP_HIT_LINES).map((l) => clipPlainLine(clipGrepLines(l, argv, _GREP_HIT_LINE_CHARS), _GREP_HIT_LINE_CHARS))
    const withHits = [...outLines, `[token-goat: first ${hitLines.length} of ${matchLines.length} match lines; the full copy is stored and named on the last line]`, ...hitLines]
    const plain = [...outLines, footer(outLines.length + 1)].join('\n')
    const rich = [...withHits, footer(withHits.length + 1)].join('\n')
    // Never longer than what it replaces: the hits ride along only while they fit, and a summary that would outgrow the input yields the input.
    const result = rich.length <= text.length ? rich : plain.length <= text.length ? plain : text.trimEnd()
    return this.finalize([result])
  }
}

// --------------------------------------------------------------------------- RgFilter — context-line suppressor for rg/grep -C/-A/-B output ---------------------------------------------------------------------------

const _RG_CONTEXT_THRESHOLD = 30
const _RG_TOP_GROUPS = 5
const _RG_GROUP_THRESHOLD = 10

export class RgFilter extends ToolFilter {
  readonly name = 'rg'
  override readonly binaries = new Set(['rg', 'grep', 'ug', 'ugrep'])

  // Same reason as GrepFilter: a row whose hit was not found keeps up to 4000 chars rather than being cut blind at 1000.
  protected override longLineCap(_argv: string[]): number {
    return INPUT_MAX_LINE_CHARS
  }

  private static readonly _SEP = '--'
  // The path prefix is optional because ripgrep only prints one when the search covers more than one file: `rg -n -C2 pat one.ts` emits `12-text` and `14:text`, not `one.ts-12-text` and `one.ts:14:text`. Requiring the prefix meant neither regex matched anything on a single-file search -- the ordinary shape of the command -- so no context line was ever suppressed there, and the only thing removed was the cosmetic `--` separator, under a note announcing a compression that had not happened.
  private static readonly _CTX_LINE_RE = /^(?:.+-)?\d+-/
  private static readonly _MATCH_LINE_RE = /^(?:.+:)?\d+:/

  /** True when argv carries an actual context flag (-A/-B/-C/--[after|before]-context/--context, short or long form). */
  private static _hasContextFlags(argv: string[]): boolean {
    const longFlags = ['--after-context', '--before-context', '--context']
    for (const a of argv) {
      if (a === '-A' || a === '-B' || a === '-C') return true
      // A context flag may close a cluster of short flags (`-rnA3`, `-nC2`, `-rnB 3`)
      if (/^-[A-Za-z]*[ABC]\d*$/.test(a)) return true
      if (longFlags.some((f) => a === f || a.startsWith(f + '='))) return true
    }
    return false
  }

  // RgFilter only handles context-block output (-A/-B/-C/--context); a plain grep/rg with no context flags falls through to GrepFilter's per-file match-count summarizer, which produces dramatically smaller output. Both line regexes hard-code ripgrep's default field separators (`:` after a match's line number, `-` after a context line's). `--field-match-separator=-` makes a real match read `12-text`, which is exactly the shape this filter drops, so a search that overrides either separator is released to the generic path rather than compressed against an assumption it broke.
  private static _hasCustomFieldSeparator(argv: string[]): boolean {
    const flags = ['--field-match-separator', '--field-context-separator']
    return argv.some((a) => flags.some((f) => a === f || a.startsWith(f + '=')))
  }

  override matches(argv: string[]): boolean {
    if (!super.matches(argv)) return false
    if (RgFilter._hasCustomFieldSeparator(argv)) return false
    return RgFilter._hasContextFlags(argv)
  }

  // A context line is only told apart from a match by its line-number column, which a piped grep or rg prints only for -n / --line-number (rg also for --column and --vimgrep, and -N undoes it). Without the column a match such as `2025-01-01 Release` has the `<digits>-` shape of a context line and was dropped as one. With no flag in argv the output is taken as not numbered and nothing is dropped.
  private static _numbersLines(argv: string[]): boolean {
    let flag: boolean | null = null
    for (const a of argv) {
      if (a === '--line-number' || a === '--column' || a === '--vimgrep') flag = true
      else if (a === '--no-line-number') flag = false
      else if (/^-[A-Za-z]/.test(a)) {
        // Letters after a flag that takes a value (-A3, -e pat) are that value, not more flags.
        for (const ch of a.slice(1)) {
          if (ch === 'n') flag = true
          else if (ch === 'N') flag = false
          else if ('ABCefgmtTjdM'.includes(ch)) break
        }
      }
    }
    return flag === true
  }

  // Path and line of the first match in a group: `path:12:text` on each line, or `12:text` under a path heading line. Empty when the group shows neither.
  private static _groupPlace(group: string): string {
    const lines = group.split('\n')
    for (const line of lines) {
      const withPath = /^(.+?):(\d+):/.exec(line)
      if (withPath) return `${withPath[1]}:${withPath[2]}`
      const bare = /^(\d+):/.exec(line)
      if (bare && lines[0] !== line) return `${lines[0]}:${bare[1]}`
    }
    return ''
  }

  private _compressGroups(groups: string[]): string {
    const scored = groups
      .map((g, i) => ({
        i,
        score: g.split('\n').filter(l => RgFilter._MATCH_LINE_RE.test(l)).length,
      }))
      .sort((a, b) => b.score - a.score)
    const topIdx = new Set(scored.slice(0, _RG_TOP_GROUPS).map(x => x.i))
    const kept = groups.filter((_, i) => topIdx.has(i))
    const suppressed = groups.length - kept.length
    const hiddenPlaces = groups.filter((_, i) => !topIdx.has(i)).map(RgFilter._groupPlace).filter((p) => p !== '')
    const placeNote = hiddenPlaces.length > 0 ? `; hidden at ${formatPlaces(hiddenPlaces)}` : ''
    const joined = kept.join('\n' + RgFilter._SEP + '\n')
    // Groups are ranked by match count, and a sort is stable, so groups tied on that count are kept in the order ripgrep printed them: alphabetical by path. Where the cut falls between two equal scores the survivors were selected by filename, not by relevance, and the note said only that groups were suppressed. Saying which of the two happened is the difference between "these are the densest matches" and "these five came first"; a search where every group has one match is the second, and it is the common case.
    const lastKept = scored[Math.min(_RG_TOP_GROUPS, scored.length) - 1]?.score
    const firstDropped = scored[_RG_TOP_GROUPS]?.score
    const tied = firstDropped !== undefined && firstDropped === lastKept
    return (
      joined +
      `\n[token-goat: ${countNoun(suppressed, 'more match group')} suppressed${tied ? ', tied on match count with the ones kept and separated only by filename order' : ', each with fewer matches than those kept'}${placeNote}: rerun with -l for filenames only]`
    )
  }

  // Same per-line clip GrepFilter applies: every branch below can return match lines verbatim, so the cap is applied once here rather than at each of the five return sites.
  override compress(stdout: string, stderr: string, exitCode: number, argv: string[]): string {
    return clipGrepLines(this._compressBody(stdout, stderr, exitCode, argv), argv)
  }

  private _compressBody(stdout: string, stderr: string, _exitCode: number, argv: string[]): string {
    const text = this.combineOutput(stdout, stderr)
    if (isFilesOnlySearch(argv) || isCountOnlySearch(argv) || isStructuredOutputSearch(argv)) return text
    const lines = text.split('\n')
    if (lines.length <= _RG_CONTEXT_THRESHOLD) return text
    if (!lines.some(l => l === RgFilter._SEP)) return text
    if (!RgFilter._numbersLines(argv)) return text

    const groups = text.split('\n' + RgFilter._SEP + '\n').filter(g => g.trim())
    if (groups.length > _RG_GROUP_THRESHOLD) return this._compressGroups(groups)

    const kept: string[] = []
    let suppressed = 0
    for (const ln of lines) {
      // Separators are dropped but never counted: they are two characters of punctuation, and folding them into the context-line tally both overstates what was removed and lets a run that suppressed no context at all still print the note and grow the output by more than it saved.
      if (ln === RgFilter._SEP) continue
      if (RgFilter._CTX_LINE_RE.test(ln) && !RgFilter._MATCH_LINE_RE.test(ln)) {
        suppressed++
      } else {
        kept.push(ln)
      }
    }
    if (suppressed === 0) return text
    kept.push(
      `[token-goat: ${suppressed} context lines suppressed` +
        ` — rerun with -l for filenames only or without -C/-A/-B for matches only]`,
    )
    return kept.join('\n')
  }
}

// --------------------------------------------------------------------------- LsFilter — basic line-count truncation for ls/dir listings ---------------------------------------------------------------------------

const _LS_PASSTHROUGH = 25
const _LS_MAX_ENTRIES = 10
const _LS_MODE_COLUMN_RE = /^[-dlcbpsDw?][-rwxsStTlL?]{9}[.+@]?\s/
const _LS_HIDDEN_MARKER =
  '[token-goat: {n} — use eza --tree or ls | grep PATTERN to filter]'
const _LS_HIDDEN_MARKER_EXT = '[token-goat: {n} — by type: {ext_summary}]'
// ls reports a bad operand on stderr (GNU, BSD, busybox wording); kept verbatim and outside the entry cap.
const _LS_ERROR_LINE_RE = /^ls: (?:cannot (?:access|open directory) |.+: (?:Permission denied|No such file or directory)$)/

function _lsExtFromLine(line: string): string | null {
  const stripped = line.trimEnd()
  if (stripped.endsWith('/')) return null
  const parts = stripped.split(/\s+/)
  if (!parts.length) return null
  const firstPart = parts[0] ?? ''
  if (firstPart && firstPart[0] === 'd') return null
  const fname = (parts[parts.length - 1] ?? '').replace(/\/$/, '')
  const dotIdx = fname.lastIndexOf('.')
  if (dotIdx <= 0) return ''
  return fname.slice(dotIdx).toLowerCase()
}

function _lsExtSummary(entries: string[], topN = 4): string {
  const extCounts = new Map<string, number>()
  let otherCount = 0
  for (const ln of entries) {
    const ext = _lsExtFromLine(ln)
    if (ext === null) continue
    if (!ext) {
      otherCount++
    } else {
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1)
    }
  }
  const sorted = [...extCounts.entries()].sort((a, b) => b[1] - a[1])
  const top = sorted.slice(0, topN)
  const parts = top.map(([ext, cnt]) => `${ext}×${cnt}`)
  const sumTop = top.reduce((a, [, c]) => a + c, 0)
  const remaining = [...extCounts.values()].reduce((a, b) => a + b, 0) - sumTop + otherCount
  if (remaining > 0) parts.push(`other×${remaining}`)
  return parts.join(' ')
}

// Windows `dir` banner lines ("Volume in drive C is ...", " Directory of C:\...") and the trailing "N File(s)/Dir(s) ... bytes free" summary don't look like Unix `ls` entries at all; recognize them so they aren't folded into the entry list or dropped by truncation.
const _DIR_EXE_BANNER_RE = /^\s*(?:Volume in drive \S+ (?:is|has no label)|Volume Serial Number is|Directory of)/i
const _DIR_EXE_SUMMARY_RE = /^\s*\d[\d,]*\s+(?:File|Dir)\(s\)/i
const _DIR_EXE_DIR_ENTRY_RE = /<DIR>/

export class LsFilter extends ToolFilter {
  readonly name = 'ls'
  override readonly binaries = new Set(['ls', 'll', 'dir'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const lines = stdout.replace(/\s+$/, '').split(/\r?\n/)
    if (lines.length <= _LS_PASSTHROUGH) return this.combineOutput(stdout, stderr)
    const listing = LsFilter._isDirExeOutput(lines) ? this._compressDirExe(lines) : this._splitAndCompress(lines)
    return this.combineOutput(listing, stderr)
  }

  private static _isDirExeOutput(lines: string[]): boolean {
    return lines.some(l => _DIR_EXE_BANNER_RE.test(l)) && lines.some(l => _DIR_EXE_SUMMARY_RE.test(l))
  }

  private _compressDirExe(lines: string[]): string {
    const bannerIdx = new Set<number>()
    const summaryIdx = new Set<number>()
    const entryIdx: number[] = []
    lines.forEach((l, i) => {
      if (_DIR_EXE_BANNER_RE.test(l)) bannerIdx.add(i)
      else if (_DIR_EXE_SUMMARY_RE.test(l)) summaryIdx.add(i)
      else if (l.trim()) entryIdx.push(i)
    })

    if (entryIdx.length <= _LS_MAX_ENTRIES) return lines.join('\n')

    const entrySet = new Set(entryIdx)
    const keptEntryIdx = new Set(entryIdx.slice(0, _LS_MAX_ENTRIES))
    const hiddenCount = entryIdx.length - keptEntryIdx.size
    const fileEntries = entryIdx
      .slice(_LS_MAX_ENTRIES)
      .map(i => lines[i]!)
      .filter(l => !_DIR_EXE_DIR_ENTRY_RE.test(l))
    const extPart = _lsExtSummary(fileEntries)
    const hiddenMarker = extPart
      ? _LS_HIDDEN_MARKER_EXT.replace('{n}', () => countNoun(hiddenCount, 'more entry', 'more entries')).replace('{ext_summary}', () => extPart)
      : _LS_HIDDEN_MARKER.replace('{n}', () => countNoun(hiddenCount, 'more entry', 'more entries'))

    const out: string[] = []
    let hiddenMarkerEmitted = false
    for (let i = 0; i < lines.length; i++) {
      if (bannerIdx.has(i) || summaryIdx.has(i)) {
        out.push(lines[i]!)
      } else if (keptEntryIdx.has(i)) {
        out.push(lines[i]!)
      } else if (entrySet.has(i) && !hiddenMarkerEmitted) {
        out.push(hiddenMarker)
        hiddenMarkerEmitted = true
      }
    }
    return out.join('\n')
  }

  private static _isSectionHeader(line: string): boolean {
    const stripped = line.trimEnd()
    if (!stripped || !stripped.endsWith(':')) return false
    // A long-format entry is told apart by its whole mode column (type letter plus nine permission characters, then a space or an ACL mark), not by its first letter, so `docs:` and `drwx-notes:` stay headers.
    if (_LS_MODE_COLUMN_RE.test(stripped)) return false
    return stripped.length > 1
  }

  private static _compressOneSection(lines: string[]): string[] {
    const out: string[] = []
    let entries: string[]
    if (lines.length && lines[0]!.trimStart().startsWith('total ')) {
      out.push(lines[0]!)
      entries = lines.slice(1)
    } else {
      entries = lines
    }
    // Error lines stay verbatim and outside the cap, so a long listing cannot hide why a path is missing.
    const errors = entries.filter(l => _LS_ERROR_LINE_RE.test(l))
    entries = entries.filter(l => !_LS_ERROR_LINE_RE.test(l))
    if (entries.length <= _LS_MAX_ENTRIES) {
      out.push(...entries, ...errors)
      return out
    }
    out.push(...entries.slice(0, _LS_MAX_ENTRIES))
    const hidden = entries.length - _LS_MAX_ENTRIES
    const extPart = _lsExtSummary(entries.slice(_LS_MAX_ENTRIES))
    if (extPart) {
      out.push(_LS_HIDDEN_MARKER_EXT.replace('{n}', () => countNoun(hidden, 'more entry', 'more entries')).replace('{ext_summary}', () => extPart))
    } else {
      out.push(_LS_HIDDEN_MARKER.replace('{n}', () => countNoun(hidden, 'more entry', 'more entries')))
    }
    out.push(...errors)
    return out
  }

  private _splitAndCompress(lines: string[]): string {
    type Section = { header: string | null; lines: string[] }
    const sections: Section[] = []
    let curHeader: string | null = null
    let curLines: string[] = []

    for (const ln of lines) {
      if (LsFilter._isSectionHeader(ln)) {
        sections.push({ header: curHeader, lines: curLines })
        curHeader = ln
        curLines = []
      } else {
        curLines.push(ln)
      }
    }
    sections.push({ header: curHeader, lines: curLines })

    const out: string[] = []
    for (const { header, lines: sec } of sections) {
      if (header !== null) out.push(header)
      const nonBlank = sec.filter(l => l.trim())
      if (!nonBlank.length) continue
      out.push(...LsFilter._compressOneSection(nonBlank))
    }
    return out.join('\n')
  }
}

// --------------------------------------------------------------------------- EzaFilter — tree / flat-listing compression for eza/exa/ls ---------------------------------------------------------------------------

const _EZA_PASSTHROUGH = 30
const _HEADER_KEYWORDS = new Set(['permission', 'size', 'date', 'user', 'name'])
const _SUMMARY_KEYWORDS = ['director', 'file', 'total']

export class EzaFilter extends ToolFilter {
  readonly name = 'eza'
  override readonly binaries = new Set(['eza', 'exa', 'ls'])

  // Flags eza/exa support that plain GNU/BSD `ls` does not -- used to disambiguate the shared 'ls' binary claim below (a common `alias ls=eza` setup means the literal command text is "ls ...", but token-goat only ever sees that raw text, never the shell's alias resolution).
  private static readonly _EZA_ONLY_FLAGS = new Set([
    '--tree', '-T', '--icons', '--no-icons', '--git', '--git-repos', '--git-repos-no-status', '--level',
  ])

  // LsFilter (registered before EzaFilter in SHELL_FILE_FILTERS) always wins a plain `ls` invocation since binary-name matching alone can't tell a real GNU/BSD `ls` from an `alias ls=eza` shell alias -- the literal command text is "ls ..." either way. Without this gate, EzaFilter's own 'ls' binary claim was permanently unreachable dead code: LsFilter's generic ls-format compressor (no awareness of eza's tree/column output) silently ran on every aliased `ls --tree`/`ls --icons`/etc. invocation instead. Mirrors RgFilter's own `_hasContextFlags` gate, which resolves the same kind of shared-binary ambiguity between itself and GrepFilter.
  override matches(argv: string[]): boolean {
    if (!super.matches(argv)) return false
    const first = argv[0]!
    const stem = pathStem(first).toLowerCase()
    const name = pathName(first).toLowerCase()
    if (stem !== 'ls' && name !== 'ls') return true
    return argv.slice(1).some((a) => EzaFilter._EZA_ONLY_FLAGS.has(a))
  }

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(merged)
    const lines = text.split('\n')
    const nonEmpty = lines.filter(l => l.trim())
    if (nonEmpty.length <= _EZA_PASSTHROUGH) return text

    const isTree = argv.some(a => a === '--tree' || a.startsWith('--tree='))
    if (isTree) return this._compressTree(nonEmpty)
    return this._compressFlatListing(nonEmpty, argv)
  }

  private _compressTree(nonEmpty: string[]): string {
    if (nonEmpty.length <= 60) return nonEmpty.join('\n').trimEnd()
    return headTailCompress(nonEmpty, 40, 10, 'item').trimEnd()
  }

  private _compressFlatListing(nonEmpty: string[], _argv: string[]): string {
    if (nonEmpty.length <= _EZA_PASSTHROUGH) return nonEmpty.join('\n').trimEnd()

    let headerIdx = 0
    if (nonEmpty.length && [..._HEADER_KEYWORDS].some(kw => (nonEmpty[0] ?? '').toLowerCase().includes(kw))) {
      headerIdx = 1
    }

    const kept: string[] = []
    if (headerIdx > 0) kept.push(...nonEmpty.slice(0, headerIdx))

    const dataLines = nonEmpty.slice(headerIdx)
    if (dataLines.length > 30) {
      const compressed = headTailCompress(dataLines, 25, 5, 'entry', 'entries')
      kept.push(...compressed.split('\n'))
    } else {
      kept.push(...dataLines)
    }

    const summaryLines = nonEmpty
      .slice(Math.max(0, nonEmpty.length - 3))
      .filter(l => _SUMMARY_KEYWORDS.some(kw => l.includes(kw)))
    for (const sl of summaryLines) {
      if (!kept.includes(sl)) kept.push(sl)
    }

    return kept.join('\n').trimEnd()
  }
}

// --------------------------------------------------------------------------- TreeFilter — directory-tree depth collapsing ---------------------------------------------------------------------------

const _TREE_PASSTHROUGH = 30

export class TreeFilter extends ToolFilter {
  readonly name = 'tree'
  override readonly binaries = new Set(['tree'])

  private _detect(lines: string[]): boolean {
    return lines.slice(0, 10).some(l => l.includes('├──') || l.includes('└──'))
  }

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const lines = merged.split(/\r?\n/)
    if (lines.length <= _TREE_PASSTHROUGH) return merged
    if (!this._detect(lines)) return merged
    return this._compressTree(lines)
  }

  private static _treeDepthAndPrefix(line: string): { depth: number; prefix: string } {
    for (const connector of ['├── ', '└── ']) {
      const idx = line.indexOf(connector)
      if (idx >= 0) return { depth: Math.floor(idx / 4), prefix: line.slice(0, idx) }
    }
    return { depth: -1, prefix: '' }
  }

  private _compressTree(lines: string[]): string {
    const body = [...lines]
    let summary = ''
    if (body.length && /^\d+ director/.test((body[body.length - 1] ?? '').trim())) {
      summary = body.pop()!
    }

    const out: string[] = []
    let pendingCount = 0
    let pendingPrefix = ''

    const flush = () => {
      if (pendingCount) {
        out.push(`${pendingPrefix}└── [${pendingCount} items]`)
        pendingCount = 0
        pendingPrefix = ''
      }
    }

    for (const line of body) {
      const { depth, prefix } = TreeFilter._treeDepthAndPrefix(line)
      if (depth < 0) {
        flush()
        out.push(line)
      } else if (depth <= 1) {
        flush()
        out.push(line)
      } else {
        if (!pendingPrefix) pendingPrefix = prefix
        pendingCount++
      }
    }
    flush()
    if (summary) out.push(summary)
    return out.join('\n')
  }
}

// --------------------------------------------------------------------------- FdFilter — file-search output (fd/fdfind/find) ---------------------------------------------------------------------------

const _FD_COMPRESS_THRESHOLD = 40

export class FdFilter extends ToolFilter {
  readonly name = 'fd'
  override readonly binaries = new Set(['fd', 'fdfind', 'find'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(merged)
    const lines = text.split('\n')
    const nonEmpty = lines.filter(l => l.trim())
    if (nonEmpty.length <= _FD_COMPRESS_THRESHOLD) return text.trimEnd()
    return headTailCompress(nonEmpty, 35, 5, 'path')
  }
}

// --------------------------------------------------------------------------- WcFilter — normalise wc output (lstrip alignment whitespace) ---------------------------------------------------------------------------

export class WcFilter extends ToolFilter {
  readonly name = 'wc'
  override readonly binaries = new Set(['wc'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(merged)
    const stripped = text.split(/\r?\n/).map(l => l.trimStart())
    return stripped.join('\n').trimEnd()
  }
}

// --------------------------------------------------------------------------- BatFilter — strip bat borders/decorations, head/tail compress ---------------------------------------------------------------------------

const _BAT_BORDER_CHARS = new Set('─━─┬┴┌┐└┘│├┤┼═╔╗╚╝║╠╡╢╣╤╥╦╧╨╩')

function _stripBatBorders(lines: string[]): string[] {
  const out: string[] = []
  for (const line of lines) {
    const s = line.trim()
    if (s && [...s].every(c => _BAT_BORDER_CHARS.has(c))) continue
    out.push(line)
  }
  // Remove first/last blank or border-hint lines
  if (out.length && ((out[0] ?? '').trim() === '' || (out[0] ?? '').includes('──'))) out.shift()
  if (out.length && ((out[out.length - 1] ?? '').trim() === '' || (out[out.length - 1] ?? '').includes('──')))
    out.pop()
  return out
}

export class BatFilter extends ToolFilter {
  readonly name = 'bat'
  override readonly binaries = new Set(['bat', 'batcat'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(stripAnsiEscapes(merged))
    const lines = _stripBatBorders(text.split('\n'))
    const nonEmpty = lines.filter(l => l.trim())
    if (nonEmpty.length <= 50) return lines.join('\n').trimEnd()
    return headTailCompress(nonEmpty, 40, 10, 'line').trimEnd()
  }
}

// --------------------------------------------------------------------------- DeltaFilter — strip delta separators, head/tail compress ---------------------------------------------------------------------------

const _DELTA_SEP_CHARS = new Set('─━')

function _stripDeltaSeparators(lines: string[]): string[] {
  return lines.filter(l => {
    const s = l.trim()
    return !(s && [...s].every(c => _DELTA_SEP_CHARS.has(c)))
  })
}

export class DeltaFilter extends ToolFilter {
  readonly name = 'delta'
  override readonly binaries = new Set(['delta'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(stripAnsiEscapes(merged))
    const lines = _stripDeltaSeparators(text.split('\n'))
    const nonEmpty = lines.filter(l => l.trim())
    if (nonEmpty.length <= 80) return lines.join('\n').trimEnd()
    return headTailCompress(nonEmpty, 60, 20, 'line').trimEnd()
  }
}

// --------------------------------------------------------------------------- FzfFilter — fuzzy finder output (head/tail compress) ---------------------------------------------------------------------------

export class FzfFilter extends ToolFilter {
  readonly name = 'fzf'
  override readonly binaries = new Set(['fzf'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(merged)
    const lines = text.split('\n')
    const nonEmpty = lines.filter(l => l.trim())
    if (nonEmpty.length <= 50) return text.trimEnd()
    return headTailCompress(nonEmpty, 40, 10, 'line').trimEnd()
  }
}

// --------------------------------------------------------------------------- LazyGitFilter — TUI detection / pass-through ---------------------------------------------------------------------------

export class LazyGitFilter extends ToolFilter {
  readonly name = 'lazygit'
  override readonly binaries = new Set(['lazygit'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const hasAnsi = merged.includes('\x1b[') || merged.includes('\x1b(')
    const isEmpty = !merged.trim()
    if (isEmpty || hasAnsi) {
      return '[lazygit is an interactive terminal UI — run it in a terminal session, not piped]'
    }
    return merged.trimEnd()
  }
}

// --------------------------------------------------------------------------- JqFilter — JSON processor output (head/tail compress) ---------------------------------------------------------------------------

export class JqFilter extends ToolFilter {
  readonly name = 'jq'
  override readonly binaries = new Set(['jq'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(merged)
    const lines = text.split('\n')
    const nonEmpty = lines.filter(l => l.trim())
    if (nonEmpty.length <= 200) return text.trimEnd()
    return headTailCompress(nonEmpty, 150, 50, 'line').trimEnd()
  }
}

// --------------------------------------------------------------------------- YqFilter — YAML processor output (head/tail compress) ---------------------------------------------------------------------------

export class YqFilter extends ToolFilter {
  readonly name = 'yq'
  override readonly binaries = new Set(['yq'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const text = normalise(merged)
    const lines = text.split('\n')
    const nonEmpty = lines.filter(l => l.trim())
    if (nonEmpty.length <= 150) return text.trimEnd()
    return headTailCompress(nonEmpty, 100, 50, 'line').trimEnd()
  }
}

// --------------------------------------------------------------------------- CurlFilter — curl/wget HTTP client output ---------------------------------------------------------------------------

const _CURL_VERBOSE_META_RE = /^[*>](\s|$)/
const _CURL_STATUS_RE = /^<\s+HTTP\/[\d.]+\s+(\d{3})/
const _CURL_USEFUL_HEADER_RE =
  /^<\s+(content-type|location|content-length|www-authenticate|retry-after|x-ratelimit(?:-[a-z]+)?):/i
/** The two header lines curl prints once before its transfer meter. Nothing but curl produces them, so they are what licenses the row pattern below to run at all. */
const _CURL_METER_HEADER_RE = /^\s+%\s+Total|^\s+Dload\s+Upload\s/
/** One meter frame: four or five whitespace-separated numbers, optionally led by the carriage return curl uses to overwrite the previous frame in place. This shape is also every row of a whitespace-separated numeric table, which is why it is gated on the header above having already been seen. Ungated, `curl -s <numeric data>` had its entire body deleted and replaced with `[token-goat: dropped N progress lines]` -- total loss, under a note that was wrong about what it had dropped as well as that it had dropped anything. Captured curl output shows why the obvious tighter anchor does not work: the Time Total/Spent/Left columns are blank rather than `--:--:--`, so requiring a time triple would stop matching a real meter. Over-keeping when the header is missing is the correct direction here, since a leaked meter frame costs a few characters and a deleted body costs the answer. */
const _CURL_METER_ROW_RE = /^\d{1,3}\s+\d+\s+\d+\s+\d+\s|^\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+/
const _WGET_NOISE_RE =
  /^--\d{4}-\d{2}-\d{2}|^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} URL:|^(Resolving|Connecting to|Reusing|Sending|Saving to|HTTP request sent|Length:|Location:)/
const _WGET_HTTP_STATUS_RE = /^HTTP\/[\d.]+\s+(\d{3})/
const _WGET_SAVED_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(/

export class CurlFilter extends ToolFilter {
  readonly name = 'curl'
  override readonly binaries = new Set(['curl', 'wget'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    argv: string[],
  ): string {
    const binary = argv.length ? pathStem(argv[0] ?? '').toLowerCase() : 'curl'
    const combined = this.combineOutput(stdout, stderr)
    const lines = combined.split('\n')
    const kept: string[] = []
    let droppedMeta = 0
    let droppedReqHeaders = 0
    let droppedRespHeaders = 0
    let droppedProgress = 0

    if (binary === 'wget') {
      // A quiet wget prints no chatter, so a line that looks like it is downloaded text (wget -qO- url).
      const quiet = argv.some((a) => a === '--quiet' || /^-[A-Za-z0-9]*q/.test(a))
      for (const line of lines) {
        if (_WGET_SAVED_RE.test(line) || _WGET_HTTP_STATUS_RE.test(line)) {
          kept.push(line)
          continue
        }
        if (!quiet && _WGET_NOISE_RE.test(line)) {
          droppedMeta++
          continue
        }
        kept.push(line)
      }
    } else {
      // Set by the meter header and never cleared: curl prints the header once and then overwrites one frame in place, so every frame after it belongs to that meter.
      let sawMeterHeader = false
      // The `*`, `>` and `<` rules read curl's -v trace; without -v those prefixes are body text (a Markdown bullet or quote), so they are left alone
      const verbose = argv.some((a) => a === '--verbose' || /^-[A-Za-z0-9]*v/.test(a))
      for (const line of lines) {
        if (_CURL_METER_HEADER_RE.test(line)) {
          sawMeterHeader = true
          droppedProgress++
          continue
        }
        if (sawMeterHeader && _CURL_METER_ROW_RE.test(line)) {
          droppedProgress++
          continue
        }
        if (verbose && _CURL_STATUS_RE.test(line)) {
          kept.push(line.startsWith('< ') ? line.slice(2).trim() : line)
          continue
        }
        if (verbose && _CURL_USEFUL_HEADER_RE.test(line)) {
          kept.push(line.startsWith('< ') ? line.slice(2).trim() : line)
          continue
        }
        if (verbose && line.startsWith('< ')) {
          droppedRespHeaders++
          continue
        }
        if (verbose && _CURL_VERBOSE_META_RE.test(line)) {
          if (line.startsWith('>')) droppedReqHeaders++
          else droppedMeta++
          continue
        }
        kept.push(line)
      }
    }

    const notes: string[] = []
    maybeNote(notes, droppedMeta, `dropped ${droppedMeta} connection-metadata lines`)
    maybeNote(notes, droppedReqHeaders, `dropped ${droppedReqHeaders} request-header lines`)
    maybeNote(notes, droppedRespHeaders, `dropped ${droppedRespHeaders} response-header lines`)
    maybeNote(notes, droppedProgress, `dropped ${droppedProgress} progress lines`)
    this.emitNotes(kept, notes)
    return this.finalize(kept)
  }
}

// --------------------------------------------------------------------------- RsyncFilter — file-synchronisation output ---------------------------------------------------------------------------

const _RSYNC_LIST_ROW_RE = /^[-dlcbpsD][-rwxsStTlL]{9}\s/
const _RSYNC_FILE_PROGRESS_RE =/^\s+[\d,]+\s+\d+%\s/
const _RSYNC_SUMMARY_RE =
  /^(sent|received|total size|Number of files|Number of created|Number of deleted|Number of regular|speedup)/
const _RSYNC_ERROR_RE =
  /\b(error|ERROR|failed|cannot|permission denied|No such file|rsync error)\b/
// rsync 3.2.7 flist.c: `file has vanished: "path"` (exit 24), `directory has vanished: "path"`, `symlink has no referent: "path"` (exit 23); they carry a path but are messages, not transferred files.
const _RSYNC_MESSAGE_RE = /\b(?:file|directory) has vanished: |\bsymlink has no referent: /
const _RSYNC_MESSAGE_CAP = 30

// -n (dry run) and -i (itemize) count in short clusters; a value option (e f T B M) ends its cluster.
function rsyncModeFlags(argv: readonly string[]): { dryRun: boolean; itemize: boolean } {
  let dryRun = false
  let itemize = false
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i] ?? ''
    if (tok === '--') break
    if (tok === '--dry-run') dryRun = true
    else if (tok === '--itemize-changes') itemize = true
    else if (tok.startsWith('-') && !tok.startsWith('--')) {
      for (let j = 1; j < tok.length; j++) {
        const c = tok.charAt(j)
        if (c === 'n') dryRun = true
        else if (c === 'i') itemize = true
        else if ('efTBM'.includes(c)) {
          // the value is the rest of this token, or the next token when the letter is last
          if (j === tok.length - 1) i++
          break
        }
      }
    }
  }
  return { dryRun, itemize }
}

export class RsyncFilter extends ToolFilter {
  readonly name = 'rsync'
  override readonly binaries = new Set(['rsync'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    argv: string[],
  ): string {
    const merged = this.combineOutput(stdout, stderr)
    const lines = merged.split('\n')
    const kept: string[] = []
    let droppedFiles = 0
    let keptDeleting = 0
    let droppedDeleting = 0
    // With -n (dry run) or -i (itemize) the path lines are the answer, so they are kept.
    const { dryRun, itemize } = rsyncModeFlags(argv)
    const keepPaths = dryRun || itemize

    let keptMessages = 0
    let droppedMessages = 0

    for (const line of lines) {
      if (_RSYNC_MESSAGE_RE.test(line)) {
        if (keptMessages < _RSYNC_MESSAGE_CAP) {
          kept.push(line)
          keptMessages++
        } else {
          droppedMessages++
        }
        continue
      }
      if (_RSYNC_ERROR_RE.test(line)) {
        kept.push(line)
        continue
      }
      if (_RSYNC_SUMMARY_RE.test(line)) {
        kept.push(line)
        continue
      }
      if (_RSYNC_FILE_PROGRESS_RE.test(line)) continue
      if (line.startsWith('deleting ')) {
        // limit: 50 deleting lines kept per run revisit-when: a real --delete run hides paths the user needs
        if (keptDeleting < 50) {
          kept.push(line)
          keptDeleting++
        } else {
          droppedDeleting++
        }
        continue
      }
      const stripped = line.trim()
      // A --list-only row is a mode string, a size, a yyyy/mm/dd date and the name: the date holds slashes, so the row would read as a path line.
      if (!keepPaths && stripped && stripped.includes('/') && !stripped.startsWith('[') && !_RSYNC_LIST_ROW_RE.test(line)) {
        droppedFiles++
        continue
      }
      kept.push(line)
    }

    const notes: string[] = []
    maybeNote(notes, droppedFiles, `collapsed ${droppedFiles} per-file transfer lines`)
    maybeNote(notes, droppedDeleting, `collapsed ${countNoun(droppedDeleting, 'more deleting line', 'more deleting lines')}`)
    maybeNote(notes, droppedMessages, `collapsed ${countNoun(droppedMessages, 'more vanished-file and no-referent message', 'more vanished-file and no-referent messages')}`)
    this.emitNotes(kept, notes)
    return this.finalize(kept)
  }
}

// --------------------------------------------------------------------------- DiffFilter — unified / normal diff output ---------------------------------------------------------------------------

const _DIFF_FILE_HEADER_RE = /^(?:diff\s|---\s)/
const _DIFF_HUNK_RE = /^@@ /
const _DIFF_MAX_FULL_FILES = 20
// Aggregate cap on the non-diff lines the stat-only view carries through (`Only in ...`, `Binary files ... differ`, ...). 40 is double the file-block cap above, so a tree whose every entry differs by presence still reports in full while an adversarial input stays bounded; anything past it is disclosed as a count rather than dropped.
const _DIFF_MAX_STAT_EXTRA_LINES = 40

// True for lines that belong to a unified-diff body or header pair (context/added/removed lines, `@@` hunk headers, `--- `/`+++ ` file headers, and git's `\ No newline at end of file`). Everything else inside or between file blocks is diff-tool commentary about whole files (`Only in ...`, `Binary files ... differ`, `Common subdirectories: ...`) and must survive the stat-only view.
function _isDiffBodyLine(line: string): boolean {
  if (line === '') return true
  const c = line[0] ?? ''
  return c === ' ' || c === '+' || c === '-' || c === '@' || c === '\\'
}

// `diff -r`/`-ru` prints a `diff -ru <old> <new>` command-echo line immediately before each file's `--- `/`+++ ` header pair. Both lines match _DIFF_FILE_HEADER_RE, so a naive splitBlocks() call turns one real file into two blocks (the lone echo line, then the actual `---`/`+++`/hunks content). Merge a lone echo-only block into the block that follows it so each real file is counted — and rendered — exactly once.
function _mergeDiffEchoBlocks(rawBlocks: string[]): string[] {
  const merged: string[] = []
  let pendingEcho: string | null = null
  for (const block of rawBlocks) {
    const blockLines = block.split('\n')
    const isLoneEcho = blockLines.length === 1 && /^diff\s/.test(blockLines[0] ?? '')
    if (isLoneEcho) {
      pendingEcho = block
      continue
    }
    if (pendingEcho !== null) {
      merged.push(`${pendingEcho}\n${block}`)
      pendingEcho = null
    } else {
      merged.push(block)
    }
  }
  if (pendingEcho !== null) merged.push(pendingEcho)
  return merged
}

// A bare `--- ` line is only a real unified-diff file-header boundary when it is immediately followed by a `+++ ` line (the old-file/new-file header pair). Without that lookahead, a removed line whose original content happens to start with `-- ` (SQL/Lua/Haskell comments, a markdown `---` rule, etc.) renders as a line matching `_DIFF_FILE_HEADER_RE` in isolation and would be misdetected as a new file boundary, splitting one file's diff into spurious blocks. `diff `-prefixed lines (git's extended header) are unambiguous and always start a new block.
function _isDiffFileHeaderLine(line: string, nextLine: string | undefined): boolean {
  if (/^diff\s/.test(line)) return true
  if (/^---\s/.test(line) && nextLine !== undefined && /^\+\+\+\s/.test(nextLine)) return true
  return false
}

function _splitDiffFileBlocks(text: string): string[] {
  const lines = text.split('\n')
  const blocks: string[] = []
  let current: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (_isDiffFileHeaderLine(line, lines[i + 1])) {
      if (current.length) blocks.push(current.join('\n'))
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length) blocks.push(current.join('\n'))
  return blocks
}

function _splitIntoHunks(block: string[]): string[][] {
  const hunks: string[][] = []
  let current: string[] = []
  for (const line of block) {
    if (_DIFF_HUNK_RE.test(line) && current.length) {
      hunks.push(current)
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length) hunks.push(current)
  return hunks
}

function _scoreAndCapHunks(hunkLines: string[], maxHunks: number): string[] {
  if (maxHunks <= 0) return hunkLines
  const hunks = _splitIntoHunks(hunkLines)
  const actual = hunks.slice(1)
  if (actual.length <= maxHunks) return hunkLines

  const density = (h: string[]): number => {
    const content = h.slice(1)
    const total = content.length
    if (total === 0) return 0
    const changed = content.filter(l => l.startsWith('+') || l.startsWith('-')).length
    return changed / total
  }

  const scored = actual.map((h, i) => ({ i, d: density(h) }))
  const keepSet = new Set(
    scored
      .slice()
      .sort((a, b) => b.d - a.d)
      .slice(0, maxHunks)
      .map(x => x.i),
  )
  const dropped = scored.filter(x => !keepSet.has(x.i))
  const avg = dropped.length ? dropped.reduce((a, x) => a + x.d, 0) / dropped.length : 0

  const out: string[] = [...(hunks[0] ?? [])]
  for (let i = 0; i < actual.length; i++) {
    if (keepSet.has(i)) out.push(...(actual[i] ?? []))
  }
  out.push(
    `[... ${countNoun(dropped.length, 'more hunk')}, avg density ${avg.toFixed(2)} — likely whitespace/formatting]`,
  )
  return out
}

export class DiffFilter extends ToolFilter {
  readonly name = 'diff'
  override readonly binaries = new Set(['diff', 'diff3', 'sdiff', 'colordiff', 'wdiff'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
    ctx: CompressContext = {},
  ): string {
    const text = this.combineOutput(stdout, stderr)
    const lines = text.split('\n')
    const nonEmpty = lines.filter(l => l)

    if (nonEmpty.length <= 50) return text

    const hasUnified = lines.slice(0, 20).some(l => _DIFF_HUNK_RE.test(l))
    if (hasUnified) return this._compressUnified(lines, ctx.maxLines)
    // truncateMiddle returns maxLines + 1 lines (head + marker + tail), so passing the raw shipping cap here would still overrun it by one and get re-truncated by base.ts step 8, silently dropping this branch's own elision marker along with the count it discloses. Pass cap minus one.
    return truncateMiddle(lines, ctx.maxLines === undefined ? 300 : Math.min(300, ctx.maxLines) - 1).join('\n')
  }

  private _compressUnified(lines: string[], maxLines?: number): string {
    const text = lines.join('\n')
    const rawBlocks = _mergeDiffEchoBlocks(_splitDiffFileBlocks(text))
    const realFiles = rawBlocks.filter(b => _DIFF_FILE_HEADER_RE.test(b.split('\n')[0] ?? ''))

    if (realFiles.length > _DIFF_MAX_FULL_FILES) {
      const statLines = [
        `[token-goat: large diff (${realFiles.length} files); stat-only view]`,
      ]
      // Walk rawBlocks, not realFiles: a recursive diff interleaves non-diff lines (`Only in <dir>: <name>`, `Binary files ... differ`, `Common subdirectories: ...`, plus any preamble ahead of the first file header) with the file blocks, and each one reports a whole file present on only one side, which no stat row can carry. A former version of this branch iterated realFiles alone and dropped every such line without a word. They are kept verbatim and in place, individually clipped by capLongLines, and capped in aggregate at _DIFF_MAX_STAT_EXTRA_LINES with the omitted count disclosed.
      let extrasKept = 0
      let extrasDropped = 0
      const emitExtras = (candidates: string[]): void => {
        const foreign = candidates.filter(l => l.trim() !== '' && !_isDiffBodyLine(l))
        for (const line of capLongLines(foreign)) {
          if (extrasKept >= _DIFF_MAX_STAT_EXTRA_LINES) {
            extrasDropped++
            continue
          }
          extrasKept++
          statLines.push(line)
        }
      }
      for (const blockStr of rawBlocks) {
        const blockLines = blockStr.split('\n')
        const header = blockLines[0] ?? ''
        if (!_DIFF_FILE_HEADER_RE.test(header)) {
          emitExtras(blockLines)
          continue
        }
        const adds = blockLines.filter(isDiffAdd).length
        const dels = blockLines.filter(isDiffRemove).length
        statLines.push(`${header}  +${adds} -${dels}`)
        emitExtras(blockLines.slice(1))
      }
      if (extrasDropped > 0) {
        statLines.push(`[token-goat: ${extrasDropped} more non-diff line${extrasDropped === 1 ? '' : 's'} omitted]`)
      }
      return statLines.join('\n')
    }

    const outParts: string[] = []
    for (const blockStr of rawBlocks) {
      const blockLines = blockStr.split('\n')
      const firstLine = blockLines[0] ?? ''
      if (!firstLine || !_DIFF_FILE_HEADER_RE.test(firstLine)) {
        outParts.push(blockStr)
        continue
      }
      // Apply density cap from [bash_diff] max_hunks_per_file (default 10); falls back to disabled (0) on config load failure.
      let maxHunksPerFile = 0
      try {
        maxHunksPerFile = loadConfig().bash_diff.max_hunks_per_file
      } catch {
        // use fallback above
      }
      // The config-driven density cap (_scoreAndCapHunks, honoring [bash_diff] max_hunks_per_file) is the SINGLE source of truth for the per-file hunk cap, matching git.ts. A former second stage re-capped to a hardcoded 3 here, shadowing any configured value above 3 (including the default of 10); removed.
      const capped = _scoreAndCapHunks(blockLines, maxHunksPerFile)
      outParts.push(capped.join('\n'))
    }
    // outParts still has one entry per file, sized by the per-file hunk cap above; if the combined output still overruns the shipping line cap, base.ts step 8 would otherwise hand it whole to truncateMiddleSmart, which picks survivors by error-keyword content rather than file identity and drops whole file headers without disclosure. Collapse file blocks (not the non-file passthrough entries) to header-plus-summary, budgeted so every file identity survives even when its hunk body does not, mirroring git.ts's _collapseDiffBlocksToCap for the same shipping-cap gap.
    if (maxLines !== undefined && outParts.join('\n').split('\n').length > maxLines) {
      return _collapsePlainDiffBlocksToCap(outParts, maxLines).join('\n')
    }
    return outParts.join('\n')
  }
}

// Plain diff's own dialect for the shared collapse: `diff -ru a/x b/x` file headers, matched against the block's first line only, and `@@` hunk headers. git's `diff --git`/`diff --cc` patterns never match a plain block, which would leave every block here non-file and push it through whole.
function _collapsePlainDiffBlocksToCap(outBlocks: string[], maxLines: number): string[] {
  return collapseDiffBlocksToCap(outBlocks, maxLines, {
    isFileBlock: (block) => _DIFF_FILE_HEADER_RE.test(block.split('\n')[0] ?? ''),
    isHunkHeader: (line) => _DIFF_HUNK_RE.test(line),
  })
}

// --------------------------------------------------------------------------- FfmpegFilter — ffmpeg/ffprobe/ffplay output ---------------------------------------------------------------------------

const _FFMPEG_VERSION_RE = /^ff(?:mpeg|probe|play)\s+version\s/i
const _FFMPEG_BUILD_NOISE_RE = /^\s+(?:built with\b|configuration:|lib(?:av|sw|post)\w+\s+\d)/
const _FFMPEG_METADATA_SECTION_RE = /^\s{2,}Metadata:\s*$/
const _FFMPEG_METADATA_KV_RE = /^\s{4,}(?!Stream\s*#)[\w][\w ]*\s*:\s+/
const _FFMPEG_INPUT_OUTPUT_RE = /^(?:Input|Output)\s+#\d+,/
const _FFMPEG_DURATION_RE = /^\s{2,}Duration:\s/
const _FFMPEG_STREAM_RE = /^\s{4,}Stream\s+#\d+:\d+/
const _FFMPEG_STREAM_MAPPING_RE = /^Stream mapping:\s*$/
const _FFMPEG_PROGRESS_RE = /^\s*frame=\s*\d+\s+fps=/
const _FFMPEG_FINAL_STATS_RE = /^\s*video:\d+kB\s+audio:\d+kB/
const _FFMPEG_PRESS_Q_RE = /^Press\s+\[q\]\s+to\s+quit/

// ffprobe -of/-print_format values whose stdout is machine data, shown verbatim.
const _FFPROBE_STRUCTURED_FORMATS = new Set(['json', 'csv', 'xml', 'flat'])
// -of default=noprint_wrappers=1 names the format before '=', so only that name is compared.
function ffprobeOutputIsStructured(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length - 1; i++) {
    if (argv[i] === '-of' || argv[i] === '-print_format') {
      const [name = ''] = (argv[i + 1] ?? '').split('=')
      return _FFPROBE_STRUCTURED_FORMATS.has(name.toLowerCase())
    }
  }
  return false
}

// Hash muxers write text; the names are those listed in https://ffmpeg.org/ffmpeg-formats.html
const _FFMPEG_TEXT_FORMATS = new Set(['md5', 'crc', 'hash', 'framecrc', 'framemd5', 'framehash', 'streamhash'])
// limit: other spellings of a pipe output (e.g. /dev/stdout) are not recognised revisit-when: a real run shows binary bytes in the output
function ffmpegWritesPipe(argv: string[]): boolean {
  const last = argv[argv.length - 1] ?? ''
  if (!(last === '-' || last.startsWith('pipe:'))) return false
  const fmtAt = argv.lastIndexOf('-f')
  const fmt = fmtAt >= 0 ? (argv[fmtAt + 1] ?? '').toLowerCase() : ''
  return !_FFMPEG_TEXT_FORMATS.has(fmt)
}

export class FfmpegFilter extends ToolFilter {
  readonly name = 'ffmpeg'
  override readonly binaries = new Set(['ffmpeg', 'ffprobe', 'ffplay'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    argv: string[],
  ): string {
    // Muxed output piped to "-" or "pipe:" is binary on stdout, so stdout is not shown for it.
    const textStdout = ffmpegWritesPipe(argv) ? '' : stdout
    // limit: structured ffprobe stdout passes unbounded revisit-when: a report exceeds the output cap
    const structuredOut = ffprobeOutputIsStructured(argv) ? textStdout.trimEnd() : ''
    const primary = [structuredOut ? '' : textStdout, stderr].filter((s) => s.trim() !== '').join('\n')
    const lines = primary.split('\n')

    const kept: string[] = []
    let droppedBuild = 0
    let droppedMeta = 0
    let droppedProgress = 0
    let lastProgress: string | null = null
    let inStreamMapping = false
    let metaIndent = -1

    for (const line of lines) {
      const s = line.trimEnd()
      const lower = s.toLowerCase()

      if (lower.includes('error') || lower.includes('warning')) {
        kept.push(s)
        inStreamMapping = false
        continue
      }
      if (_FFMPEG_VERSION_RE.test(s)) {
        kept.push(s)
        inStreamMapping = false
        continue
      }
      if (_FFMPEG_BUILD_NOISE_RE.test(s)) {
        droppedBuild++
        continue
      }
      if (_FFMPEG_PROGRESS_RE.test(s)) {
        droppedProgress++
        lastProgress = s
        inStreamMapping = false
        continue
      }
      if (_FFMPEG_FINAL_STATS_RE.test(s)) {
        if (lastProgress !== null) {
          kept.push(lastProgress)
          lastProgress = null
          droppedProgress--
        }
        kept.push(s)
        inStreamMapping = false
        continue
      }
      if (_FFMPEG_PRESS_Q_RE.test(s)) {
        droppedMeta++
        inStreamMapping = false
        continue
      }
      if (_FFMPEG_STREAM_MAPPING_RE.test(s)) {
        kept.push(s)
        inStreamMapping = true
        continue
      }
      if (inStreamMapping && s.trimStart().startsWith('Stream #')) {
        kept.push(s)
        continue
      }
      if (_FFMPEG_METADATA_SECTION_RE.test(s)) {
        droppedMeta++
        inStreamMapping = false
        metaIndent = s.length - s.trimStart().length
        continue
      }
      // Key rows are metadata only below a "Metadata:" heading; the ebur128 summary has the same shape.
      if (metaIndent >= 0) {
        const indent = s.length - s.trimStart().length
        if (s.trim() !== '' && indent > metaIndent) {
          if (_FFMPEG_METADATA_KV_RE.test(s)) {
            droppedMeta++
            continue
          }
        } else {
          metaIndent = -1
        }
      }
      if (_FFMPEG_INPUT_OUTPUT_RE.test(s)) {
        kept.push(s)
        inStreamMapping = false
        continue
      }
      if (_FFMPEG_DURATION_RE.test(s)) {
        kept.push(s)
        continue
      }
      if (_FFMPEG_STREAM_RE.test(s)) {
        kept.push(s)
        inStreamMapping = false
        continue
      }
      kept.push(s)
      inStreamMapping = false
    }

    if (lastProgress !== null) {
      kept.push(lastProgress)
      droppedProgress--
    }

    const notes: string[] = []
    maybeNote(notes, droppedBuild, `dropped ${droppedBuild} build-info lines`)
    maybeNote(notes, droppedMeta, `dropped ${droppedMeta} metadata lines`)
    maybeNote(notes, droppedProgress, `collapsed ${droppedProgress} progress lines`)
    maybeNote(notes, stdout !== textStdout, 'binary stdout not shown')
    this.emitNotes(kept, notes)
    const body = this.finalize(kept)
    if (!structuredOut) return body
    return body ? `${body}\n${structuredOut}` : structuredOut
  }
}

// --------------------------------------------------------------------------- BinaryInspectFilter — xxd/hexdump/od/hd output ---------------------------------------------------------------------------

const _BIN_INSPECT_PASSTHROUGH = 64

const _MAGIC_MAP: Array<[string, string]> = [
  ['89504e47', 'PNG image'],
  ['ffd8ff', 'JPEG image'],
  ['25504446', 'PDF document'],
  ['504b0304', 'ZIP archive'],
  ['7f454c46', 'ELF binary'],
  ['4d5a', 'Windows EXE/DLL'],
  ['cafebabe', 'Java class file'],
  ['1f8b', 'gzip archive'],
  ['377abcaf', '7-zip archive'],
]

const _HEX_DUMP_LINE_RE = /^[0-9a-f]{4,}(?::\s+|\s{2,})([0-9a-f][0-9a-f\s]+)/i

function _identifyHexMagic(firstLine: string): [string, string] {
  const m = _HEX_DUMP_LINE_RE.exec(firstLine)
  if (!m) return ['', 'unrecognised format']
  const raw = (m[1] ?? '').replace(/\s/g, '').toLowerCase()
  const magic8 = raw.slice(0, 8)
  if (magic8.length < 4) return ['', 'unrecognised format']
  for (const [prefix, description] of _MAGIC_MAP) {
    if (magic8.startsWith(prefix)) return [magic8.slice(0, prefix.length), description]
  }
  return [magic8, 'unknown binary type']
}

export class BinaryInspectFilter extends ToolFilter {
  readonly name = 'xxd'
  override readonly binaries = new Set(['xxd', 'hexdump', 'od', 'hd'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const lines = stdout.replace(/\s+$/, '').split(/\r?\n/)
    if (lines.length <= _BIN_INSPECT_PASSTHROUGH) return this.combineOutput(stdout, stderr)
    const total = lines.length
    const [magicHex, description] = _identifyHexMagic((lines[0] ?? '').replace(/\r?\n$/, ''))
    const summary = magicHex
      ? `[token-goat: hex dump of ${total} lines — detected: ${description} (magic: ${magicHex})]`
      : `[token-goat: hex dump of ${total} lines — ${description}]`
    const kept = [...lines.slice(0, 2), summary + '\n']
    return this.combineOutput(this.finalize(kept), stderr)
  }
}

// --------------------------------------------------------------------------- FileTypeFilter — `file` command pass-through with batch truncation ---------------------------------------------------------------------------

const _FILE_BATCH_LIMIT = 20

export class FileTypeFilter extends ToolFilter {
  readonly name = 'file'
  override readonly binaries = new Set(['file'])

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    const lines = stdout.replace(/\s+$/, '').split(/\r?\n/)
    if (lines.length <= _FILE_BATCH_LIMIT) return this.combineOutput(stdout, stderr)
    const remaining = lines.length - _FILE_BATCH_LIMIT
    const kept = [...lines.slice(0, _FILE_BATCH_LIMIT), `[token-goat: ${countNoun(remaining, 'more file entry', 'more file entries')} truncated]\n`]
    return this.combineOutput(this.finalize(kept), stderr)
  }
}

// --------------------------------------------------------------------------- PsFilter — ps/top/tasklist process listing ---------------------------------------------------------------------------

const _PS_MIN_LINES = 20
const _PS_HEADER_KEYWORDS = new Set(['PID', 'COMMAND', 'CMD', 'IMAGE NAME', '%CPU', 'UID'])
const _PS_TOP_PREFIXES = ['top -', 'tasks:', '%cpu', 'mib ', 'kib ', 'gib ']
const _PS_DEV_SUBSTRINGS = [
  'python', 'node', 'uvicorn', 'gunicorn', 'django', 'flask', 'fastapi',
  'cargo', 'rustc', 'go ', 'java', 'ruby', 'rails', 'php', 'postgres',
  'mysql', 'redis', 'nginx', 'caddy', 'docker', 'kubectl', 'npm',
  'pnpm', 'yarn', 'bun', 'deno', 'git', 'ssh',
]

const _PS_COLUMN_NAMES = new Set([
  'PID', 'PPID', 'PGID', 'WINPID', 'USER', 'UID', 'COMMAND', 'CMD', 'TTY', 'STAT', 'STIME', 'START', 'TIME', 'TIME+',
  '%CPU', '%MEM', 'VSZ', 'RSS', 'VIRT', 'SHR', 'PRI', 'ADDR', 'WCHAN', 'ARGS',
])

/** Index of the column-header line, or -1: only the first line after top's summary block counts, and only when it reads as a header. */
function _psHeaderIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const stripped = (lines[i] ?? '').trim()
    if (!stripped) continue
    const lower = stripped.toLowerCase()
    if (_PS_TOP_PREFIXES.some(pfx => lower.startsWith(pfx))) continue
    return _psLooksLikeHeader(stripped) ? i : -1
  }
  return -1
}

function _psLooksLikeHeader(stripped: string): boolean {
  if (stripped.toUpperCase().startsWith('IMAGE NAME')) return true
  const tokens = stripped.split(/\s+/)
  const known = new Set(tokens.map(t => t.toUpperCase()).filter(t => _PS_COLUMN_NAMES.has(t)))
  if (known.size < 2) return false
  const pidCol = tokens.findIndex(t => t.toUpperCase() === 'PID')
  return pidCol === -1 || !/^\d+$/.test(tokens[pidCol] ?? '')
}

function _psHasUserColumn(headerUpper: string, headerTokens: string[]): boolean {
  if (headerUpper.includes('USER NAME')) return true
  return headerTokens.some(t => ['USER', 'UID', 'USERNAME', 'LOGNAME'].includes(t.toUpperCase()))
}

function _psKeepLine(
  line: string,
  opts: {
    cpuCol: number | null
    memCol: number | null
    cmdStart: number
    isTasklist: boolean
    currentUser: string
  },
): boolean {
  const { cpuCol, memCol, cmdStart, isTasklist, currentUser } = opts
  if (isTasklist) {
    return _PS_DEV_SUBSTRINGS.some(sub => line.toLowerCase().includes(sub))
  }
  const cols = line.split(/\s+/).filter(Boolean)
  if (!cols.length) return false
  if (currentUser && (cols[0] ?? '').toLowerCase() === currentUser) return true
  const cmdStr =
    cols.length > cmdStart ? cols.slice(cmdStart).join(' ').toLowerCase() : line.toLowerCase()
  if (_PS_DEV_SUBSTRINGS.some(sub => cmdStr.includes(sub))) return true
  if (
    cpuCol !== null &&
    memCol !== null &&
    cols.length > Math.max(cpuCol, memCol)
  ) {
    const cpu = parseFloat(cols[cpuCol] ?? '')
    const mem = parseFloat(cols[memCol] ?? '')
    if (!isNaN(cpu) && !isNaN(mem) && (cpu > 5.0 || mem > 2.0)) return true
  }
  return false
}

export class PsFilter extends ToolFilter {
  readonly name = 'ps'
  override readonly binaries = new Set(['ps', 'top', 'pstree', 'tasklist'])

  static detect(stdout: string): boolean {
    for (const line of stdout.split(/\r?\n/)) {
      const stripped = line.trim()
      if (!stripped) continue
      if (stripped.toLowerCase().startsWith('top -')) return true
      const upper = stripped.toUpperCase()
      if ([..._PS_HEADER_KEYWORDS.values()].some(kw => upper.includes(kw))) return true
      break
    }
    return false
  }

  protected override compressBody(
    stdout: string,
    stderr: string,
    _exitCode: number,
    _argv: string[],
  ): string {
    return this.combineOutput(this.keepProcessLines(stdout), stderr)
  }

  // Trims process rows from stdout only; stderr is appended by compressBody, so it survives.
  private keepProcessLines(stdout: string): string {
    const lines = stdout.split(/\r?\n/)
    if (lines.length <= _PS_MIN_LINES) return stdout

    const colHeaderIdx = _psHeaderIndex(lines)
    if (colHeaderIdx === -1) return stdout

    const headerUpper = (lines[colHeaderIdx] ?? '').toUpperCase()
    const isTasklist = headerUpper.includes('IMAGE NAME')
    const headerTokens = (lines[colHeaderIdx] ?? '').split(/\s+/).filter(Boolean)
    // A system process is only known by its owner: with no user column no row can be called one.
    if (!_psHasUserColumn(headerUpper, headerTokens)) return stdout
    const cpuCol = headerTokens.findIndex(t => t.toUpperCase() === '%CPU')
    const memCol = headerTokens.findIndex(t => t.toUpperCase() === '%MEM')
    const cmdStart = (() => {
      const idx = headerTokens.findIndex(t => t.toUpperCase() === 'COMMAND' || t.toUpperCase() === 'CMD')
      return idx >= 0 ? idx : 10
    })()
    const currentUser = (process.env['USERNAME'] ?? process.env['USER'] ?? '').toLowerCase()

    const kept: string[] = []
    let suppressedCount = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? ''
      if (i <= colHeaderIdx) {
        kept.push(line)
        continue
      }
      const stripped = line.trim()
      if (!stripped) {
        kept.push(line)
        continue
      }
      if (isTasklist && /^[= ]+$/.test(stripped)) {
        kept.push(line)
        continue
      }
      if (_psKeepLine(line, { cpuCol: cpuCol >= 0 ? cpuCol : null, memCol: memCol >= 0 ? memCol : null, cmdStart, isTasklist, currentUser })) {
        kept.push(line)
      } else {
        suppressedCount++
      }
    }

    if (suppressedCount === 0) return stdout
    while (kept.length && !(kept[kept.length - 1] ?? '').trim()) kept.pop()
    kept.push(`[suppressed ${suppressedCount} system processes]`)
    return this.finalize(kept)
  }
}

// --------------------------------------------------------------------------- Singletons ---------------------------------------------------------------------------

export const grepFilter = new GrepFilter()
export const rgFilter = new RgFilter()
export const lsFilter = new LsFilter()
export const ezaFilter = new EzaFilter()
export const treeFilter = new TreeFilter()
export const fdFilter = new FdFilter()
export const wcFilter = new WcFilter()
export const batFilter = new BatFilter()
export const deltaFilter = new DeltaFilter()
export const fzfFilter = new FzfFilter()
export const lazyGitFilter = new LazyGitFilter()
export const jqFilter = new JqFilter()
export const yqFilter = new YqFilter()
export const curlFilter = new CurlFilter()
export const rsyncFilter = new RsyncFilter()
export const diffFilter = new DiffFilter()
export const ffmpegFilter = new FfmpegFilter()
export const binaryInspectFilter = new BinaryInspectFilter()
export const fileTypeFilter = new FileTypeFilter()
export const psFilter = new PsFilter()

// --------------------------------------------------------------------------- SHELL_FILE_FILTERS — ordered to match Python FILTERS registry: RgFilter before GrepFilter (both claim rg/grep; RgFilter handles context-line stripping), LsFilter before EzaFilter (both claim ls/eza; LsFilter applies simpler truncation), DiffFilter before LsFilter (per Python ordering). ---------------------------------------------------------------------------

export const SHELL_FILE_FILTERS: ToolFilter[] = [
  // Grep family — RgFilter (context stripper) before GrepFilter (file-count summariser)
  rgFilter,
  grepFilter,
  // HTTP clients
  curlFilter,
  rsyncFilter,
  // Media processing
  ffmpegFilter,
  // Diff tool (plain POSIX diff; git diff is handled by GitFilter)
  diffFilter,
  // Directory listings — EzaFilter before LsFilter: EzaFilter's matches() gate falls through to LsFilter for a plain `ls` with no eza-only flag, but must run FIRST so it can actually claim an aliased `ls --tree`/`ls --icons`/etc. invocation (see EzaFilter.matches doc comment).
  ezaFilter,
  lsFilter,
  fdFilter,
  wcFilter,
  treeFilter,
  batFilter,
  deltaFilter,
  fzfFilter,
  lazyGitFilter,
  jqFilter,
  yqFilter,
  // Binary / file inspection
  binaryInspectFilter,
  fileTypeFilter,
  // Process listing
  psFilter,
]
