import * as fs from 'node:fs'
import * as path from 'node:path'

import { formatConflicts, formatConflictSummaries, parseConflicts, summarizeFileConflicts } from './conflict_query.js'
import { querySymbols } from './index_reader.js'
import { displaySafeJson, displaySafeText, normalizePath, realSpelling, resolveIndexPath, toDisplayPath } from './paths.js'
import { unquoteGitPath } from './pack.js'
import { hasBodyShapedChange, hideBodyShapedLines, hideKeyBlockHunks, privateKeyBlockLines, redactDiffHunks, redactHunkSet, redactReadJson, redactReadText } from './fence_cap.js'
import { formatSymbolLocation, isVirtualIndexedPath, virtualIndexedScopeNote } from './indexed_source.js'
import { detectLanguage, type SymbolEntry } from './parser_types.js'
import { parseSymbolsAsIndexed } from './parser.js'
import { getDisplayRoot, resolveProjectRoot } from './project.js'
import { emitGuarded, guardJsonRows, guardText, healStaleIndex, readFileText, recordReadStat, sumFileSizes } from './read_commands.js'
import { emit, emitErr } from './emit.js'
import { dropDeniedRows, noteOmitted, noteUnsearchedDenied, ReadDeniedError, readDenial } from './read_deny.js'
import { type GitResult } from './types.js'
import { parseColonLineRange, parseCrossFileMultiSpec, parseReadSpec, resolveProjectConfinement, resolveSymbolSpecOrEmitError } from './read_spec.js'
import { trimBlankLines } from './read_suggest.js'
import { FIND_SCAN_LIMIT } from './query_limits.js'
import {
  compileGrepMatcher,
  countNoun,
  excludeTestsHiddenNote,
  foldPath,
  isTestFile,
  pushAll,
  runGit,
} from './util.js'
import { readCatFileBatch } from './claude_hidden_rules.js'
import { grepFilteredToEmptyNotice } from './filter_notice.js'
import { walkProject } from './baseline.js'
import { deliveredOutputBytes } from './delivery_cap.js'
import { formatCommandError, formatGitFailure } from './command_error.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { forClient } from './mcp_client_text.js'
import { couldNotReadError } from './could_not_read.js'

export interface ConflictsCliOptions {
  path?: string
  json?: boolean
  summary?: boolean
  context?: number
}

/** The absolute paths git lists as unmerged under `scope` (a folder, or a single file when `scopeIsFile`); none outside a repository or when git did not answer, and then the walk alone answers. */
function gitUnmergedFiles(scope: string, scopeIsFile: boolean): string[] {
  const cwd = scopeIsFile ? path.dirname(scope) : scope
  const top = runGit(['rev-parse', '--show-toplevel'], { cwd })
  const root = top.stdout.trim()
  if (top.exitCode !== 0 || root === '') return []
  const listing = runGit(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: root })
  if (listing.exitCode !== 0) return []
  const want = foldPath(realSpelling(scope))
  const found: string[] = []
  for (const rel of listing.stdout.split('\0')) {
    if (rel === '') continue
    const abs = path.resolve(root, rel)
    const here = foldPath(realSpelling(abs))
    const inside = scopeIsFile ? here === want : !path.relative(want, here).startsWith('..') && !path.isAbsolute(path.relative(want, here))
    if (inside) found.push(abs)
  }
  return found
}

/** What `conflicts` reports for a file git lists as unmerged that carries no markers, so it is never taken for clean. The text is null when the file is missing from disk; a NUL byte means binary; otherwise the markers are gone and the file is waiting for `git add`. */
function unmergedWithoutMarkers(filePath: string, text: string | null): ReturnType<typeof parseConflicts> {
  const head = 'unmerged in git (a conflict is still open) but the file carries no conflict markers'
  let why: string
  if (text === null) why = 'the file is missing from disk (deleted on one side): resolve it with git rm, or restore it and git add it'
  else if (text.includes('\0')) why = 'the file is binary, so git cannot mark it: pick a side and git add it'
  else why = 'the markers are gone and the file still needs git add (or git rm, if one side deleted it)'
  return { filePath, regions: [], warnings: [{ filePath, line: 0, message: `${head}: ${why}; see git status` }] }
}

export function runConflicts(opts: ConflictsCliOptions): number {
  let files: string[]
  let walkCut = false
  let scopeIsFile = false
  if (opts.path === undefined) {
    const walked = walkProject(process.cwd())
    files = walked.files
    walkCut = walked.truncated
  } else {
    const abs = path.resolve(opts.path)
    let stat: fs.Stats
    try {
      stat = fs.statSync(abs)
    } catch {
      emitErr(formatCommandError(couldNotReadError(opts.path)))
      return 1
    }
    if (stat.isDirectory()) {
      const walked = walkProject(abs)
      files = walked.files
      walkCut = walked.truncated
    } else {
      files = [abs]
      scopeIsFile = true
    }
  }
  if (walkCut) emitErr('token-goat: conflicts: the file walk stopped at its limit, so this list is partial; name a narrower directory to cover the rest.')

  // The walk takes the files the index would take, so git is asked too: a conflict in a file the walk skips (a lock file, a dot folder, a text file) is still open in the repository.
  const unmerged = new Set<string>()
  const unmergedKey = (f: string): string => foldPath(realSpelling(path.resolve(f)))
  const scope = opts.path === undefined ? process.cwd() : path.resolve(opts.path)
  const listed = gitUnmergedFiles(scope, scopeIsFile)
  if (listed.length > 0) {
    const have = new Set(files.map(unmergedKey))
    for (const f of listed) {
      const key = unmergedKey(f)
      unmerged.add(key)
      if (!have.has(key)) {
        files.push(f)
        have.add(key)
      }
    }
  }

  const contextLines = opts.context !== undefined ? opts.context : 3
  const results: ReturnType<typeof parseConflicts>[] = []
  let unreadable = 0
  let deniedSkipped = 0
  const namedFile = opts.path !== undefined && files.length === 1 && files[0] === path.resolve(opts.path)
  for (const f of files) {
    let text: string | null
    try {
      text = readFileText(f)
    } catch (err) {
      // A denied file met in a folder walk is skipped and counted; a file the user named is still refused.
      if (!(err instanceof ReadDeniedError) || namedFile) throw err
      deniedSkipped++
      continue
    }
    const isUnmerged = unmerged.size > 0 && unmerged.has(unmergedKey(f))
    if (text === null) {
      // A file named on the command line that cannot be read is an error, not "no conflicts"; in a tree it is counted and said so below.
      if (opts.path !== undefined && files.length === 1 && files[0] === path.resolve(opts.path)) {
        emitErr(formatCommandError(couldNotReadError(opts.path)))
        return 1
      }
      if (isUnmerged) results.push(unmergedWithoutMarkers(f, null))
      else unreadable++
      continue
    }
    const parsed = parseConflicts(f, text, contextLines)
    if (parsed.regions.length > 0 || parsed.warnings.length > 0) results.push(parsed)
    else if (isUnmerged) results.push(unmergedWithoutMarkers(f, text))
  }

  noteUnsearchedDenied(deniedSkipped)
  if (unreadable > 0) emitErr(`${countNoun(unreadable, 'file')} could not be read and ${unreadable === 1 ? 'was' : 'were'} skipped.`)
  const fullSourceBytes = sumFileSizes(files)
  const detail = opts.path ?? '.'
  if (opts.json === true) {
    const jsonText = redactReadJson(opts.summary === true ? results.map(summarizeFileConflicts) : results, 0)
    emit(jsonText)
    recordReadStat('conflicts', fullSourceBytes, jsonText, detail)
  } else if (opts.summary === true) {
    const text = formatConflictSummaries(results.map(summarizeFileConflicts))
    emitGuarded(text, 'conflicts')
    recordReadStat('conflicts', fullSourceBytes, text, detail)
  } else {
    const text = formatConflicts(results)
    emitGuarded(text, 'conflicts')
    recordReadStat('conflicts', fullSourceBytes, text, detail)
  }
  return 0
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/

function hunkHeaderRange(m: RegExpExecArray): { start: number; end: number } {
  const newStart = parseInt(m[1]!, 10)
  const newLines = m[2] !== undefined ? parseInt(m[2], 10) : 1
  return newLines === 0
    ? { start: Math.max(newStart, 1), end: Math.max(newStart, 1) }
    : { start: newStart, end: newStart + newLines - 1 }
}

export { unquoteGitPath }

// The new-side path of a `+++ ` header line, or null for a header that is not a b/ path. Git appends a trailing TAB after an unquoted path containing a space, and wraps a path with special characters in double quotes.
function newSidePath(line: string): string | null {
  const quoted = /^\+\+\+ "b\/(.*)"$/.exec(line)
  if (quoted !== null) return unquoteGitPath(quoted[1] ?? '')
  const plain = /^\+\+\+ b\/(.+?)\t?$/.exec(line)
  return plain === null ? null : (plain[1] ?? null)
}

// Old-side and new-side line counts of a hunk header; git omits a count of 1. They size the hunk body, so a body line that reads like a file header is content.
const HUNK_COUNTS_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

export function parseDiffHunks(diffText: string): Map<string, Array<{ start: number; end: number }>> {
  const hunksByFile = new Map<string, Array<{ start: number; end: number }>>()
  let currentFile: string | null = null
  let oldLeft = 0
  let newLeft = 0
  for (const line of diffText.split(/\r?\n/)) {
    if (oldLeft > 0 || newLeft > 0) {
      const marker = line.charAt(0)
      if (marker === '\\') continue
      if (marker !== '+') oldLeft -= 1
      if (marker !== '-') newLeft -= 1
      oldLeft = Math.max(oldLeft, 0)
      newLeft = Math.max(newLeft, 0)
      continue
    }
    if (line.startsWith('+++ ') && line !== '+++ /dev/null') {
      currentFile = newSidePath(line)
      continue
    }
    if (line === '+++ /dev/null') {
      currentFile = null
      continue
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line)
    if (hunkMatch !== null) {
      const counts = HUNK_COUNTS_RE.exec(line)
      oldLeft = Number(counts?.[1] ?? 1)
      newLeft = Number(counts?.[2] ?? 1)
    }
    if (hunkMatch !== null && currentFile !== null) {
      const range = hunkHeaderRange(hunkMatch)
      const existing = hunksByFile.get(currentFile)
      if (existing !== undefined) {
        existing.push(range)
      } else {
        hunksByFile.set(currentFile, [range])
      }
    }
  }
  return hunksByFile
}

// New-side paths of files the diff reports as renamed or mode-changed with no content change: their `diff --git` block carries no `+++` header and no hunks, which is not the same as a file git gave no hunks for (an added or unpaired one), so they contribute no changed symbols.
export function parseHunklessFiles(diffText: string): Set<string> {
  const hunkless = new Set<string>()
  let path: string | null = null
  let metadataOnly = false
  let hasContent = false
  const flush = (): void => {
    if (path !== null && metadataOnly && !hasContent) hunkless.add(path)
  }
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      flush()
      const header = /^diff --git "?a\/.*?"? "?b\/(.*?)"?$/.exec(line)
      path = header === null ? null : line.endsWith('"') ? unquoteGitPath(header[1] ?? '') : (header[1] ?? null)
      metadataOnly = false
      hasContent = false
    } else if (line.startsWith('rename to ')) {
      const to = line.slice('rename to '.length)
      path = to.startsWith('"') && to.endsWith('"') && to.length > 1 ? unquoteGitPath(to.slice(1, -1)) : to
      metadataOnly = true
    } else if (line.startsWith('new mode ')) {
      metadataOnly = true
    } else if (line.startsWith('+++ ') || line.startsWith('Binary files ') || line === 'GIT binary patch') {
      hasContent = true
    }
  }
  flush()
  return hunkless
}

const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

// Bounds the stdin batch of HEAD~n candidates in buildChangedRefHint.
const CHANGED_HINT_BATCH = 512

// `git cat-file --batch-check` answers `<oid> <type> <size>` for an object it found and `<query> missing` or `<query> ambiguous` otherwise.
function batchRowResolved(row: string | undefined): boolean {
  return row !== undefined && /^[0-9a-f]{40,64} /.test(row)
}

// Whether `ref` resolves and the first (deepest) candidate that does, from one `cat-file --batch-check` spawn. A batch git refused or cut short falls back to one `rev-parse --verify` per name, the behaviour before the batch existed, so a git that lacks the batch mode still gets its hint. Null when git was killed for running too long: that answers neither question, and "the ref does not resolve" would be a claim about the repository the run never established.
function resolveHintRefs(cwd: string, ref: string, candidates: readonly string[]): { refResolves: boolean; suggestedRef: string | null } | null {
  const batch = runGit(['cat-file', '--batch-check'], { cwd, input: `${[ref, ...candidates].join('\n')}\n` })
  if (batch.unfinished) return null
  const rows = batch.stdout.split(/\r?\n/)
  if (batch.exitCode === 0 && rows.length >= candidates.length + 1) {
    return { refResolves: batchRowResolved(rows[0]), suggestedRef: candidates.find((_, i) => batchRowResolved(rows[i + 1])) ?? null }
  }
  let timedOut = false
  const resolves = (name: string): boolean => {
    const probe = runGit(['rev-parse', '--verify', '--quiet', name], { cwd })
    if (probe.unfinished) timedOut = true
    return probe.exitCode === 0
  }
  if (resolves(ref)) return { refResolves: true, suggestedRef: null }
  if (timedOut) return null
  let suggestedRef: string | null = null
  for (const candidate of candidates) {
    if (resolves(candidate)) {
      suggestedRef = candidate
      break
    }
    if (timedOut) return null
  }
  return { refResolves: false, suggestedRef }
}

function buildChangedRefHint(cwd: string, ref: string): string | null {
  const countResult = runGit(['rev-list', '--count', 'HEAD'], { cwd })
  if (countResult.exitCode !== 0) {
    return null
  }
  const commitCount = Number.parseInt(countResult.stdout.trim(), 10)
  if (!Number.isFinite(commitCount) || commitCount < 1) {
    return null
  }
  // A ref with a line break would split into two queries and misalign the answers; git would refuse it as an argument anyway.
  if (/[\r\n]/.test(ref)) {
    return null
  }
  // One spawn answers whether the ref resolves and which HEAD~n is the oldest that does: HEAD~n follows first parents, so on a linear history the deepest candidate resolves first and a merge-heavy one is bounded by the batch, not by a spawn per candidate.
  const candidates: string[] = []
  for (let n = commitCount - 1; n >= 1 && candidates.length < CHANGED_HINT_BATCH; n--) {
    candidates.push(`HEAD~${n}`)
  }
  const answer = resolveHintRefs(cwd, ref, candidates)
  if (answer === null || answer.refResolves) {
    return null
  }
  let suggestedRef = answer.suggestedRef
  if (suggestedRef === null) {
    suggestedRef = EMPTY_TREE_HASH
  }
  const commitWord = commitCount === 1 ? '1 commit' : `${commitCount} commits`
  return `Hint: this repo has only ${commitWord}; ${echoedValue(ref)} does not exist. Try: token-goat changed --since ${suggestedRef}`
}

function refIsSafe(ref: string): boolean {
  return !ref.startsWith('-')
}

function emitUnsafeRef(ref: string): void {
  emitErr(formatCommandError(`Refusing a git ref that starts with '-': ${ref}`))
}

// The diff `changed` replaces is one shell command, so it is priced like every shell saving: by what the harness would have delivered of it, not by its full size. `git diff --name-only` lists paths relative to the repository top level whatever the cwd, so every git call that takes those names back as pathspecs must run from the top level too (resolveProjectRoot is that top level inside a repository), and must match them literally.
function literalPathspec(file: string): string {
  return `:(literal)${file}`
}

/** The new path of a renamed section, from its `rename to` line (C-quoted when it needs it), else null. */
function renameDestination(section: string): string | null {
  const line = /^rename to (.+?)\r?$/m.exec(section)?.[1]
  if (line === undefined) return null
  const quoted = line.length > 1 && line.startsWith('"') && line.endsWith('"')
  return quoted ? unquoteGitPath(line.slice(1, -1)) : line
}

const QUOTED_HEADER =/^"((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/

/** The path a `diff --git a/P b/P` header names (C-quoted if need be), or null if renamed or unreadable. */
function diffHeaderPath(header: string): string | null {
  const rest = header.slice('diff --git '.length)
  if (rest.startsWith('"')) {
    const quoted = QUOTED_HEADER.exec(rest)
    if (quoted === null) return null
    const a = unquoteGitPath(quoted[1] ?? '')
    const b = unquoteGitPath(quoted[2] ?? '')
    return a.startsWith('a/') && b.startsWith('b/') && a.slice(2) === b.slice(2) ? a.slice(2) : null
  }
  const n = (rest.length - 5) / 2
  if (!Number.isInteger(n) || n < 1 || !rest.startsWith('a/')) return null
  const a = rest.slice(2, 2 + n)
  return rest.slice(n + 2, n + 5) === ' b/' && rest.slice(n + 5) === a ? a : null
}

/** The sections of a `git diff` naming `filePath`; one whose header cannot be read is withheld and noted. */
export function keepRequestedFile(diffText: string, filePath: string): string {
  const want = foldPath(normalizePath(filePath))
  const sections = diffText.split(/^(?=diff --git )/m)
  return sections.filter((section) => {
    if (!section.startsWith('diff --git ')) return true
    const named = diffHeaderPath(section.split(/\r?\n/, 1)[0]!) ?? renameDestination(section)
    if (named === null) {
      noteOmitted(`read refused: an unreadable diff header while diffing ${displaySafeText(filePath)}`)
      return false
    }
    const got = foldPath(normalizePath(named))
    return want === got || want.endsWith(`/${got}`)
  }).join('')
}

// The folder to run git in for `filePath`: its own folder, so a nested clone or submodule answers for itself and not the repository the caller stands in. A virtual or missing path keeps `fallback`.
function fileGitDir(filePath: string, fallback: string): string {
  if (isVirtualIndexedPath(filePath)) return fallback
  const dir = path.dirname(filePath)
  try {
    if (!fs.statSync(dir).isDirectory()) return fallback
    // A file that sits outside the caller's folder (a link out of the project) keeps the caller's folder.
    const rel = path.relative(realSpelling(fallback), realSpelling(dir))
    return rel.startsWith('..') || path.isAbsolute(rel) ? fallback : dir
  } catch {
    return fallback
  }
}

/** The absolute old path git pairs with `filePath` as a rename in a diff against `ref`, or null. */
function renameSourceOf(ref: string | undefined, filePath: string, cwd: string): string | null {
  const listing = runGit(['diff', ...(ref !== undefined ? [ref] : []), '--name-status', '-M', '--no-color'], { cwd })
  if (listing.exitCode !== 0) return null
  // git names these paths from the repository's top folder, which is not `cwd` when `cwd` is a folder inside it.
  const top = runGit(['rev-parse', '--show-toplevel'], { cwd })
  const root = top.exitCode === 0 && top.stdout.trim() !== '' ? top.stdout.trim() : resolveProjectRoot({ project: cwd })
  const want = foldPath(realSpelling(filePath))
  const { files, renamedFrom } = parseNameStatus(listing.stdout)
  for (const file of files) {
    if (foldPath(realSpelling(path.resolve(root, file))) !== want) continue
    const from = renamedFrom.get(file)
    return from === undefined ? null : path.resolve(root, from)
  }
  return null
}

// limit: a file over this size is not scanned for key blocks. revisit-when: an indexed file larger than this holds a private key.
const KEY_SCAN_MAX_BYTES = 16 * 1024 * 1024

/** The private-key blocks of `filePath` as it lies on disk (the new side of a diff), read only for a real file; none for a missing, unreadable, oversize or virtual one. */
function keyBlocksOnDisk(filePath: string): Array<[number, number]> {
  if (isVirtualIndexedPath(filePath)) return []
  try {
    if (fs.statSync(filePath).size > KEY_SCAN_MAX_BYTES) return []
    return privateKeyBlockLines(fs.readFileSync(filePath, 'latin1'))
  } catch {
    return []
  }
}

/** `git diff` of one indexed file, matched literally (a `[id].ts` is no glob) and cut to its own sections. */
function runFileDiff(ref: string | undefined, filePath: string, callerCwd: string): FileDiff {
  const cwd = fileGitDir(filePath, callerCwd)
  let refArgs = ref !== undefined ? [ref] : []
  // Prefixes pinned as `changed` pins them, so diff.noprefix and diff.mnemonicPrefix cannot change headers.
  const prefixes = ['--src-prefix=a/', '--dst-prefix=b/']
  const run = (paths: readonly string[]): GitResult =>
    runGit(['diff', ...refArgs, '-M', '--no-color', '--unified=0', ...prefixes, '--', ...paths.map(literalPathspec)], { cwd })
  let result = run([filePath])
  if (result.exitCode !== 0) return result
  // An unmerged file diffs as `diff --cc` with `@@@` headers, which no reader here takes for hunks, so it reads as unchanged: compare it with HEAD instead and say so.
  let unmerged = false
  if (ref === undefined && COMBINED_DIFF_RE.test(result.stdout)) {
    refArgs = ['HEAD']
    const againstHead = run([filePath])
    if (againstHead.exitCode === 0) {
      result = againstHead
      unmerged = true
    } else {
      refArgs = []
    }
  }
  // A wholly-added file may be a rename whose old path the pathspec hid (as in unifiedDiffOf): name both.
  if (result.stdout.includes('--- /dev/null')) {
    const from = renameSourceOf(ref, filePath, cwd)
    if (from !== null) {
      // A rename's diff carries the old file's lines, so a denied source withholds the whole section.
      const denial = readDenial(from)
      if (denial !== null) {
        noteOmitted(denial)
        return { ...result, stdout: '' }
      }
      const paired = run([filePath, from])
      if (paired.exitCode === 0) result = paired
    }
  }
  return { ...result, stdout: hideLoneKeyLines(keepRequestedFile(result.stdout, filePath), ref, filePath, cwd), ...(unmerged ? { unmerged: true } : {}) }
}

/** `diff` with a changed line of a private key hidden when the file's new text holds a key block: the working-tree file, or for a range the end revision's copy, which one `git show` reads only when a changed line could be a lone key line, and which hides those lines when git cannot answer. */
function hideLoneKeyLines(diff: string, ref: string | undefined, filePath: string, cwd: string): string {
  const side = rangeNewSide(ref)
  if (side === undefined) return hideKeyBlockHunks(diff, keyBlocksOnDisk(filePath))
  if (!hasBodyShapedChange(diff)) return diff
  const rel = path.relative(realSpelling(cwd), realSpelling(filePath)).split(path.sep).join('/')
  const shown = runGit(['show', `${side}:./${rel}`], { cwd })
  if (shown.exitCode !== 0) return hideBodyShapedLines(diff)
  return hideKeyBlockHunks(diff, shown.stdout.length > KEY_SCAN_MAX_BYTES ? [] : privateKeyBlockLines(shown.stdout))
}

/** A `git diff` of a file and, when the file is unmerged, that it is (then the diff is against HEAD). */
type FileDiff = GitResult & { readonly unmerged?: boolean }

const COMBINED_DIFF_RE = /^diff --(?:cc|combined) /m

/** The one line that says a diff answered for an unmerged file was taken against HEAD. */
const UNMERGED_DIFF_NOTE = 'token-goat: this file is unmerged, so the diff is against HEAD and includes its conflict markers; run `token-goat conflicts` to list the conflicts.'

// `git diff --name-status` (no `-M`, so the user's diff.renames setting decides, as it did for `--name-only`) is the one listing `changed` takes: the path each row ends in is what `--name-only` printed, and a rename row, which exists only when renames are on, also names the old path the zero-context diff needs and would otherwise cost a second `--name-status` call to learn.
interface NameStatusListing {
  files: string[]
  renamedFrom: Map<string, string>
}

function parseNameStatus(stdout: string): NameStatusListing {
  const unquote = (f: string): string => (f.startsWith('"') && f.endsWith('"') && f.length > 1 ? unquoteGitPath(f.slice(1, -1)) : f)
  const files: string[] = []
  const renamedFrom = new Map<string, string>()
  for (const row of stdout.split(/\r?\n/)) {
    if (row === '') continue
    const cols = row.split('\t')
    const last = cols[cols.length - 1]
    if (cols.length < 2 || last === undefined || last === '') continue
    files.push(unquote(last))
    const from = cols[1]
    if (cols[0]?.startsWith('R') === true && cols.length === 3 && from !== undefined) renamedFrom.set(unquote(last), unquote(from))
  }
  return { files, renamedFrom }
}

// A pathspec of only a renamed file's new name hides the old path from git, which then diffs the file as wholly added and every symbol in it reads as changed. Adding each rename's old path lets `-M` pair them, so the diff carries only the real edits.
function withRenameSources(files: readonly string[], renamedFrom: ReadonlyMap<string, string>): string[] {
  const paths = [...files]
  for (const file of files) {
    const from = renamedFrom.get(file)
    if (from !== undefined) paths.push(from)
  }
  return paths
}

// The zero-context diff of `files`; a wholly-added file in it (`--- /dev/null`) may be a rename whose old path the pathspec hid, so only then is the diff taken again with the rename sources the file listing already carried.
function unifiedDiffOf(cwd: string, ref: string, files: readonly string[], renamedFrom: ReadonlyMap<string, string>, extraArgs: readonly string[] = []): GitResult {
  const run = (paths: readonly string[]): GitResult => runGit(['diff', ref, '-M', '--no-color', '--unified=0', '--src-prefix=a/', '--dst-prefix=b/', ...extraArgs, '--', ...paths.map(literalPathspec)], { cwd })
  const first = run(files)
  if (first.exitCode !== 0 || !first.stdout.includes('--- /dev/null')) return first
  const paths = withRenameSources(files, renamedFrom)
  return paths.length > files.length ? run(paths) : first
}

function changedDiffBaselineBytes(cwd: string, ref: string, files: readonly string[], renamedFrom: ReadonlyMap<string, string>): number {
  if (files.length === 0) return 0
  try {
    const result = unifiedDiffOf(cwd, ref, files, renamedFrom)
    if (result.exitCode === 0) return deliveredOutputBytes(Buffer.byteLength(result.stdout, 'utf8'))
  } catch {
    // Fall through to the 0 baseline below.
  }
  return 0
}

export interface ChangedOptions {
  ref?: string
  symbolMode?: boolean
  json?: boolean
  projectRoot?: string
  /** The caller already ran `projectRoot` through resolveProjectRoot (the MCP tool does, to check it against the allowlist), so `changed` does not resolve it again; a CLI caller leaves this off and gets its root resolved here. */
  projectRootResolved?: boolean
  grep?: string
  excludeTests?: boolean
}

export function runChanged(opts: ChangedOptions = {}): number {
  const ref = opts.ref ?? 'HEAD~5'
  if (!refIsSafe(ref)) {
    emitUnsafeRef(ref)
    return 1
  }
  // Symbol mode answers from the machine-wide index, unlike the file list, which git reads from the working tree, so only it refuses a root outside what indexing.cross_project_symbols = false admits.
  const projectDenial = opts.symbolMode === true ? resolveProjectConfinement(opts.projectRoot).denial : null
  if (projectDenial !== null) {
    emitErr(formatCommandError(projectDenial))
    return 1
  }
  const cwd = opts.projectRoot ?? process.cwd()

  let changedFiles: string[]
  let renamedFrom: Map<string, string>
  let projectRoot: string
  try {
    const result = runGit(['diff', ref, '--name-status', '--no-color'], { cwd })
    if (result.exitCode !== 0) {
      emitErr(formatGitFailure('diff', result.stderr))
      if (/^fatal: option '--name-status' must come before non-option arguments\r?$/m.test(result.stderr)) {
        emitErr(
          formatCommandError(
            'Hint: `changed` expects a Git ref, not a path. On the CLI, use --since <ref> to choose the base or --grep <pattern> to filter paths; the MCP changed tool accepts a ref, not a path filter.',
          ),
        )
        return 1
      }
      const hint = buildChangedRefHint(cwd, ref)
      if (hint !== null) {
        emitErr(formatCommandError(hint))
      }
      return 1
    }
    // A name with a quote, backslash or control character comes back C-quoted even with core.quotePath off.
    const listing = parseNameStatus(result.stdout)
    // A changed file the host denies keeps its hunks out of the answer; the rest still print. git lists these relative to the repository top level, so they resolve against the root, never the cwd.
    projectRoot = opts.projectRootResolved === true ? cwd : resolveProjectRoot({ project: cwd })
    const listedRoot = projectRoot
    changedFiles = dropDeniedRows(listing.files, (f) => path.resolve(listedRoot, f))
    renamedFrom = listing.renamedFrom
  } catch {
    return reportCommandError(`Could not run git diff against ${echoedValue(ref)}`)
  }

  const emptyEnvelope = (): number => {
    emit(displaySafeJson({ items: [], truncated: false, totalCount: 0 }))
    return 0
  }

  if (changedFiles.length === 0) {
    if (opts.json === true) return emptyEnvelope()
    emit('No files changed.')
    return 0
  }

  const preGrepFileCount = changedFiles.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  if (matchesGrep !== undefined) changedFiles = changedFiles.filter((f) => matchesGrep(f))
  if (matchesGrep !== undefined && changedFiles.length === 0) {
    if (opts.json === true) return emptyEnvelope()
    emit(grepFilteredToEmptyNotice(preGrepFileCount, opts.grep ?? '', 'changed file', 'changed files'))
    return 0
  }

  const postGrepFileCount = changedFiles.length
  let hiddenTestFiles = 0
  if (opts.excludeTests === true) {
    const kept = changedFiles.filter((f) => !isTestFile(f))
    hiddenTestFiles = changedFiles.length - kept.length
    changedFiles = kept
  }
  if (changedFiles.length === 0 && hiddenTestFiles > 0) {
    if (opts.json === true) return emptyEnvelope()
    const grepRemoved = preGrepFileCount - postGrepFileCount
    if (matchesGrep !== undefined && grepRemoved > 0) {
      emit(
        `No non-test files matched --grep ${displaySafeText(opts.grep ?? '')} ` +
          `(${excludeTestsHiddenNote(hiddenTestFiles)}; ${countNoun(grepRemoved, 'other changed file')} did not match the filter)`,
      )
      return 0
    }
    emit(`No non-test files changed (${excludeTestsHiddenNote(hiddenTestFiles)})`)
    return 0
  }

  if (opts.symbolMode === true) {
    let hunksByFile = new Map<string, Array<{ start: number; end: number }>>()
    let hunklessFiles = new Set<string>()
    let symbolDiffBaselineBytes = 0
    try {
      const diffResult = unifiedDiffOf(projectRoot, ref, changedFiles, renamedFrom, ['--src-prefix=a/', '--dst-prefix=b/'])
      if (diffResult.exitCode === 0) {
        hunksByFile = parseDiffHunks(diffResult.stdout)
        hunklessFiles = parseHunklessFiles(diffResult.stdout)
        symbolDiffBaselineBytes = deliveredOutputBytes(Buffer.byteLength(diffResult.stdout, 'utf8'))
      }
    } catch {
      // Hunk-level diff unavailable — fall back to file-level scoping below.
    }

    const endSide = rangeNewSide(ref)
    const allSymbols: SymbolEntry[] = []
    // One batch read gives the range end's text of every file whose hunks are matched below.
    const endTexts = endSide === undefined ? new Map<string, string>() : readTextsAtRevision(changedFiles.filter((f) => !hunklessFiles.has(f) && hunksByFile.has(f) && !isVirtualIndexedPath(f)), endSide, projectRoot)
    for (const f of changedFiles) {
      if (hunklessFiles.has(f)) continue
      // The indexed rows carry the line numbers of the last parse, so a file edited since then is healed first; the hunks are in the working tree's lines.
      const indexPath = resolveIndexPath(f, projectRoot)
      healStaleIndex(indexPath)
      const fileSymbols = querySymbols({ filePath: indexPath, limit: FIND_SCAN_LIMIT })
      const hunks = hunksByFile.get(f)
      // The hunks' new-side lines are the range end's lines, so a range ending at a revision matches them against the symbols as that revision parses, not the working tree's.
      const atEnd = hunks === undefined || endSide === undefined ? undefined : parseSymbolsAtRevision(f, endTexts.get(f), projectRoot)
      const scoped =
        hunks === undefined || isVirtualIndexedPath(f)
          ? fileSymbols
          : fileSymbols.filter((s: SymbolEntry) => {
              const span = atEnd === undefined ? s : nearestSameSymbol(atEnd, s)
              return span !== undefined && hunks.some((h) => h.start <= span.lineEnd && h.end >= span.lineStart)
            })
      pushAll(allSymbols, scoped)
    }
    if (allSymbols.length === 0) {
      if (opts.json === true) return emptyEnvelope()
      emit('No symbols changed.')
      return 0
    }
    const symbolFullBytes = symbolDiffBaselineBytes
    if (opts.json === true) {
      const capped = guardJsonRows(allSymbols)
      const text = redactReadJson({ items: capped.items, truncated: capped.truncated, totalCount: capped.totalCount })
      emit(text)
      recordReadStat('changed_lookup', symbolFullBytes, text, ref)
      return 0
    }
    const symbolText = allSymbols.map((s) => `${s.name} (${s.kind}) — ${formatSymbolLocation(toDisplayPath(projectRoot, s.filePath), s.lineStart)}`).join('\n')
    for (const s of allSymbols) {
      // A symbol's name is file text (a TOML table or a JSON key can be a credential), so the line is redacted like the --json rows above.
      const path = toDisplayPath(projectRoot, s.filePath)
      emit(redactReadText(`${displaySafeText(s.name)} (${displaySafeText(s.kind)}) — ${formatSymbolLocation(displaySafeText(path), s.lineStart)}`, [displaySafeText(path)]))
    }
    recordReadStat('changed_lookup', symbolFullBytes, symbolText, ref)
    return 0
  }

  const fullBytes = changedDiffBaselineBytes(projectRoot, ref, changedFiles, renamedFrom)
  if (opts.json === true) {
    const capped = guardJsonRows(changedFiles)
    const items = capped.items.map((f) => redactReadText(f, [f]))
    const text = displaySafeJson({ items, truncated: capped.truncated, totalCount: capped.totalCount })
    emit(text)
    recordReadStat('changed_lookup', fullBytes, text, ref)
    return 0
  }
  for (const f of changedFiles) {
    emit(redactReadText(displaySafeText(f), [displaySafeText(f)]))
  }
  recordReadStat('changed_lookup', fullBytes, changedFiles.join('\n'), ref)
  return 0
}

export interface DiffOptions {
  spec: string
  ref?: string
  json?: boolean
  projectRoot?: string
}

function splitDiffHunks(diffText: string): {
  preamble: string
  hunks: Array<{ text: string; start: number; end: number }>
} {
  const lines = diffText.split(/\r?\n/)
  let preambleEnd = lines.length
  for (let i = 0; i < lines.length; i++) {
    if (HUNK_HEADER_RE.test(lines[i]!)) {
      preambleEnd = i
      break
    }
  }
  const preamble = lines.slice(0, preambleEnd).join('\n')
  const hunks: Array<{ text: string; start: number; end: number }> = []
  let i = preambleEnd
  while (i < lines.length) {
    const line = lines[i]!
    const m = HUNK_HEADER_RE.exec(line)
    if (m === null) {
      i++
      continue
    }
    const range = hunkHeaderRange(m)
    const bodyLines = [line]
    let j = i + 1
    while (j < lines.length && !HUNK_HEADER_RE.test(lines[j]!)) {
      bodyLines.push(lines[j]!)
      j++
    }
    if (j >= lines.length && bodyLines[bodyLines.length - 1] === '') bodyLines.pop()
    hunks.push({ text: bodyLines.join('\n'), start: range.start, end: range.end })
    i = j
  }
  return { preamble, hunks }
}

export function runDiff(opts: DiffOptions): number {
  if (opts.ref !== undefined && !refIsSafe(opts.ref)) {
    emitUnsafeRef(opts.ref)
    return 1
  }

  // Cross-file or comma-separated multi-symbol support: `file::a,b,c` or `file1::a,file2::b`
  const crossFile = parseCrossFileMultiSpec(opts.spec)
  if (crossFile !== null) {
    if (opts.json === true) {
      const items: unknown[] = []
      let exitCode = 0
      for (const pair of crossFile) {
        const match = resolveSymbolSpecOrEmitError('diff', `${pair.file}::${pair.symbol}`, opts.projectRoot)
        if (match === null) {
          exitCode = 1
          continue
        }
        const cwd = opts.projectRoot ?? process.cwd()
        let diffResult
        try {
          diffResult = runFileDiff(opts.ref, match.filePath, cwd)
        } catch {
          emitErr(formatCommandError(`Could not run git diff for ${echoedValue(match.filePath)}`))
          exitCode = 1
          continue
        }
        if (diffResult.exitCode !== 0) {
          emitErr(formatGitFailure('diff', diffResult.stderr))
          exitCode = 1
          continue
        }
        const span = diffSpan(match, opts.ref, cwd)
        if ('error' in span) {
          exitCode = reportCommandError(span.error)
          continue
        }
        const { hunks } = splitDiffHunks(diffResult.stdout)
        const diffFileScoped = isVirtualIndexedPath(match.filePath)
        const overlapping = diffFileScoped ? hunks : hunks.filter((h) => h.start <= span.lineEnd && h.end >= span.lineStart)
        const capped = guardJsonRows(overlapping.map((h) => ({ start: h.start, end: h.end, text: h.text })))
        items.push({
          symbol: match.name,
          file: match.filePath,
          lineStart: span.lineStart,
          lineEnd: span.lineEnd,
          hunks: capped.items,
          truncated: capped.truncated,
          totalCount: capped.totalCount,
          ...(diffResult.unmerged === true ? { unmerged: true } : {}),
        })
      }
      emit(redactReadJson({ items, truncated: false, totalCount: items.length }))
      return exitCode
    }
    let exitCode = 0
    for (const pair of crossFile) {
      const code = runDiff({ ...opts, spec: `${pair.file}::${pair.symbol}` })
      if (code !== 0) exitCode = code
    }
    return exitCode
  }

  const { file, symbol } = parseReadSpec(opts.spec)
  if (symbol !== undefined && symbol.includes(',') && parseColonLineRange(symbol) === null) {
    const symbols = symbol.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    if (symbols.length > 1) {
      if (opts.json === true) {
        const items: unknown[] = []
        let exitCode = 0
        for (const sym of symbols) {
          const match = resolveSymbolSpecOrEmitError('diff', `${file}::${sym}`, opts.projectRoot)
          if (match === null) {
            exitCode = 1
            continue
          }
          const cwd = opts.projectRoot ?? process.cwd()
          let diffResult
          try {
            diffResult = runFileDiff(opts.ref, match.filePath, cwd)
          } catch {
            emitErr(formatCommandError(`Could not run git diff for ${echoedValue(match.filePath)}`))
            exitCode = 1
            continue
          }
          if (diffResult.exitCode !== 0) {
            emitErr(formatGitFailure('diff', diffResult.stderr))
            exitCode = 1
            continue
          }
          const span = diffSpan(match, opts.ref, cwd)
          if ('error' in span) {
            exitCode = reportCommandError(span.error)
            continue
          }
          const { hunks } = splitDiffHunks(diffResult.stdout)
          const diffFileScoped = isVirtualIndexedPath(match.filePath)
          const overlapping = diffFileScoped ? hunks : hunks.filter((h) => h.start <= span.lineEnd && h.end >= span.lineStart)
          const capped = guardJsonRows(overlapping.map((h) => ({ start: h.start, end: h.end, text: h.text })))
          items.push({
            symbol: match.name,
            file: match.filePath,
            lineStart: span.lineStart,
            lineEnd: span.lineEnd,
            hunks: capped.items,
            truncated: capped.truncated,
            totalCount: capped.totalCount,
            ...(diffResult.unmerged === true ? { unmerged: true } : {}),
          })
        }
        emit(redactReadJson({ items, truncated: false, totalCount: items.length }))
        return exitCode
      }
      let exitCode = 0
      for (const sym of symbols) {
        const code = runDiff({ ...opts, spec: `${file}::${sym}` })
        if (code !== 0) exitCode = code
      }
      return exitCode
    }
  }

  const match = resolveSymbolSpecOrEmitError('diff', opts.spec, opts.projectRoot)
  if (match === null) return 1
  const cwd = opts.projectRoot ?? process.cwd()

  let diffResult
  try {
    diffResult = runFileDiff(opts.ref, match.filePath, cwd)
  } catch {
    emitErr(formatCommandError(`Could not run git diff for ${echoedValue(match.filePath)}`))
    return 1
  }
  if (diffResult.exitCode !== 0) {
    emitErr(formatGitFailure('diff', diffResult.stderr))
    return 1
  }

  const emptyHunksJson = (lineStart: number, lineEnd: number): number => {
    emit(redactReadJson({ symbol: match.name, file: match.filePath, lineStart, lineEnd, hunks: [], truncated: false, totalCount: 0, ...(diffResult.unmerged === true ? { unmerged: true } : {}) }))
    return 0
  }

  if (diffResult.stdout.trim() === '') {
    if (opts.json === true) {
      const emptySpan = diffSpan(match, opts.ref, cwd)
      if ('error' in emptySpan) return reportCommandError(emptySpan.error)
      return emptyHunksJson(emptySpan.lineStart, emptySpan.lineEnd)
    }
    emit(`No changes to ${echoedValue(match.name)} in ${echoedValue(toDisplayPath(getDisplayRoot(opts.projectRoot), match.filePath))}.${diffResult.unmerged === true ? `\n${UNMERGED_DIFF_NOTE}` : ''}`)
    return 0
  }

  const span = diffSpan(match, opts.ref, cwd)
  if ('error' in span) return reportCommandError(span.error)
  // Each hunk is redacted alone, after the split, so one lone marker hides its own hunk and not the headers after it.
  const split = splitDiffHunks(diffResult.stdout).hunks
  const hunkTexts = redactHunkSet(split.map((h) => h.text))
  const hunks = split.map((h, i) => ({ ...h, text: hunkTexts[i] as string }))
  const diffFileScoped = isVirtualIndexedPath(match.filePath)
  const overlapping = diffFileScoped ? hunks : hunks.filter((h) => h.start <= span.lineEnd && h.end >= span.lineStart)

  if (overlapping.length === 0) {
    if (opts.json === true) return emptyHunksJson(span.lineStart, span.lineEnd)
    emit(`No changes to ${echoedValue(match.name)} (lines ${span.lineStart}-${span.lineEnd}) in ${echoedValue(toDisplayPath(getDisplayRoot(opts.projectRoot), match.filePath))}.${diffResult.unmerged === true ? `\n${UNMERGED_DIFF_NOTE}` : ''}`)
    return 0
  }

  if (opts.json === true) {
    const capped = guardJsonRows(overlapping.map((h) => ({ start: h.start, end: h.end, text: h.text })))
    emit(
      redactReadJson(
        {
          symbol: match.name,
          file: match.filePath,
          lineStart: span.lineStart,
          lineEnd: span.lineEnd,
          hunks: capped.items,
          truncated: capped.truncated,
          totalCount: capped.totalCount,
          ...(diffResult.unmerged === true ? { unmerged: true } : {}),
        }),
    )
    return 0
  }

  const header = `# ${displaySafeText(match.name)} (${displaySafeText(match.kind)}) — ${formatSymbolLocation(displaySafeText(toDisplayPath(getDisplayRoot(opts.projectRoot), match.filePath)), span.lineStart, span.lineEnd)}`
  const diffNote = diffFileScoped ? [virtualIndexedScopeNote(displaySafeText(toDisplayPath(getDisplayRoot(opts.projectRoot), match.filePath)), 'these hunks cover the whole file rather than this symbol alone')] : []
  const unmergedNote = diffResult.unmerged === true ? [UNMERGED_DIFF_NOTE] : []
  emit(guardText([header, ...diffNote, ...unmergedNote, ...overlapping.map((h) => h.text)].join('\n'), 'diff'))
  return 0
}

export interface LogOptions {
  spec: string
  ref?: string
  json?: boolean
  projectRoot?: string
  maxCount?: number
}

interface LogEntry {
  hash: string
  author: string
  date: string
  message: string
  diff: string
}

const DEFAULT_LOG_MAX_COUNT = 20

/** A commit header line of `git log --pretty=medium --no-abbrev-commit`: at column 0 only for a header, since message lines are indented and diff lines start with a space, `+` or `-`. */
const LOG_COMMIT_HEADER_RE = /^commit [0-9a-f]{40}/

/** Drops the one extra commit `runLog` asked git for, so a history exactly `max` long is told apart from a longer one. */
function dropExtraLogCommit(stdout: string, max: number): { stdout: string; more: boolean } {
  const lines = stdout.split('\n')
  let seen = 0
  for (let i = 0; i < lines.length; i++) {
    if (!LOG_COMMIT_HEADER_RE.test(lines[i]!)) continue
    seen++
    if (seen > max) return { stdout: lines.slice(0, i).join('\n'), more: true }
  }
  return { stdout, more: false }
}

/** Redact git log text one commit at a time: the message and the diff of each commit are cut texts of their own, so a lone marker in one commit cannot hide the commits around it. */
function redactLogText(stdout: string): string {
  const lines = stdout.split(/\r?\n/)
  const out: string[] = []
  let chunk: string[] = []
  const flush = (): void => {
    if (chunk.length === 0) return
    const at = chunk.findIndex((l) => l.startsWith('diff --git'))
    const head = at === -1 ? chunk : chunk.slice(0, at)
    out.push(redactReadText(head.join('\n')))
    if (at !== -1) out.push(redactDiffHunks(chunk.slice(at).join('\n')))
    chunk = []
  }
  for (const line of lines) {
    if (/^commit [0-9a-f]{40}/.test(line)) flush()
    chunk.push(line)
  }
  flush()
  return out.join('\n')
}

function parseLogDashLOutput(stdout: string): LogEntry[] {
  const lines = stdout.split(/\r?\n/)
  const commitHeaderRe = /^commit ([0-9a-f]{40}(?:[0-9a-f]{24})?)(?![0-9a-f])/
  const entries: LogEntry[] = []
  let i = 0
  while (i < lines.length) {
    const headerMatch = commitHeaderRe.exec(lines[i]!)
    if (headerMatch === null) {
      i++
      continue
    }
    const hash = headerMatch[1]!
    let author = ''
    let date = ''
    let j = i + 1
    while (j < lines.length && !commitHeaderRe.test(lines[j]!)) {
      const line = lines[j]!
      if (line.startsWith('diff --git')) break
      if (author === '' && line.startsWith('Author:')) author = line.slice('Author:'.length).trim()
      else if (date === '' && line.startsWith('Date:')) date = line.slice('Date:'.length).trim()
      j++
    }
    const messageLines: string[] = []
    for (let k = i + 1; k < j; k++) {
      const line = lines[k]!
      if (line.startsWith('Author:') || line.startsWith('Date:')) continue
      messageLines.push(line.startsWith('    ') ? line.slice(4) : line)
    }
    const message = trimBlankLines(messageLines).join('\n')

    let k = j
    while (k < lines.length && !commitHeaderRe.test(lines[k]!)) k++
    const diff = lines.slice(j, k).join('\n')

    entries.push({ hash, author, date, message, diff })
    i = k
  }
  return entries
}

// The symbol in `symbols` (one revision's parse) that is `match`: same name and parent, nearest to where the index places it.
function nearestSameSymbol(symbols: readonly SymbolEntry[], match: SymbolEntry): SymbolEntry | undefined {
  const candidates = symbols.filter((s) => s.name === match.name && s.parent === match.parent)
  return candidates.reduce<SymbolEntry | undefined>((a, b) => (a === undefined || Math.abs(b.lineStart - match.lineStart) < Math.abs(a.lineStart - match.lineStart) ? b : a), undefined)
}

// The symbols of repo-relative `file` as `revision` holds it, or undefined when the revision has no such file or no symbols parse (the caller then keeps the index's lines).
function parseSymbolsAtRevision(file: string, text: string | undefined, cwd: string): SymbolEntry[] | undefined {
  if (text === undefined) return undefined
  const abs = path.resolve(cwd, file)
  const symbols = parseSymbolsAsIndexed(text, abs, detectLanguage(abs))
  return symbols.length === 0 ? undefined : symbols
}

// The text of each repo-relative file as `revision` holds it, from one `git cat-file --batch` however many files there are. A file git does not hand back (absent at the revision, or the batch failed or was cut short) is left out, and the caller keeps the index's lines for it. A name holding a line break cannot be put in the batch's one-name-per-line input, so it is read by its own `git show`. limit: one batch is read through runGit's 200 MB buffer; a range whose texts exceed it keeps the index's lines for every file revisit-when: a range that big is reported.
function readTextsAtRevision(files: string[], revision: string, cwd: string): Map<string, string> {
  const texts = new Map<string, string>()
  const batched = files.filter((f) => !/[\r\n]/.test(f))
  if (batched.length > 0) {
    const queries = batched.map((f) => `${revision}:${f}`)
    // GIT_NO_LAZY_FETCH keeps a partial clone from fetching the missing blobs one by one over the network.
    const answered = readCatFileBatch(queries, (input) => runGit(['cat-file', '--batch'], { cwd, env: { GIT_NO_LAZY_FETCH: '1' }, input }))
    batched.forEach((f, i) => {
      const text = answered.get(queries[i] as string)
      if (text !== undefined) texts.set(f, text)
    })
  }
  for (const f of files) {
    if (!/[\r\n]/.test(f)) continue
    const show = runGit(['show', `${revision}:${f}`], { cwd })
    if (show.exitCode === 0) texts.set(f, show.stdout)
  }
  return texts
}

// The line range `match` had at `ref`, read from that revision's own text. `log -L` traces history from `ref`, so the range must be where the symbol sat there, not where the index places it now.
function symbolLinesAtRevision(match: SymbolEntry, ref: string, cwd: string, command: 'log' | 'diff'): { lineStart: number; lineEnd: number } | { error: string } {
  const rel = path.relative(realSpelling(cwd), realSpelling(match.filePath)).split(path.sep).join('/')
  const shown = displaySafeText(match.name)
  const show = runGit(['show', `${ref}:./${rel}`], { cwd })
  // Outside a repository no revision holds any file: name the repository, not a file that is missing at that revision.
  if (show.exitCode !== 0 && /not a git repository/i.test(show.stderr)) return { error: `git ${command} failed: not a git repository` }
  // Only git's own "path not in revision" answer means the file is missing there; a killed or refused git is a failure, never a missing file.
  if (show.exitCode !== 0 && (show.unfinished === true || !/does not exist in|exists on disk, but not in|is outside repository/i.test(show.stderr))) {
    const reason = show.stderr.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? 'git did not answer in time'
    return { error: `git ${command} failed: ${displaySafeText(reason)}` }
  }
  if (show.exitCode !== 0) return { error: `${echoedValue(match.filePath)} does not exist at ${echoedValue(ref)}` }
  const symbols = parseSymbolsAsIndexed(show.stdout, match.filePath, detectLanguage(match.filePath))
  if (symbols.length === 0) {
    emitErr(`Could not read the symbols of ${echoedValue(match.name)} at ${echoedValue(ref)}; showing the index's lines ${match.lineStart}-${match.lineEnd}.`)
    return { lineStart: match.lineStart, lineEnd: match.lineEnd }
  }
  const best = nearestSameSymbol(symbols, match)
  if (best === undefined) return { error: `Symbol ${shown} is not in ${echoedValue(match.filePath)} at ${echoedValue(ref)}` }
  return { lineStart: best.lineStart, lineEnd: best.lineEnd }
}

// The revision a `diff` range ends at (`A..B` or `A...B`, an empty side meaning HEAD), or undefined when the new side is the working tree.
function rangeNewSide(ref: string | undefined): string | undefined {
  const dots = ref?.indexOf('..') ?? -1
  if (ref === undefined || dots === -1) return undefined
  const side = ref.slice(dots + 2).replace(/^\./, '')
  return side === '' ? 'HEAD' : side
}

// The lines `match` spans on the side `diff` shows: the index's lines for the working tree, or where the symbol sits in the range's end revision.
function diffSpan(match: SymbolEntry, ref: string | undefined, cwd: string): { lineStart: number; lineEnd: number } | { error: string } {
  const side = rangeNewSide(ref)
  if (side === undefined) return { lineStart: match.lineStart, lineEnd: match.lineEnd }
  return symbolLinesAtRevision(match, side, fileGitDir(match.filePath, cwd), 'diff')
}

// Prints a failure as a token-goat error and returns the exit code it sets.
function reportCommandError(error: string): number {
  emitErr(formatCommandError(error))
  return 1
}

export function runLog(opts: LogOptions): number {
  if (opts.ref !== undefined && !refIsSafe(opts.ref)) {
    emitUnsafeRef(opts.ref)
    return 1
  }
  const match = resolveSymbolSpecOrEmitError('log', opts.spec, opts.projectRoot)
  if (match === null) return 1
  const cwd = fileGitDir(match.filePath, opts.projectRoot ?? process.cwd())
  const maxCount = opts.maxCount ?? DEFAULT_LOG_MAX_COUNT
  // One more than the limit, so a longer history shows as longer; 0 stays 0 (git prints nothing then).
  const askCount = maxCount > 0 ? maxCount + 1 : maxCount

  const fileScoped = isVirtualIndexedPath(match.filePath)
  let span = { lineStart: match.lineStart, lineEnd: match.lineEnd }
  if (!fileScoped) {
    // With no ref git reads the lines against HEAD, so the edited file's lines are mapped to HEAD first.
    const atRef = symbolLinesAtRevision(match, opts.ref !== undefined ? rangeNewSide(opts.ref) ?? opts.ref : 'HEAD', cwd, 'log')
    if ('error' in atRef) {
      return reportCommandError(atRef.error)
    }
    span = atRef
  }
  // The commit list is parsed, so format.pretty, log.abbrevCommit and color.ui from the user's git config are overridden.
  const parsedForm = ['--pretty=medium', '--no-abbrev-commit', '--no-color']
  const logArgs = fileScoped
    ? ['log', ...parsedForm, `--max-count=${askCount}`, ...(opts.ref !== undefined ? [opts.ref] : []), '--', match.filePath]
    : [
        'log',
        ...parsedForm,
        `-L${span.lineStart},${span.lineEnd}:${match.filePath}`,
        `--max-count=${askCount}`,
        ...(opts.ref !== undefined ? [opts.ref] : []),
      ]
  let logResult
  try {
    logResult = runGit(logArgs, { cwd })
  } catch {
    return reportCommandError(`Could not run git log for ${echoedValue(match.filePath)}`)
  }
  if (logResult.exitCode !== 0) {
    emitErr(formatGitFailure('log', logResult.stderr))
    return 1
  }

  const trimmed = maxCount > 0 ? dropExtraLogCommit(logResult.stdout, maxCount) : { stdout: logResult.stdout, more: false }
  logResult = { ...logResult, stdout: trimmed.stdout }

  if (logResult.stdout.trim() === '') {
    if (opts.json === true) {
      emit(redactReadJson({ symbol: match.name, file: match.filePath, lineStart: span.lineStart, lineEnd: span.lineEnd, commits: [], truncated: false, totalCount: 0 }))
      return 0
    }
    emit(`No history for ${echoedValue(match.name)} (lines ${span.lineStart}-${span.lineEnd}) in ${echoedValue(toDisplayPath(getDisplayRoot(opts.projectRoot), match.filePath))}.`)
    return 0
  }

  if (opts.json === true) {
    const parsed = parseLogDashLOutput(logResult.stdout).map((e) => ({ ...e, message: redactReadText(e.message), diff: redactDiffHunks(e.diff) }))
    if (parsed.length === 0) return reportCommandError(`git log printed history for ${echoedValue(match.filePath)} that has no commit header token-goat can read`)
    const capped = guardJsonRows(parsed)
    emit(
      redactReadJson(
        {
          symbol: match.name,
          file: match.filePath,
          lineStart: span.lineStart,
          lineEnd: span.lineEnd,
          commits: capped.items,
          truncated: capped.truncated || trimmed.more,
          totalCount: capped.totalCount,
        }),
    )
    return 0
  }

  const header = `# ${displaySafeText(match.name)} (${displaySafeText(match.kind)}) — ${formatSymbolLocation(displaySafeText(toDisplayPath(getDisplayRoot(opts.projectRoot), match.filePath)), span.lineStart, span.lineEnd)}`
  const logNote = fileScoped ? [virtualIndexedScopeNote(displaySafeText(toDisplayPath(getDisplayRoot(opts.projectRoot), match.filePath)), 'this history covers the whole file rather than this symbol alone')] : []
  // After the guard, so the cap cannot trim off the line that says the list stops at the limit.
  const moreNote = trimmed.more ? `\n\ntoken-goat: ${forClient(`showing the newest ${maxCount} commits; older history exists, rerun with --max-count ${maxCount * 2} or more to see it`)}` : ''
  emit(guardText([header, ...logNote, redactLogText(logResult.stdout)].join('\n'), 'diff') + moreNote)
  return 0
}
