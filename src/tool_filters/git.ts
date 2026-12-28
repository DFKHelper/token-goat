// Batch D — git filter family.
//
// Faithfully ported from the Python `bash_compress.py` git family: GitFilter (generic catch-all), GitLogFilter, GitDiffFilter, GitStatusVerboseFilter, GitBlameFilter, GitCommitFilter, GitPushFilter.
//
// Dispatch order in GIT_FILTERS: specific subcommand filters first, generic GitFilter last. GitFilter remains the catch-all for every other git subcommand not claimed by a more specific filter.
//
// CRLF warning stripping runs via postNormalise on every stream before the per-subcommand compressor sees the text — the base class pipeline calls it after normalise() on both stdout and stderr.

import { countNoun } from '../util.js'
import { ToolFilter } from './base.js'
import type { CompressContext } from './base.js'
import { collapseDiffBlocksToCap, isDiffAdd, isDiffRemove } from './diff_blocks.js'
import { loadConfig } from '../config.js'
import {
  ERROR_SIGNAL_RE,
  dedupeCombinedOutput,
  pathName,
  pathStem,
  splitBlocks,
  squeezeBlankLines,
} from './helpers.js'
import { echoedValue } from '../hint_suggestion_guard.js'
import { lockfileDiffSummary } from '../lockfiles.js'

// git flags that take a value in the following token. When scanning argv for subcommand-identifying positional tokens (matches()/compress() subcommand detection), the value token of one of these must be skipped entirely, not scanned for a word that happens to match another filter's subcommand keyword -- e.g. `git commit -m "please push and rebase"` must never be mistaken for a `push`/`rebase` command just because that word appears inside the message text.
const _GIT_VALUE_FLAGS = new Set([
  '-m',
  '--message',
  '-c',
  '--reuse-message',
  '-C',
  '--reedit-message',
  '-F',
  '--file',
  '--author',
  '--date',
  '--git-dir',
  '--work-tree',
])

/** Positional (non-flag) args for git argv, skipping the value token of known value-taking git flags (`-m <msg>`, `--message <msg>`, ...) so a word inside a flag's value can never be mistaken for a subcommand keyword by the `<=3`-token subcommand scan in `matches()`. */
function gitPositionalArgs(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a.startsWith('-')) {
      const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a
      if (!a.includes('=') && _GIT_VALUE_FLAGS.has(flag)) i++
      continue
    }
    out.push(a)
  }
  return out
}

/** Git subcommand and the args after it, stepping over git's global options and their values. */
export function gitSubcommandSplit(args: string[]): { sub: string; rest: string[] } | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a.startsWith('-')) {
      if (!a.includes('=') && _GIT_VALUE_FLAGS.has(a)) i++
      continue
    }
    return { sub: a, rest: args.slice(i + 1) }
  }
  return undefined
}

// --------------------------------------------------------------------------- CRLF warning stripping (git.postNormalise) ---------------------------------------------------------------------------

// Modern git 2.37+: self-contained single-line warning
const _GIT_CRLF_MODERN_RE =
  /^warning: in the working copy of '[^']+', (?:LF will be replaced by CRLF|CRLF will be replaced by LF) the next time Git touches it\.?\r?$/m

// Legacy pre-2.37: header line
const _GIT_CRLF_WARNING_RE =
  /^warning: (?:LF will be replaced by CRLF|CRLF will be replaced by LF) in [^\r\n]+\.?\r?$/

// Legacy continuation line that follows the header
const _GIT_CRLF_CONTINUATION_RE =
  /^The file will have its original line endings in your working directory\.?\r?$/

/** Strip git LF/CRLF line-ending normalisation warnings from text. */
function _stripGitCrlfWarnings(text: string): string {
  if (
    !text.includes('will be replaced by') &&
    !text.includes('original line endings') &&
    !text.includes('next time Git touches it')
  ) {
    return text
  }
  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  const n = lines.length
  while (i < n) {
    const line = lines[i]!
    if (_GIT_CRLF_MODERN_RE.test(line)) {
      i++
      continue
    }
    if (_GIT_CRLF_WARNING_RE.test(line)) {
      // Legacy pair: skip the header and its continuation if present.
      if (i + 1 < n && _GIT_CRLF_CONTINUATION_RE.test(lines[i + 1]!)) {
        i += 2
      } else {
        i++
      }
      continue
    }
    if (_GIT_CRLF_CONTINUATION_RE.test(line)) {
      i++
      continue
    }
    out.push(line)
    i++
  }
  return out.join('\n')
}

// --------------------------------------------------------------------------- Shared base: postNormalise strips CRLF warnings on every stream ---------------------------------------------------------------------------

abstract class GitBaseFilter extends ToolFilter {
  override readonly binaries = new Set(['git'])

  // Overrides ToolFilter.matches() to scan gitPositionalArgs() instead of the generic positionalArgs() -- git's subcommand-identifying tokens must skip the value of -m/--message and other value-taking flags, or a word inside a commit message could be mistaken for another filter's subcommand keyword.
  override matches(argv: string[]): boolean {
    if (argv.length === 0) return false
    const first = argv[0]!
    const stem = pathStem(first).toLowerCase()
    const name = pathName(first).toLowerCase()
    if (!this.binaries.has(stem) && !this.binaries.has(name)) return false
    if (this.subcommands.size === 0) return true
    return gitPositionalArgs(argv.slice(1))
      .slice(0, 3)
      .some((tok) => this.subcommands.has(tok))
  }

  override postNormalise(text: string): string {
    return _stripGitCrlfWarnings(text)
  }
}

// --------------------------------------------------------------------------- Shared git regexes used across multiple filters ---------------------------------------------------------------------------

const _GIT_LOG_COMMIT_RE = /^commit [0-9a-f]{7,}/
// `diff --git ` for normal diffs; `diff --cc ` for combined diffs (merge-commit conflict resolutions, e.g. `git diff --cc <merge-sha>` / `git show --cc <merge-sha>`).
const _GIT_DIFF_FILE_RE = /^diff --(?:git|cc|combined) /
const _GIT_DIFF_FILE_ANYWHERE_RE = new RegExp(_GIT_DIFF_FILE_RE.source, 'm')
// `@@ -a,b +c,d @@` for normal diffs; combined diffs (`diff --cc`) use one extra `@` per parent being merged, e.g. `@@@ -a,b -c,d +e,f @@@` for a 2-parent merge. Without this, large-hunk truncation never engages on a combined diff's hunks -- they're indistinguishable from plain content and the whole (potentially huge) hunk passes through untouched.
const _GIT_DIFF_HUNK_RE = /^@{2,}\s/

// --------------------------------------------------------------------------- GitLogFilter — "git log" ---------------------------------------------------------------------------

const _GIT_LOG_ONELINE_RE = /^[0-9a-f]{7,}\s/
// Same as _GIT_LOG_ONELINE_RE but tolerant of a leading `--graph` ASCII-art prefix (e.g. `| * `, `|/  `, `*   `), so connector-only lines (no commit hash) aren't mistaken for commit lines when counting/capping oneline commits.
const _GIT_LOG_ONELINE_GRAPH_RE = /^[|\\/* ]*[0-9a-f]{7,}\s/
const _GIT_LOG_GRAPH_ONLY_RE = /^[|\\/* ]+$/
// The line the input clamp leaves where it cut the middle of an over-long output.
const _GIT_LOG_CLAMP_MARKER_RE = /^\.\.\. \[\d+ more lines? elided by token-goat\]$/
const _GIT_LOG_MERGE_RE = /^Merge:/
const _GIT_LOG_AUTHOR_RE = /^Author:\s+(.+)/
const _GIT_LOG_DATE_RE = /^Date:\s+(.+)/

/** Reduces one commit block's lines to its `hash` / `Merge:` / `  author | date | "subject"` header summary, dropping the message body and any stat/patch lines. Shared by {@link _compressGitLogFull} (whole-block collapse above 10 commits) and {@link _compressGitLogCapped} (per-commit collapse when the shipping line cap would otherwise be blown by commit message bodies alone). */
function _summariseCommitHeader(lines: string[]): string[] {
  const hashLine = lines[0] ?? ''
  const merge = lines.find((ln) => _GIT_LOG_MERGE_RE.test(ln)) ?? ''
  let author = ''
  let dateStr = ''
  let subject = ''
  for (const ln of lines) {
    if (!author) {
      const m = _GIT_LOG_AUTHOR_RE.exec(ln)
      if (m) author = (m[1] ?? '').split('<')[0]!.trim()
    }
    if (!dateStr) {
      const m = _GIT_LOG_DATE_RE.exec(ln)
      if (m) dateStr = (m[1] ?? '').trim()
    }
    if (!subject && ln.startsWith('    ') && ln.trim()) {
      subject = ln.trim()
    }
  }
  const parts = [hashLine]
  if (merge) parts.push(merge)
  const detailParts: string[] = []
  if (author) detailParts.push(author)
  if (dateStr) detailParts.push(dateStr)
  if (subject) detailParts.push(`${echoedValue(subject)}`)
  if (detailParts.length) parts.push('  ' + detailParts.join(' | '))
  return parts
}

/** Collapse commits to one-liner summaries when there are more than 10. */
function _compressGitLogFull(stdout: string, stderr: string): string {
  const blocks = splitBlocks(stdout, _GIT_LOG_COMMIT_RE)
  if (!blocks.length) return stdout
  const prelude = !_GIT_LOG_COMMIT_RE.test(blocks[0]!) ? blocks[0]! : ''
  const commits = blocks.filter((b) => _GIT_LOG_COMMIT_RE.test(b))
  if (commits.length <= 10) return stdout

  const collapsed = commits.map((block) => _summariseCommitHeader(block.split('\n')).join('\n'))
  let text = (prelude ? prelude + '\n' : '') + collapsed.join('\n\n')
  if (stderr.trim()) text += '\n---\n' + stderr.replace(/\s+$/, '')
  return text
}

/** Compress -p/--patch log: truncate large diff sections per commit. */
// Caps the diff/patch portion of a single commit block (header lines kept in full, diff lines truncated past `maxLines`). Factored out of _compressGitLogPatch so the oneline+patch combo in _compressGitLogEnhanced can apply the identical per-commit truncation to blocks split on the oneline commit-header boundary instead of the verbose "commit <hash>" boundary.
function _capPatchLinesInBlock(block: string, minLines: number, lineShare?: number): string {
  const lines = block.split('\n')
  const diffStart = lines.findIndex((ln) => _GIT_DIFF_FILE_RE.test(ln))
  if (diffStart === -1) return block
  const headerLines = lines.slice(0, diffStart)
  // With few commits shown, the whole line budget is shared among them: a commit's patch may take its share less its header, and never less than `minLines`.
  const maxLines = lineShare === undefined ? minLines : Math.max(minLines, lineShare - headerLines.length)
  let diffLines = lines.slice(diffStart)
  if (diffLines.length > maxLines) {
    // The budget is spent on both ends of the patch rather than all on its front. A commit's patch runs file by file, so a head-only cap showed the first file and dropped every later one outright: on a commit touching a dozen files, the one the reader was looking for was usually not the alphabetically first. The split is weighted towards the head, since a hunk's opening carries the file header that says what is being changed.
    const tailKeep = Math.min(10, Math.floor(maxLines / 3))
    const headKeep = maxLines - tailKeep
    const elided = diffLines.length - maxLines
    diffLines = [
      ...diffLines.slice(0, headKeep),
      `--- patch: ${elided} lines omitted by token-goat ---`,
      ...diffLines.slice(diffLines.length - tailKeep),
    ]
  }
  return [...headerLines, ...diffLines].join('\n')
}

/** Shared by _compressGitLogPatch/_compressGitLogStat: split into commit blocks, cap each block via `capBlock`, and rejoin with prelude/stderr -- identical shape, only the per-block truncation differs (patch-line cap vs. stat-file cap). */
// Git indents a commit message body by exactly four spaces; stat lines start with one space, name-only lines at column 0, numstat/name-status lines with a digit or status letter -- so a four-space-indent test is enough to tell a message-body line from every stat/patch shape this function handles, without needing to know which of those shapes it is looking at.
const _GIT_LOG_MESSAGE_LINE_RE = /^ {4}/

/** Drops a commit block's message-body lines (kept intact by `capBlock` above), leaving only its header summary plus whatever stat/patch/omitted-marker lines `capBlock` already produced. Blank lines inside the block collapse away; the caller rejoins blocks with a blank line between them. */
function _collapseCommitBody(block: string): string {
  const lines = block.split('\n')
  const header = _summariseCommitHeader(lines)
  const isHeaderLine = (ln: string) =>
    _GIT_LOG_COMMIT_RE.test(ln) || _GIT_LOG_MERGE_RE.test(ln) || _GIT_LOG_AUTHOR_RE.test(ln) || _GIT_LOG_DATE_RE.test(ln)
  // A four-space line is message text only between the header and the first file header; after that it is patch context (a source line indented by three, plus git's one-column marker).
  let inPatch = false
  const rest = lines.filter((ln) => {
    if (_GIT_DIFF_FILE_RE.test(ln)) inPatch = true
    if (!ln.trim()) return false
    if (inPatch) return true
    return !_GIT_LOG_MESSAGE_LINE_RE.test(ln) && !isHeaderLine(ln)
  })
  return [...header, ...rest].join('\n')
}

/** truncation differs (patch-line cap vs. stat-file cap). */
function _compressGitLogCapped(
  stdout: string,
  stderr: string,
  capBlock: (block: string, lineShare?: number) => string,
  maxLines?: number,
): string {
  const blocks = splitBlocks(stdout, _GIT_LOG_COMMIT_RE)
  if (!blocks.length) return stdout
  const prelude = !_GIT_LOG_COMMIT_RE.test(blocks[0]!) ? blocks[0]! : ''
  const commits = blocks.filter((b) => _GIT_LOG_COMMIT_RE.test(b))

  const lineShare = maxLines === undefined ? undefined : Math.floor(maxLines / commits.length)
  let outBlocks = commits.map((b) => capBlock(b, lineShare))

  // The per-commit stat/patch cap above bounds only the stat/patch portion of each block; a multi-paragraph commit message body is untouched and can alone push a stat-shaped log past the line cap the caller is about to ship into, at which point the generic tail truncation picks survivors by prose keyword match rather than by git structure. Collapse each commit's message body to its header summary before that happens, but only when the cap would otherwise be blown -- a log that already fits ships byte-identical to today.
  if (maxLines !== undefined) {
    const lineCount = ((prelude ? prelude + '\n' : '') + outBlocks.join('\n')).split('\n').length
    if (lineCount > maxLines) outBlocks = outBlocks.map(_collapseCommitBody)
  }

  let text = (prelude ? prelude + '\n' : '') + outBlocks.join('\n')
  if (stderr.trim()) text += '\n---\n' + stderr.replace(/\s+$/, '')
  return text
}

function _compressGitLogPatch(stdout: string, stderr: string, maxLines?: number): string {
  const MAX_PATCH_LINES = 30
  return _compressGitLogCapped(stdout, stderr, (block, share) => _capPatchLinesInBlock(block, MAX_PATCH_LINES, share), maxLines)
}

/** Compress --stat log: limit file list per commit block. */
// Caps the stat-line portion of a single commit block (all other lines kept in full, stat lines past `maxFiles` truncated). Factored out of _compressGitLogStat so the oneline+stat combo in _compressGitLogEnhanced can apply the identical per-commit truncation to blocks split on the oneline commit-header boundary instead of the verbose "commit <hash>" boundary.
function _capStatLinesInBlock(block: string, maxFiles: number): string {
  const lines = block.split('\n')
  const statLines = lines.filter((ln) => ln.includes(' | ') && (ln.includes('+') || ln.includes('-')))
  if (statLines.length <= maxFiles) return block
  const elided = statLines.length - maxFiles
  const newLines: string[] = []
  let statIdx = 0
  let replaced = false
  for (const ln of lines) {
    if (ln.includes(' | ') && (ln.includes('+') || ln.includes('-'))) {
      if (statIdx < maxFiles) {
        newLines.push(ln)
      } else if (!replaced) {
        newLines.push(`[token-goat: +${countNoun(elided, 'more stat line')} omitted]`)
        replaced = true
      }
      statIdx++
    } else {
      newLines.push(ln)
    }
  }
  return newLines.join('\n')
}

function _compressGitLogStat(stdout: string, stderr: string, maxLines?: number): string {
  const MAX_STAT_FILES = 20
  return _compressGitLogCapped(stdout, stderr, (block) => _capStatLinesInBlock(block, MAX_STAT_FILES), maxLines)
}

/** Format-aware log compression: dispatch to the right strategy. */
function _compressGitLogEnhanced(
  stdout: string,
  stderr: string,
  argv: string[],
  inputTruncated = false,
  maxLines?: number,
): string {
  const flags = new Set(argv)

  // Detect --oneline / short format
  let isOneline =
    flags.has('--oneline') ||
    flags.has('--format=oneline') ||
    flags.has('--pretty=oneline') ||
    argv.some((a) => a.startsWith('--format=%h') || a.startsWith('--pretty=%h'))

  if (!isOneline) {
    const nonEmpty = stdout.split('\n').filter((ln) => ln.trim())
    if (nonEmpty.length > 0 && nonEmpty.slice(0, 5).every((ln) => _GIT_LOG_ONELINE_RE.test(ln))) {
      isOneline = true
    }
  }

  // A patch is whatever the output holds, since a line range (`-L`), a combined diff (`-c`, `--cc`), `--diff-merges` and `--format` aliases all print one without `-p`; a message line that quotes a diff header is indented four spaces, so it does not start a line.
  const isPatch = flags.has('-p') || flags.has('--patch') || flags.has('-u') || _GIT_DIFF_FILE_ANYWHERE_RE.test(stdout)
  const isStat =
    flags.has('--stat') ||
    argv.some((a) => a.startsWith('--stat=')) ||
    flags.has('--shortstat') ||
    flags.has('--name-status') ||
    flags.has('--name-only') ||
    flags.has('--numstat')

  if (isOneline) {
    const ONELINE_CAP = 50
    let blocks: string[]
    if (isPatch || isStat) {
      // `--oneline` combined with `--stat`/`-p` interleaves each commit's one-line header with its own stat/patch body. This branch used to run before isStat/isPatch were ever consulted and capped by raw non-empty LINE count -- so a multi-line stat/patch body inflated the apparent commit count, tearing a kept commit's body off mid-way and making the "+N more commits" figure count stat/patch lines instead of commits. Cap by commit BLOCK (header + full body) instead, and apply the same per-commit stat/patch truncation the non-oneline isStat/isPatch paths already use below.
      const MAX_STAT_FILES = 20
      const MAX_PATCH_LINES = 30
      const shown = splitBlocks(stdout, _GIT_LOG_ONELINE_RE).filter((b) => b.trim())
      const lineShare = maxLines === undefined ? undefined : Math.floor(maxLines / Math.max(1, Math.min(shown.length, ONELINE_CAP)))
      blocks = shown.map((b) => (isPatch ? _capPatchLinesInBlock(b, MAX_PATCH_LINES, lineShare) : _capStatLinesInBlock(b, MAX_STAT_FILES)))
    } else {
      // One-line mode only when every line is a commit line or a graph connector; a custom `--format` or a `--left-right` marker matches neither, and filtering would print no commits at all.
      const allOneline = stdout
        .split('\n')
        .every((ln) => !ln.trim() || _GIT_LOG_ONELINE_GRAPH_RE.test(ln) || _GIT_LOG_GRAPH_ONLY_RE.test(ln) || _GIT_LOG_CLAMP_MARKER_RE.test(ln))
      if (!allOneline) return stderr.trim() ? stdout.replace(/\s+$/, '') + '\n---\n' + stderr.replace(/\s+$/, '') : stdout
      // `--graph` prefixes each commit's oneline entry with ASCII-art connector characters (e.g. `| * `, `*   `) and also emits connector-only lines (`|\  `, `|/  `) with no commit hash at all. Counting every non-empty line as a commit overcounts the elided-commit tally by however many connector-only lines exist, so only count/cap lines that actually carry a commit hash (with or without a graph prefix).
      blocks = stdout.split('\n').filter((ln) => ln.trim() && _GIT_LOG_ONELINE_GRAPH_RE.test(ln))
    }

    let keptLines: string[]
    if (blocks.length > ONELINE_CAP) {
      const elided = blocks.length - ONELINE_CAP
      // `elided` is counted over whatever survived the pre-filter clamp, so on a clamped log it is the number of commits THIS filter dropped and not the number the reader is missing: the clamp already discarded some upstream. Ship it as a floor in that case rather than as a total nothing here can prove.
      const elidedNote = inputTruncated
        ? `[token-goat: at least ${countNoun(elided, 'more commit')} (counted over a truncated input)]`
        : `[token-goat: +${countNoun(elided, 'more commit')}]`
      keptLines = [...blocks.slice(0, ONELINE_CAP), elidedNote]
    } else {
      keptLines = blocks
    }
    let out = keptLines.join('\n')
    if (stderr.trim()) out += '\n---\n' + stderr.replace(/\s+$/, '')
    return out
  }

  if (isPatch) return _compressGitLogPatch(stdout, stderr, maxLines)
  if (isStat) return _compressGitLogStat(stdout, stderr, maxLines)

  return _compressGitLogFull(stdout, stderr)
}

export class GitLogFilter extends GitBaseFilter {
  readonly name = 'git-log'
  override readonly subcommands = new Set(['log'])

  override compress(stdout: string, stderr: string, _exitCode: number, argv: string[], ctx: CompressContext = {}): string {
    return this.combineOutput(_compressGitLogEnhanced(stdout, '', argv, ctx.inputTruncated === true, ctx.maxLines), stderr)
  }
}

// --------------------------------------------------------------------------- GitDiffFilter — "git diff", "git show" ---------------------------------------------------------------------------

// Matches both the plain two-filename binary message ("Binary files a/x and b/x differ") and the combined-diff (`git diff --cc` / `git show --cc`) form, which omits filenames entirely ("Binary files differ") -- the filename segment is optional so both shapes match.
const _GIT_DIFF_BINARY_RE = /^Binary files?(?: .+)? differ$/
// A binary file's row carries `Bin 3 -> 5 bytes` (or a bare `Bin` when the size did not change) where a text row carries a change count, so requiring a digit after the bar classified every binary row as "not a stat line". Those rows then went to otherLines, which is excluded from the rollup threshold AND spliced ahead of the rollup: 60 changed binary files read as one stat line and shipped uncompressed, and a mixed diff hoisted its binary rows above the directory summary they belonged in. Matched here so they count toward the threshold and roll up with everything else -- _diffStatLineCounts finds no +/- in `Bin ...`, which is correct, since a binary change has no line counts to attribute.
const _GIT_DIFF_STAT_FILE_RE = /^\s+\S.*\|\s+(?:\d+|Bin\b)/
const _GIT_DIFF_STAT_SUMMARY_RE = /^\s*\d+ files? changed/
const _DIFF_STAT_DIR_ROLLUP_THRESHOLD = 20
// Matches the numeric total-changes column that follows " | " in a stat line, e.g. "1000" in " src/big.ts | 1000 +++++++++++++++++++++++++++++++++++++++++++-----". The bar-graph glyphs after this number are WIDTH-SCALED by git once a file's true change count exceeds --stat-width, so counting '+'/'-' characters silently undercounts large diffs by an order of magnitude or more. The ratio between '+' and '-' glyphs is preserved under scaling, so the true insert/delete split is reconstructed by applying that ratio to the real total from this column.
const _GIT_DIFF_STAT_TOTAL_RE = /^(\d+)\s*([+-]*)/

/** Parses a stat line's "<total> <bar>" column (the text after " | ") into a real +/- split. The bar's glyph ratio is preserved by git's width scaling even though the absolute glyph count is not, so this recovers accurate adds/dels from the true total rather than from counting scaled-down bar characters directly. */
function _diffStatLineCounts(statPart: string): { adds: number; dels: number } {
  const m = _GIT_DIFF_STAT_TOTAL_RE.exec(statPart.trim())
  if (!m) return { adds: 0, dels: 0 }
  const total = parseInt(m[1]!, 10)
  const bar = m[2]!
  const plusGlyphs = (bar.match(/\+/g) ?? []).length
  const minusGlyphs = (bar.match(/-/g) ?? []).length
  const barTotal = plusGlyphs + minusGlyphs
  if (barTotal === 0) return { adds: total, dels: 0 }
  const adds = Math.round((total * plusGlyphs) / barTotal)
  return { adds, dels: total - adds }
}

/** Roll up per-file stat lines into per-directory summaries. */
// Resolves git's diff --stat rename notation for a single path column (the text before " | ") to the path's NEW (post-rename) location, so the directory rollup below groups it under where the file actually ended up.
//
// Git emits renames in two forms: - Full two-path form when old and new share no useful common prefix/suffix: "old/full/path.ts => new/full/path.ts" - Brace-compressed form otherwise, with only the varying segment wrapped in "{old => new}" and any common prefix/suffix left outside the braces: "src/{old => new}/file.ts", "{old-dir => new-dir}/file.ts", "dir/{a.ts => b.ts}" The previous implementation only stripped a leading "{" / trailing "}" from the *entire* pathPart, which only happens to work when the braces span the whole string (no prefix or suffix outside them). The much more common case -- a prefix or suffix outside the braces -- left a stray "}" or "{" stuck to the resolved segment, corrupting the rollup's directory key (e.g. "src/{old => new}/file.ts" resolved to "new}/file.ts", not "src/new/file.ts").
function _resolveRenameNewPath(pathPart: string): string {
  const braceStart = pathPart.indexOf('{')
  const braceEnd = braceStart === -1 ? -1 : pathPart.indexOf('}', braceStart + 1)
  if (braceStart !== -1 && braceEnd !== -1) {
    const prefix = pathPart.slice(0, braceStart)
    const suffix = pathPart.slice(braceEnd + 1)
    const braced = pathPart.slice(braceStart + 1, braceEnd)
    const newSegment = braced.includes(' => ') ? (braced.split(' => ').pop() ?? '').trim() : braced.trim()
    return `${prefix}${newSegment}${suffix}`
  }
  if (pathPart.includes(' => ')) {
    return (pathPart.split(' => ').pop() ?? '').trim()
  }
  return pathPart
}

function _diffStatDirRollup(statLines: string[]): string[] {
  const dirAdds = new Map<string, number>()
  const dirDels = new Map<string, number>()
  const dirCount = new Map<string, number>()

  for (const ln of statLines) {
    const stripped = ln.trimStart()
    if (!stripped.includes(' | ')) continue
    const pathPart = _resolveRenameNewPath(stripped.split(' | ')[0]!.trim())
    const topDir = pathPart.includes('/') ? pathPart.split('/')[0]! + '/' : '(root)'
    const statPart = stripped.includes(' | ') ? stripped.split(' | ').slice(1).join(' | ') : ''
    const { adds, dels } = _diffStatLineCounts(statPart)
    dirAdds.set(topDir, (dirAdds.get(topDir) ?? 0) + adds)
    dirDels.set(topDir, (dirDels.get(topDir) ?? 0) + dels)
    dirCount.set(topDir, (dirCount.get(topDir) ?? 0) + 1)
  }

  const rollup: string[] = []
  for (const dir of [...dirAdds.keys()].sort()) {
    const n = dirCount.get(dir) ?? 0
    const a = dirAdds.get(dir) ?? 0
    const d = dirDels.get(dir) ?? 0
    rollup.push(`  ${dir} (${n} file${n !== 1 ? 's' : ''}, +${a}/-${d})`)
  }
  return rollup
}

/** Compress --stat diff output: roll up into directory groups when too many files. */
function _compressGitDiffStat(stdout: string, stderr: string, argv: string[]): string {
  // Each revision keeps its own header and its own file table: pooled, the headers all come first and one table follows.
  const revisions = splitBlocks(stdout, _GIT_LOG_COMMIT_RE)
  let out = revisions.length > 1 ? revisions.map((rev) => _compressGitDiffStatOne(rev, argv)).join('\n') : _compressGitDiffStatOne(stdout, argv)
  if (stderr.trim()) out = out.replace(/\s+$/, '') + '\n---\n' + stderr.replace(/\s+$/, '')
  return out
}

function _compressGitDiffStatOne(stdout: string, argv: string[]): string {
  const lines = stdout.split('\n')
  const statLines = lines.filter((ln) => _GIT_DIFF_STAT_FILE_RE.test(ln))
  const summaryLines = lines.filter((ln) => _GIT_DIFF_STAT_SUMMARY_RE.test(ln))
  const otherLines = lines.filter(
    (ln) => !_GIT_DIFF_STAT_FILE_RE.test(ln) && !_GIT_DIFF_STAT_SUMMARY_RE.test(ln),
  )

  let out: string
  if (statLines.length <= _DIFF_STAT_DIR_ROLLUP_THRESHOLD) {
    out = stdout
  } else {
    const hasPathspec = argv.includes('--')
    if (hasPathspec) {
      const HEAD_FILES = 10
      const elided = statLines.length - HEAD_FILES
      let adds = 0
      let dels = 0
      for (const ln of statLines.slice(HEAD_FILES)) {
        const statPart = ln.includes(' | ') ? ln.split(' | ').slice(1).join(' | ') : ''
        const counts = _diffStatLineCounts(statPart)
        adds += counts.adds
        dels += counts.dels
      }
      const keptStat = [
        ...statLines.slice(0, HEAD_FILES),
        ` [token-goat: +${countNoun(elided, 'more file')} changed, +${adds} -${dels} lines]`,
      ]
      out = [...otherLines, ...keptStat, ...summaryLines].join('\n')
    } else {
      out = [...otherLines, ..._diffStatDirRollup(statLines), ...summaryLines].join('\n')
    }
  }

  return out
}

/** Detect whether a hunk is dominated by repetitive JSON dict lines. True when ≥75% of added lines are valid JSON dicts with ≤5 distinct key-sets and there are at least 8 valid lines. */
function _isRepetitiveJsonHunk(hunkLines: string[]): boolean {
  const added = hunkLines.filter(isDiffAdd).map((ln) => ln.slice(1))
  if (added.length < 8) return false
  let valid = 0
  const keySets = new Set<string>()
  for (const line of added) {
    const stripped = line.trim()
    if (!stripped) continue
    try {
      const obj: unknown = JSON.parse(stripped)
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
        valid++
        keySets.add(JSON.stringify(Object.keys(obj as Record<string, unknown>).sort()))
      }
    } catch {
      // not JSON
    }
  }
  if (valid < 8) return false
  return valid / added.length >= 0.75 && keySets.size <= 5
}

// A combined diff opens a hunk with one `@` more than it has parents (`@@@` is two, `@@@@` is three) and gives every row one marker column per parent; a plain hunk has one column.
function _hunkParentCount(header: string): number {
  const m = /^(@{2,}) /.exec(header)
  return m ? m[1]!.length - 1 : 1
}

/** Trim trailing context lines from a hunk, keeping at most maxTrail after the last changed line. Returns [trimmedLines, nTrimmed]. */
function _trimHunkTrailingContext(hunkLines: string[], maxTrail = 2): [string[], number] {
  const parents = _hunkParentCount(hunkLines[0] ?? '')
  let lastChanged = -1
  for (let i = 0; i < hunkLines.length; i++) {
    const ln = hunkLines[i]!
    if (ln.startsWith('+') || ln.startsWith('-') || (i > 0 && parents > 1 && ln.slice(0, parents).trim() !== '')) lastChanged = i
  }
  if (lastChanged === -1) return [hunkLines, 0]
  const trailingContext = hunkLines.slice(lastChanged + 1).filter((ln) => ln.startsWith(' '))
  const nTrim = Math.max(0, trailingContext.length - maxTrail)
  if (nTrim === 0) return [hunkLines, 0]
  // A note as long as the lines it replaces saves nothing and loses the lines, so they stay.
  const droppedChars = hunkLines.slice(lastChanged + 1 + maxTrail).reduce((sum, ln) => sum + ln.length + 1, 0)
  if (droppedChars <= _trimNote(nTrim).length + 1) return [hunkLines, 0]
  return [hunkLines.slice(0, lastChanged + 1 + maxTrail), nTrim]
}

function _trimNote(nTrimmed: number): string {
  return `[token-goat: ${countNoun(nTrimmed, 'trailing context line')} trimmed]`
}

// Normalise one source line for the whitespace-only comparison: leading indentation is kept exactly, trailing whitespace and CR are dropped, text inside quotes is kept exactly, and outside quotes whitespace touching a non-word character vanishes while any other run collapses to one space (so `int x` never equals `intx`).
function _normalizeLineForWhitespaceCompare(line: string): string {
  const trimmed = line.replace(/\s+$/, '')
  const indent = /^\s*/.exec(trimmed)![0]
  const body = trimmed.slice(indent.length)
  let out = ''
  let pending = false
  let quote = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < body.length) out += body[++i]!
      else if (ch === quote) quote = ''
      continue
    }
    if (/\s/.test(ch)) {
      pending = true
      continue
    }
    if (pending && /\w/.test(ch) && /\w$/.test(out)) out += ' '
    pending = false
    out += ch
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
  }
  return indent + out
}

// A hunk is whitespace/EOL-only when -/+ counts match and each pair is identical under _normalizeLineForWhitespaceCompare; any other difference (indentation, whitespace inside a string literal, content) makes the whole hunk ineligible. Returns the pair count when eligible, else null.
function _hunkWhitespaceEolOnlyPairCount(hunkLines: string[]): number | null {
  // Inside a hunk a `--` or `++` line is content (an SQL comment, `++n;`), so only the first character decides; the file header lines before the first hunk and a merge hunk (one marker column per parent) are not read here.
  if (_hunkParentCount(hunkLines[0] ?? '') !== 1 || !(hunkLines[0] ?? '').startsWith('@@ ')) return null
  const removed = hunkLines.slice(1).filter((ln) => ln.startsWith('-')).map((ln) => ln.slice(1))
  const added = hunkLines.slice(1).filter((ln) => ln.startsWith('+')).map((ln) => ln.slice(1))
  if (removed.length === 0 || added.length === 0) return null
  if (removed.length !== added.length) return null
  for (let i = 0; i < removed.length; i++) {
    if (_normalizeLineForWhitespaceCompare(removed[i]!) !== _normalizeLineForWhitespaceCompare(added[i]!)) return null
  }
  // A line that only moves past its context pairs up with itself above but changes the order, so the two sides must also agree line by line with the context kept.
  const before: string[] = []
  const after: string[] = []
  for (const ln of hunkLines.slice(1)) {
    const text = _normalizeLineForWhitespaceCompare(ln.slice(1))
    if (ln.startsWith('-')) before.push(text)
    else if (ln.startsWith('+')) after.push(text)
    else if (ln.startsWith(' ')) {
      before.push(text)
      after.push(text)
    }
  }
  if (before.join('\n') !== after.join('\n')) return null
  return removed.length
}

/** Compress diff body: binary detection, large-hunk truncation, JSONL summarisation. */
// Density (changed-line fraction) of one hunk, keyed the same way as shell_file.ts's DiffFilter._scoreAndCapHunks -- `content` skips the hunk's own `@@ ... @@` header line.
function _hunkDensity(hunkText: string): number {
  const content = hunkText.split('\n').slice(1)
  if (content.length === 0) return 0
  const changed = content.filter((l) => l.startsWith('+') || l.startsWith('-')).length
  return changed / content.length
}

// Caps the number of real hunks (everything after `hunks[0]`, the pre-`@@` file-header preamble) to `maxHunksPerFile`, keeping the highest-density hunks (most likely to be real signal, not whitespace/formatting noise) and dropping the rest with a summary note -- the same density-based selection [bash_diff].max_hunks_per_file drives for the raw `diff` command via shell_file.ts's DiffFilter/_scoreAndCapHunks. Without this, `git diff`/`git show` (routed here via GitDiffFilter, the actually-reached filter for those subcommands) silently ignored the config knob entirely: only the never-dispatched GitFilter fallback and the raw-`diff` filter honored it.
function _capHunksByDensity(hunks: string[], maxHunksPerFile: number): { hunks: string[]; note: string | null } {
  const real = hunks.slice(1)
  if (maxHunksPerFile <= 0 || real.length <= maxHunksPerFile) return { hunks, note: null }

  // A hunk that changes only whitespace is dropped before any hunk that changes text, whatever its density.
  const scored = real.map((h, i) => ({ i, h, d: _hunkDensity(h), ws: _hunkIsWhitespaceOnly(h) }))
  const keepSet = new Set(
    scored
      .slice()
      .sort((a, b) => Number(a.ws) - Number(b.ws) || b.d - a.d)
      .slice(0, maxHunksPerFile)
      .map((x) => x.i),
  )
  const dropped = scored.filter((x) => !keepSet.has(x.i))
  const avg = dropped.length ? dropped.reduce((a, x) => a + x.d, 0) / dropped.length : 0
  const kept = scored.filter((x) => keepSet.has(x.i)).map((x) => x.h)
  const label = dropped.every((x) => x.ws) ? 'likely whitespace/formatting' : 'not all whitespace-only, see git diff for them'
  return {
    hunks: [hunks[0] ?? '', ...kept],
    note: `[token-goat: ${countNoun(dropped.length, 'more hunk')}, avg density ${avg.toFixed(2)} — ${label}]`,
  }
}

// True when the old side (context plus removed lines) and the new side (context plus added lines) of one hunk are equal in order once whitespace is removed, so a re-indent or re-wrap counts and a moved line does not.
function _hunkIsWhitespaceOnly(hunkText: string): boolean {
  let before = ''
  let after = ''
  for (const ln of hunkText.split('\n').slice(1)) {
    const text = ln.slice(1).replace(/\s+/g, '')
    if (ln.startsWith('-')) before += text
    else if (ln.startsWith('+')) after += text
    else if (ln.startsWith(' ')) {
      before += text
      after += text
    }
  }
  return before === after
}

// Collapses per-file diff blocks in order to fit maxLines when the per-hunk compression above still leaves the whole body over the cap. The budgeting rule and its rationale live with the shared implementation; git's dialect is `diff --git`/`diff --cc` file blocks, matched against the whole block, and `@@` hunk headers.
function _collapseDiffBlocksToCap(outBlocks: string[], maxLines: number): string[] {
  return collapseDiffBlocksToCap(outBlocks, maxLines, {
    isFileBlock: (block) => _GIT_DIFF_FILE_RE.test(block),
    isHunkHeader: (line) => _GIT_DIFF_HUNK_RE.test(line),
  })
}

function _compressGitDiffBody(stdout: string, stderr: string, maxHunksPerFile = 10, maxLines?: number): string {
  const MAX_HUNK_CHANGED = 25
  const HUNK_HEAD_KEEP = 15
  const HUNK_TAIL_KEEP = 5

  // One revision at a time: a later revision's header would otherwise sit at the tail of the previous file's last hunk, where the trimming below reads it as hunk content.
  const fileBlocks = splitBlocks(stdout, _GIT_LOG_COMMIT_RE).flatMap((rev) => splitBlocks(rev, _GIT_DIFF_FILE_RE))
  if (!fileBlocks.length) return stdout

  const outBlocks: string[] = []
  for (const block of fileBlocks) {
    if (!_GIT_DIFF_FILE_RE.test(block)) {
      outBlocks.push(block)
      continue
    }

    const blockLines = block.split('\n')

    // Binary file: collapse to header + summary line.
    const binaryLine = blockLines.find((ln) => _GIT_DIFF_BINARY_RE.test(ln))
    if (binaryLine) {
      outBlocks.push((blockLines[0] ?? '') + '\n' + binaryLine)
      continue
    }

    // Large-hunk compression: split into hunks and compress each.
    let hunks = splitBlocks(block, _GIT_DIFF_HUNK_RE)
    if (hunks.length <= 1) {
      outBlocks.push(block)
      continue
    }

    const lock = lockfileDiffSummary(blockLines[0] ?? '', hunks)
    if (lock !== null) hunks = lock.rest

    const { hunks: cappedHunks, note: hunkCapNote } = _capHunksByDensity(hunks, maxHunksPerFile)
    hunks = cappedHunks

    const compressedHunks: string[] = []
    for (const hunk of hunks) {
      const hunkLines = hunk.split('\n')
      const wsPairCount = _hunkWhitespaceEolOnlyPairCount(hunkLines)
      if (wsPairCount !== null) {
        compressedHunks.push(
          (hunkLines[0] ?? '') +
            `\n[token-goat: ${wsPairCount} line${wsPairCount !== 1 ? 's' : ''} whitespace/EOL-only change, collapsed]`,
        )
        continue
      }
      const changed = hunkLines.filter((ln) => ln.startsWith('+') || ln.startsWith('-'))
      if (changed.length > MAX_HUNK_CHANGED) {
        if (_isRepetitiveJsonHunk(hunkLines)) {
          const nAdded = hunkLines.filter(isDiffAdd).length
          const nRemoved = hunkLines.filter(isDiffRemove).length
          const sample = hunkLines.filter(isDiffAdd).slice(0, 2)
          const parts = [`+${nAdded} JSON records added`]
          if (nRemoved) parts.push(`-${nRemoved} removed`)
          compressedHunks.push(
            (hunkLines[0] ?? '') +
              `\n[token-goat: repetitive JSON/JSONL block (${parts.join(', ')}); 2-line sample:]\n` +
              sample.join('\n') +
              '\n[use `token-goat bash-output <id>` for full content]',
          )
        } else {
          const head = hunkLines.slice(0, HUNK_HEAD_KEEP)
          const tail = hunkLines.slice(-HUNK_TAIL_KEEP)
          const omitted = hunkLines.length - HUNK_HEAD_KEEP - HUNK_TAIL_KEEP
          compressedHunks.push(
            head.join('\n') +
              `\n... ${omitted} lines omitted by token-goat ...\n` +
              tail.join('\n'),
          )
        }
      } else {
        const [trimmedLines, nTrimmed] = _trimHunkTrailingContext(hunkLines)
        if (nTrimmed > 0) {
          compressedHunks.push(
            trimmedLines.join('\n') +
              '\n' + _trimNote(nTrimmed),
          )
        } else {
          compressedHunks.push(hunk)
        }
      }
    }
    if (lock !== null) compressedHunks.splice(1, 0, ...lock.lines)
    if (hunkCapNote) compressedHunks.push(hunkCapNote)
    outBlocks.push(compressedHunks.join('\n'))
  }

  let finalBlocks = outBlocks
  if (maxLines !== undefined && outBlocks.join('\n').split('\n').length > maxLines) {
    finalBlocks = _collapseDiffBlocksToCap(outBlocks, maxLines)
  }

  let text = finalBlocks.join('\n')
  if (stderr.trim()) text += '\n---\n' + stderr.replace(/\s+$/, '')
  return text
}

/** Format-aware diff compression. */
function _compressGitDiffEnhanced(stdout: string, stderr: string, argv: string[], maxLines?: number): string {
  const flags = new Set(argv)
  const isStat = flags.has('--stat') || flags.has('--shortstat') || flags.has('--name-only')
  if (isStat) return _compressGitDiffStat(stdout, stderr, argv)
  // [bash_diff] max_hunks_per_file (default 10); falls back to _compressGitDiffBody's own built-in default (10) on config load failure.
  let maxHunksPerFile: number | undefined
  try {
    maxHunksPerFile = loadConfig().bash_diff.max_hunks_per_file
  } catch {
    maxHunksPerFile = undefined
  }
  return maxHunksPerFile === undefined
    ? _compressGitDiffBody(stdout, stderr, undefined, maxLines)
    : _compressGitDiffBody(stdout, stderr, maxHunksPerFile, maxLines)
}

export class GitDiffFilter extends GitBaseFilter {
  readonly name = 'git-diff'
  override readonly subcommands = new Set(['diff', 'show'])

  override compress(stdout: string, stderr: string, _exitCode: number, argv: string[], ctx: CompressContext = {}): string {
    return _compressGitDiffEnhanced(stdout, stderr, argv, ctx.maxLines)
  }
}

// --------------------------------------------------------------------------- GitStatusVerboseFilter — "git status" ---------------------------------------------------------------------------

const _SHORT_STATUS_RE = /^[MADRCU?! ][MADRCU?! ] /
const _GIT_STATUS_SECTION_RE =
  /^(Changes to be committed|Changes not staged for commit|Untracked files|Ignored files|Unmerged paths):/
const _GIT_STATUS_SECTION_KEYS: Record<string, string> = {
  'Changes to be committed': 'staged',
  'Changes not staged for commit': 'unstaged',
  'Untracked files': 'untracked',
  'Ignored files': 'ignored',
  'Unmerged paths': 'unmerged',
}
const _GIT_STATUS_ADVICE_RE =
  /^\s*\(use "git |^no changes added to commit|^nothing added to commit but untracked files present/

function _gitStatusIsShort(argv: string[] | null, lines: string[]): boolean {
  for (const tok of argv ?? []) {
    if (['-s', '--short', '--porcelain', '-z'].includes(tok)) return true
    if (tok.startsWith('--porcelain=')) return true
    if (tok.startsWith('-') && !tok.startsWith('--') && tok.includes('s')) return true
  }
  const nonEmpty = lines.filter((ln) => ln.trim())
  return nonEmpty.length > 0 && nonEmpty.slice(0, 5).every((ln) => _SHORT_STATUS_RE.test(ln))
}

function _gitStatusFileLabel(line: string, section: string): string {
  const body = line.trim()
  if (section === 'untracked' || section === 'ignored') return section
  if (body.includes(':')) return body.split(':')[0]!.trim()
  return section
}

function _compressGitStatusVerbose(
  stdout: string,
  stderr: string,
  argv: string[] | null = null,
): string {
  const lines = stdout.split('\n')
  if (!lines.length) return stdout

  if (_gitStatusIsShort(argv, lines)) {
    let out = stdout
    if (stderr.trim()) out = out.replace(/\s+$/, '') + '\n---\n' + stderr.replace(/\s+$/, '')
    return out
  }

  const kept: string[] = []
  let section: string | null = null
  let counts: Record<string, number> = {}
  let fileLines: string[] = []

  // A section's file lines are the whole point of running `git status` -- collapsing them to a bare count on a small working tree throws away the answer the command exists to give. Only fold to counts once the list itself is long enough to be the noise, reusing `_DIFF_STAT_DIR_ROLLUP_THRESHOLD` rather than inventing a second number. The threshold is applied per section, not across the whole status, which is a deliberate difference from `_compressGitDiffStat`'s global count: a section is the unit a reader scans, so a tree with a handful of staged files and a hundred untracked ones should name the staged ones and collapse the untracked list, which a global count would refuse to do.
  function flush(): void {
    if (section !== null && section !== 'unmerged' && fileLines.length) {
      if (fileLines.length > _DIFF_STAT_DIR_ROLLUP_THRESHOLD) {
        const parts = Object.entries(counts).map(([label, n]) => `${n} ${label}`)
        kept.push('\t' + parts.join(', '))
      } else {
        kept.push(...fileLines)
      }
    }
    counts = {}
    fileLines = []
  }

  for (const line of lines) {
    const headerMatch = _GIT_STATUS_SECTION_RE.exec(line)
    if (headerMatch) {
      flush()
      section = _GIT_STATUS_SECTION_KEYS[headerMatch[1]!] ?? null
      kept.push(line)
      continue
    }
    if (_GIT_STATUS_ADVICE_RE.test(line)) continue
    if (section !== null && line.startsWith('\t') && line.trim()) {
      if (section === 'unmerged') {
        kept.push(line)
      } else {
        const label = _gitStatusFileLabel(line, section)
        counts[label] = (counts[label] ?? 0) + 1
        fileLines.push(line)
      }
      continue
    }
    flush()
    section = null
    kept.push(line)
  }
  flush()

  let out = squeezeBlankLines(kept.join('\n'))
  if (stderr.trim()) out = out.replace(/\s+$/, '') + '\n---\n' + stderr.replace(/\s+$/, '')
  return out
}

export class GitStatusVerboseFilter extends GitBaseFilter {
  readonly name = 'git-status'
  override readonly subcommands = new Set(['status'])

  override compress(stdout: string, stderr: string, _exitCode: number, argv: string[]): string {
    return _compressGitStatusVerbose(stdout, stderr, argv)
  }
}

// --------------------------------------------------------------------------- GitBlameFilter — "git blame" ---------------------------------------------------------------------------

const _GIT_BLAME_AUTHOR_RE = /^\^?([0-9a-f]{7,64})\s+(?:\S+\s+)?\(([^)]+?)\s+\d{4}-\d\d-\d\d/
const _GIT_BLAME_PORCELAIN_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})? \d+ \d+/
const _GIT_BLAME_PORCELAIN_HEADER_RE = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (\d+) (\d+)(?: (\d+))?$/
const _GIT_BLAME_AUTHOR_LINE_RE = /^author (.+)/

/** Collapse same-commit consecutive runs in annotated blame output. */
function _compressGitBlameAnnotated(lines: string[], stderr: string): string {
  const out: string[] = []
  let currentHash: string | null = null
  let currentAuthor: string | null = null
  let runCount = 0
  let runStartLine = ''

  function flushRun(): void {
    if (runCount === 0) return
    out.push(runStartLine)
    if (runCount > 1) {
      const hashShort = currentHash ? currentHash.slice(0, 8) : '?'
      out.push(`[token-goat: ${countNoun(runCount - 1, 'more line')} by ${currentAuthor} (${hashShort})]`)
    }
  }

  for (const line of lines) {
    const m = _GIT_BLAME_AUTHOR_RE.exec(line)
    if (m) {
      const commitHash = (m[1] ?? '').slice(0, 8)
      const author = (m[2] ?? '').trim()
      if (commitHash === currentHash) {
        runCount++
      } else {
        flushRun()
        currentHash = commitHash
        currentAuthor = author
        runStartLine = line
        runCount = 1
      }
    } else {
      flushRun()
      currentHash = null
      currentAuthor = null
      runCount = 0
      runStartLine = ''
      out.push(line)
    }
  }
  flushRun()

  let outText = out.join('\n')
  if (stderr.trim()) outText += '\n---\n' + stderr.replace(/\s+$/, '')
  return outText
}

/** Collapse same-commit consecutive runs in porcelain blame output. */
function _compressGitBlamePorcelain(lines: string[], stderr: string): string {
  const out: string[] = []
  let currentHash: string | null = null
  let currentAuthor: string | null = null
  let runCount = 0
  let blockLines: string[] = []
  // `--porcelain` prints a commit's author/committer/summary metadata only on its FIRST appearance; every later run of that commit is a bare header plus content line. Remember the author per hash so a later run's collapse note can still name it instead of printing `null`.
  const authorByHash = new Map<string, string>()

  function flushBlock(): void {
    if (!blockLines.length) return
    out.push(...blockLines)
    if (runCount > 1) {
      const hashShort = currentHash ? currentHash.slice(0, 8) : '?'
      out.push(`[token-goat: ${countNoun(runCount - 1, 'more line')} by ${currentAuthor} (${hashShort})]`)
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const m = _GIT_BLAME_PORCELAIN_HEADER_RE.exec(line)
    if (m) {
      const commitHash = m[1]!
      if (commitHash === currentHash) {
        runCount++
        i++
        // Skip metadata + content line for continuation
        while (i < lines.length && !lines[i]!.startsWith('\t')) i++
        i++ // skip content line
        continue
      }
      // New commit: flush previous block
      flushBlock()
      currentHash = commitHash
      currentAuthor = authorByHash.get(commitHash) ?? null
      runCount = 1
      blockLines = [line]
      i++
      // Collect metadata lines until tab-prefixed content line
      while (i < lines.length && !lines[i]!.startsWith('\t')) {
        const meta = lines[i]!
        const am = _GIT_BLAME_AUTHOR_LINE_RE.exec(meta)
        if (am) {
          currentAuthor = (am[1] ?? '').trim()
          authorByHash.set(commitHash, currentAuthor)
        }
        blockLines.push(meta)
        i++
      }
      if (i < lines.length) {
        blockLines.push(lines[i]!)
        i++
      }
      continue
    }
    // Non-header line (shouldn't normally appear between commits, but pass through)
    flushBlock()
    blockLines = []
    currentHash = null
    currentAuthor = null
    runCount = 0
    out.push(line)
    i++
  }
  flushBlock()

  let outText = out.join('\n')
  if (stderr.trim()) outText += '\n---\n' + stderr.replace(/\s+$/, '')
  return outText
}

function _compressGitBlame(stdout: string, stderr: string): string {
  const lines = stdout.split('\n')
  if (!lines.length) return stdout
  const isPorcelain = lines.slice(0, 5).some((ln) => ln.trim() && _GIT_BLAME_PORCELAIN_RE.test(ln))
  if (isPorcelain) return _compressGitBlamePorcelain(lines, stderr)
  return _compressGitBlameAnnotated(lines, stderr)
}

export class GitBlameFilter extends GitBaseFilter {
  readonly name = 'git-blame'
  override readonly subcommands = new Set(['blame'])

  override compress(stdout: string, stderr: string, _exitCode: number, _argv: string[]): string {
    return _compressGitBlame(stdout, stderr)
  }
}

// --------------------------------------------------------------------------- GitCommitFilter — "git commit" ---------------------------------------------------------------------------

const _LEFTHOOK_BANNER_RE = /lefthook/i
const _LEFTHOOK_PASS_RE = /[✔✓](?:️)?\s+(\S+)/
const _LEFTHOOK_FAIL_RE = /[✖✗✘]\s+(\S+)/
const _GIT_COMMIT_SUMMARY_RE = /^\[(\S+)(?:\s+\(root-commit\)|\s+HEAD)?\s+([0-9a-f]+)\]\s+(.+)$/
const _GIT_COMMIT_STAT_RE = /^\s*(\d+\s+files?\s+changed.*)/
const _DOT_LINE_RE = /^[.\s]+(?:\[\s*\d+%\])?$/

function _compressGitCommit(stdout: string, stderr: string, exitCode: number): string {
  const merged = stderr.trim() ? stdout.replace(/\s+$/, '') + '\n' + stderr.replace(/\s+$/, '') : stdout
  // A refused commit keeps every line: the failed job's marker differs by lefthook version (a cross, a glove), so no marker list can tell which job failed.
  if (exitCode !== 0) return merged

  // Use splitlines behaviour (handles both CRLF and LF)
  const lines = merged.split(/\r?\n/)
  const hasLefthook = lines.some((ln) => _LEFTHOOK_BANNER_RE.test(ln))

  // Extract always-useful commit summary lines.
  let commitLine = ''
  let statLine = ''
  for (const ln of lines) {
    if (!commitLine) {
      const m = _GIT_COMMIT_SUMMARY_RE.exec(ln.trim())
      if (m) commitLine = ln.trim()
    }
    if (!statLine) {
      const m2 = _GIT_COMMIT_STAT_RE.exec(ln)
      if (m2) statLine = (m2[1] ?? '').trim()
    }
  }

  if (!hasLefthook) {
    // No lefthook — output is already short; passthrough.
    return merged
  }

  // Detect hook failures and passes.
  const failHooks: string[] = []
  const passHooks: string[] = []
  for (const ln of lines) {
    const fm = _LEFTHOOK_FAIL_RE.exec(ln)
    if (fm) {
      failHooks.push(fm[1]!)
      continue
    }
    const pm = _LEFTHOOK_PASS_RE.exec(ln)
    if (pm) {
      const name = pm[1]!
      if (!passHooks.includes(name)) passHooks.push(name)
    }
  }

  if (failHooks.length) {
    // Keep the output but strip pure-dot progress lines.
    const kept = lines.filter((ln) => !_DOT_LINE_RE.test(ln))
    return kept.join('\n')
  }

  // All hooks passed — build one-line summary.
  const hookParts = passHooks.map((h) => `✔ ${h}`).join(' ')
  const parts: string[] = []
  if (hookParts) parts.push(`pre-commit ${hookParts}`)
  if (commitLine) parts.push(commitLine)
  if (statLine) parts.push(statLine)
  return parts.length ? parts.join(' | ') : merged
}

export class GitCommitFilter extends GitBaseFilter {
  readonly name = 'git-commit'
  override readonly subcommands = new Set(['commit'])

  override compress(stdout: string, stderr: string, exitCode: number, _argv: string[]): string {
    return _compressGitCommit(stdout, stderr, exitCode)
  }
}

// --------------------------------------------------------------------------- GitPushFilter — "git push" ---------------------------------------------------------------------------

const _GIT_PUSH_REF_RE = /^\s*(?:To\s|->|\+|\*|!|\s+[0-9a-f]+\.\.[0-9a-f]+)/
// Text cues for a push that did not land: error:/fatal:, a remote error, or a rejected ref.
const _GIT_PUSH_FAILURE_RE = /^\s*(?:error:|fatal:|remote:\s*error|!\s)|\[(?:remote )?rejected\]/i
const _GIT_PUSH_REMOTE_INFO_RE = /^\s*remote:\s*\S/
const _GIT_PUSH_TRACK_RE = /^Branch\s+'[^']+'\s+set\s+up\s+to\s+track/
const _GIT_REMOTE_PROGRESS_RE =
  /^remote:\s+(?:Resolving deltas|Enumerating objects|Counting objects|Compressing objects|Writing objects):\s+\d+%/
const _GIT_LOCAL_PROGRESS_RE =
  /^(?:Enumerating objects|Counting objects|Compressing objects|Writing objects):\s+\d+%/
const _GIT_REMOTE_BLANK_RE = /^remote:\s*$/
const _PREPUSH_HOOK_TRIGGER_RE =
  /^\s*(?:>\s+|❯\s+|\$\s+)?(?:lefthook|husky|pre-commit|simple-git-hooks)\b|^\s*>\s+\S+@/i

const _BUNDLER_SIGNATURE_RE = new RegExp(
  [
    String.raw`^\s*vite\s+v[\d.]+`,
    String.raw`building for production`,
    String.raw`modules?\s+transformed`,
    String.raw`rendering chunks`,
    String.raw`computing gzip size`,
    String.raw`transforming\s*\(`,
    String.raw`^\s*webpack\s+\d[\d.]+\s+compiled`,
    String.raw`^\s*(?:Asset|asset)\s+\S+\s+\d`,
    String.raw`^\s*[\w./-]+\.(?:js|css|html|mjs|map|svg|png|woff2?)\s+[\d.]+\s*(?:k|m|g)?i?b\b`,
    String.raw`gzip:\s*[\d.]+\s*(?:k|m|g)?i?b`,
    String.raw`^\s*[⚡✨]?\s*esbuild`,
  ].join('|'),
  'i',
)

const _BUNDLER_NOISE_RE = new RegExp(
  [
    String.raw`building for production`,
    String.raw`^\s*[✓√]?\s*\d+\s+modules?\s+transformed`,
    String.raw`rendering chunks`,
    String.raw`computing gzip size`,
    String.raw`^\s*transforming\s*\(`,
    String.raw`^\s*[\w./-]+\.(?:js|css|html|mjs|map|svg|png|woff2?)\s+[\d.]+\s*(?:k|m|g)?i?b\b`,
    String.raw`^\s+\./node_modules/`,
    String.raw`^\s*modules by path`,
    String.raw`^\s+\+\s+\d+\s+modules?\s*$`,
    String.raw`^\s*runtime modules\s`,
  ].join('|'),
  'i',
)

const _BUNDLER_DONE_RE = new RegExp(
  [
    String.raw`^\s*[✓√]\s+built in\s`,
    String.raw`^\s*webpack\s+\d[\d.]+\s+compiled\s+successfully`,
    String.raw`^\s*[⚡✨]\s+Done in\s`,
  ].join('|'),
  'i',
)

// At least one progress character, so a blank or space-only line is not a dot line.
const _PYTEST_DOT_LINE_RE = /^ *[.sF][.sF ]*(?:\[\s*\d+%\])?$/
const _PYTEST_SUMMARY_RE =
  /(\d+\s+(?:failed|passed|errors?|errored|warning)[,\s].*?(?:in\s+[\d:]+[smh.]+)?)/i
// A count of failed or errored tests above zero; `xfailed`, `0 failed` and `1 xpassed` do not match.
const _PYTEST_FAILURE_COUNT_RE = /(?<![A-Za-z])([1-9]\d*)\s+(?:failed|errors?|errored)\b/i

/** Collapse repeated remote/local percentage-progress lines; keep only final per stage. */
function _compressGitPushRemoteProgress(lines: string[]): string[] {
  const result: string[] = []
  let currentStage = ''
  let stageLastLine = ''

  function flushStage(): void {
    if (stageLastLine) result.push(stageLastLine)
    currentStage = ''
    stageLastLine = ''
  }

  for (const ln of lines) {
    const stripped = ln.trimEnd()
    if (_GIT_REMOTE_PROGRESS_RE.test(stripped) || _GIT_LOCAL_PROGRESS_RE.test(stripped)) {
      const m = /^(?:remote:\s+)?(\w[\w ]+?):\s+\d+%/.exec(stripped)
      const stage = m ? m[1]!.trim() : '?'
      if (stage !== currentStage) {
        flushStage()
        currentStage = stage
      }
      stageLastLine = stripped
    } else if (_GIT_REMOTE_BLANK_RE.test(stripped)) {
      flushStage()
      // Drop blank "remote:" lines — visual padding.
    } else {
      flushStage()
      result.push(stripped)
    }
  }
  flushStage()
  return result
}

/** Collapse pre-push bundler noise (vite/webpack/esbuild) into a single summary line. */
function _compressGitPushBundler(lines: string[]): string[] {
  if (!lines.some((ln) => _BUNDLER_SIGNATURE_RE.test(ln))) return lines

  const result: string[] = []
  let suppressed = 0

  function flushSuppressed(): void {
    if (suppressed > 0) {
      result.push(`[pre-push hook: bundler output suppressed — ${suppressed} line${suppressed !== 1 ? 's' : ''}]`)
      suppressed = 0
    }
  }

  for (const ln of lines) {
    const stripped = ln.trimEnd()
    if (
      _GIT_PUSH_REF_RE.test(stripped) ||
      _GIT_PUSH_TRACK_RE.test(stripped) ||
      _PREPUSH_HOOK_TRIGGER_RE.test(stripped) ||
      _BUNDLER_DONE_RE.test(stripped)
    ) {
      flushSuppressed()
      result.push(stripped)
      continue
    }
    if (ERROR_SIGNAL_RE.test(stripped) && !_BUNDLER_NOISE_RE.test(stripped)) {
      flushSuppressed()
      result.push(stripped)
      continue
    }
    if (_BUNDLER_NOISE_RE.test(stripped) || _BUNDLER_SIGNATURE_RE.test(stripped)) {
      suppressed++
      continue
    }
    if (!stripped) {
      if (suppressed > 0) {
        suppressed++
        continue
      }
      result.push(stripped)
      continue
    }
    flushSuppressed()
    result.push(stripped)
  }
  flushSuppressed()
  return result
}

function _compressGitPush(stdout: string, stderr: string, exitCode: number): string {
  const merged = stderr.trim() ? stdout.replace(/\s+$/, '') + '\n' + stderr.replace(/\s+$/, '') : stdout
  // splitlines() behaviour: handles both CRLF and LF
  let lines = merged.split(/\r?\n/)

  const hasDotLines = lines.some((ln) => _PYTEST_DOT_LINE_RE.test(ln))
  const hasRemoteProgress = lines.some(
    (ln) =>
      _GIT_REMOTE_PROGRESS_RE.test(ln.trimEnd()) || _GIT_LOCAL_PROGRESS_RE.test(ln.trimEnd()),
  )
  const hasBundler = lines.some((ln) => _BUNDLER_SIGNATURE_RE.test(ln))

  if (!hasDotLines && !hasRemoteProgress && !hasBundler) return merged

  if (hasRemoteProgress) {
    lines = _compressGitPushRemoteProgress(lines)
  }
  if (hasBundler) {
    lines = _compressGitPushBundler(lines)
  }

  // Re-check for pytest dots after remote/bundler compression.
  const dotLines = lines.filter((ln) => _PYTEST_DOT_LINE_RE.test(ln))
  if (!dotLines.length) return lines.join('\n')

  // Extract pytest summary line (last match wins).
  let pytestSummary = ''
  for (const ln of lines) {
    if (_PYTEST_DOT_LINE_RE.test(ln)) continue
    const m = _PYTEST_SUMMARY_RE.exec(ln)
    if (m) {
      const lnLower = ln.toLowerCase()
      if (lnLower.includes('passed') || lnLower.includes('failed')) {
        pytestSummary = ln.trim()
      }
    }
  }

  const pushLines = lines
    .filter((ln) => _GIT_PUSH_REF_RE.test(ln) || _GIT_PUSH_TRACK_RE.test(ln))
    .map((ln) => ln.trim())

  const failed = _PYTEST_FAILURE_COUNT_RE.test(pytestSummary)
  const pushFailed = exitCode !== 0 || lines.some((ln) => _GIT_PUSH_FAILURE_RE.test(ln))

  if (failed) {
    const kept: string[] = []
    let inError = false
    let errorLinesKept = 0
    let capReached = false
    let omittedCount = 0
    const MAX_ERROR_LINES = 30
    const flushCapMarker = () => {
      if (capReached) {
        kept.push(`[token-goat: +${countNoun(omittedCount, 'more error line')} omitted]`)
      }
    }
    const resetBlock = () => {
      inError = false
      errorLinesKept = 0
      capReached = false
      omittedCount = 0
    }
    for (const ln of lines) {
      if (_PYTEST_DOT_LINE_RE.test(ln)) continue
      if (!ln.trim()) {
        flushCapMarker()
        resetBlock()
        kept.push(ln)
        continue
      }
      if (ln.includes('FAILED') || ln.includes('ERROR') || ERROR_SIGNAL_RE.test(ln)) {
        inError = true
      }
      if (inError && errorLinesKept < MAX_ERROR_LINES) {
        kept.push(ln)
        errorLinesKept++
      } else if (!inError) {
        kept.push(ln)
      } else {
        capReached = true
        omittedCount++
      }
    }
    flushCapMarker()
    const prefix = pytestSummary ? `pre-push FAILED: ${pytestSummary}` : 'pre-push FAILED'
    return prefix + '\n' + kept.join('\n')
  }

  if (pushFailed) {
    // The push did not land: keep its error and rejection lines verbatim, never framed as pushed.
    const body = lines.filter(
      (ln) => ln.trim() !== '' && !_PYTEST_DOT_LINE_RE.test(ln) && ln.trim() !== pytestSummary,
    )
    return (pytestSummary ? [`pre-push ✔ ${pytestSummary}`] : []).concat(body).join('\n')
  }

  // All tests passed — build 1-2 line summary.
  const parts: string[] = []
  if (pytestSummary) parts.push(`pre-push ✔ ${pytestSummary}`)
  if (pushLines.length) parts.push('pushed ' + pushLines.join(' | '))
  parts.push(...lines.filter((ln) => _GIT_PUSH_REMOTE_INFO_RE.test(ln)).map((ln) => ln.trim()))
  return parts.length ? parts.join('\n') : lines.join('\n')
}

export class GitPushFilter extends GitBaseFilter {
  readonly name = 'git-push'
  override readonly subcommands = new Set(['push'])

  override compress(stdout: string, stderr: string, exitCode: number, _argv: string[]): string {
    return _compressGitPush(stdout, stderr, exitCode)
  }
}

// --------------------------------------------------------------------------- GitFilter — generic catch-all for all other git subcommands ---------------------------------------------------------------------------

/** Truncate a listing (ls-files, ls-tree) to first N lines. */
function _truncateListing(stdout: string, stderr: string, head = 100): string {
  const lines = stdout.split('\n')
  let merged: string
  if (lines.length <= head) {
    merged = stdout
  } else {
    merged =
      lines.slice(0, head).join('\n') +
      `\n[token-goat: +${countNoun(lines.length - head, 'more line')} elided]`
  }
  if (stderr.trim()) merged += '\n---\n' + stderr.replace(/\s+$/, '')
  return merged
}

const _GIT_REMOTE_DROP_RE =
  /^(?:remote: (?:Counting|Compressing|Total|Enumerating|Receiving|Resolving) objects|Receiving objects:|Resolving deltas:|Unpacking objects:|Updating files:)/

/** Drop remote: counting/compressing progress lines; keep ref updates and errors. */
function _compressGitRemote(stdout: string, stderr: string): string {
  const mergedLines = [
    ...stdout.split('\n'),
    ...(stderr.trim() ? ['---', ...stderr.split('\n')] : []),
  ]
  const kept: string[] = []
  let dropped = 0
  for (const line of mergedLines) {
    if (_GIT_REMOTE_DROP_RE.test(line)) {
      dropped++
      continue
    }
    kept.push(line)
  }
  if (dropped) kept.push(`[token-goat: dropped ${dropped} 'remote:' progress lines]`)
  return kept.join('\n')
}

export class GitFilter extends GitBaseFilter {
  readonly name = 'git'
  // No subcommands set — matches any git command as catch-all, except `git grep`, which is excluded here so dispatch falls through to GrepFilter (registered after GIT_FILTERS) and its per-file match-count summarizer.
  override matches(argv: string[]): boolean {
    if (!super.matches(argv)) return false
    return gitPositionalArgs(argv.slice(1))[0] !== 'grep'
  }

  override compress(stdout: string, stderr: string, exitCode: number, argv: string[], ctx: CompressContext = {}): string {
    const positionals = gitPositionalArgs(argv.slice(1))
    const subcommand = positionals[0] ?? ''
    if (subcommand === 'diff' || subcommand === 'show') {
      // Unreachable today: GitDiffFilter claims both subcommands and is registered ahead of this catch-all, confirmed through selectFilter rather than by reading the registry order. Kept as a fallback against a future registry change, and pointed at the same compressor GitDiffFilter uses. It previously called a second, near-duplicate diff compressor that had drifted from the live one: that copy built its stat-only view by walking only the `diff --git` blocks, so every standalone notice between them was dropped without a word, and it returned before appending stderr, so a diff large enough to trigger the stat view discarded whatever git wrote there. Neither defect was reachable, and neither was catchable, which is the argument against keeping a second copy at all.
      return _compressGitDiffEnhanced(stdout, stderr, argv, ctx.maxLines)
    }
    if (subcommand === 'ls-files' || subcommand === 'ls-tree')
      return _truncateListing(stdout, stderr, 100)
    if (
      subcommand === 'fetch' ||
      subcommand === 'pull' ||
      subcommand === 'push' ||
      subcommand === 'clone'
    )
      return _compressGitRemote(stdout, stderr)
    // Fallback: ANSI/progress already stripped; dedupe consecutive identical lines.
    return dedupeCombinedOutput(this.combineOutput(stdout, stderr))
  }
}

// --------------------------------------------------------------------------- Export ---------------------------------------------------------------------------

/** Ordered filter array for git: specific subcommand filters first, generic GitFilter last as catch-all.  Spread into TOOL_FILTERS after linters. */
export const GIT_FILTERS: ToolFilter[] = [
  new GitLogFilter(),
  new GitDiffFilter(),
  new GitStatusVerboseFilter(),
  new GitBlameFilter(),
  new GitCommitFilter(),
  new GitPushFilter(),
  new GitFilter(),
]
