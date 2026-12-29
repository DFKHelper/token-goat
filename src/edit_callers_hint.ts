/** The pre-edit callers note: an Edit or MultiEdit that rewrites the signature line of an indexed function, method or class draws a once-per-session list of call sites in other files and the refs command that lists them all. Loaded on demand by hooks_write.ts, only for an Edit or MultiEdit that passed the placeholder guard, so the hook entry's eager set does not carry the index reader. */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { loadConfig } from './config.js'
import { quotedArg } from './hint_suggestion_guard.js'
import { escapeHintName } from './hint_target.js'
import type { HookEvent } from './hook_registry.js'
import { getCwd, getFilePath, getFilePaths, getToolInput, getToolName } from './hooks_common.js'
import { indexMatchesDisk } from './index_freshness.js'
import { countSymbols, queryRefs, querySymbols } from './index_reader.js'
import { displaySafePath, normalizePath, toDisplayPath } from './paths.js'
import { findProject } from './project.js'
import { dropDeniedRows } from './read_deny.js'
import { markHintShown, wasHintShown } from './session.js'
import { recordStat } from './stats.js'
import { preToolPathDeclined } from './vscode_path_gate.js'
import { locateEdit, readKnownText, type EditSpan } from './write_target.js'

/** Call sites named in the note; the refs command lists the rest. */
export const MAX_HINT_CALLERS = 5
/** Symbols one Edit or MultiEdit can draw a note for. */
export const MAX_SYMBOLS_PER_EDIT = 3
/** Changed lines looked up in the index per call, from the top of the file: a sweeping rewrite is not checked line by line past this. */
const MAX_LINES_CHECKED = 20
/** Symbol rows read per changed line: the symbols whose span covers it, which is as deep as the nesting goes. */
const ENCLOSING_SYMBOL_ROWS = 20
/** Reference rows read for one symbol outside its file; a symbol with more callers than this is reported as having at least that many. */
const CALLER_SCAN_ROWS = 500
/** Index kinds a call site can name: the thing called, or the class built. */
const CALLABLE_KINDS: ReadonlySet<string> = new Set(['function', 'method', 'constructor', 'class'])

/** One recorded call site, with the path already shortened for display. */
export interface CallSite {
  path: string
  line: number
}

/** The callers of a symbol outside the file that defines it. `capped` is set when the scan filled, so `total` is a floor. */
export interface Callers {
  sites: CallSite[]
  total: number
  capped: boolean
}

/** Recorded references to `symbol` in files other than `definingFile`, within the project at `rootDir`. The defining file is excluded in SQL, so its own references never use up the scan. */
export function callersOf(opts: { symbol: string; definingFile: string; rootDir: string; displayRoot?: string | undefined }): Callers {
  const rows = queryRefs({ name: opts.symbol, rootDir: opts.rootDir, excludeFilePath: opts.definingFile, limit: CALLER_SCAN_ROWS })
  // Call sites in files the host denies reading are dropped, as the refs command drops them.
  const scanned = dropDeniedRows(rows, (ref) => ref.filePath)
  const sites: CallSite[] = []
  for (const ref of scanned) {
    const path = toDisplayPath('displayRoot' in opts ? opts.displayRoot : opts.rootDir, ref.filePath)
    const last = sites[sites.length - 1]
    if (last !== undefined && last.path === path && last.line === ref.line) continue
    sites.push({ path, line: ref.line })
  }
  return { sites, total: sites.length, capped: rows.length >= CALLER_SCAN_ROWS }
}

/** The note for one symbol: up to MAX_HINT_CALLERS call sites, the count, and the command that lists them all. */
export function callersMessage(opts: { symbol: string; file: string; callers: Callers }): string {
  const { symbol, file, callers } = opts
  const shown = callers.sites.slice(0, MAX_HINT_CALLERS).map((site) => displaySafePath(site.path) + ':' + site.line)
  const count = callers.total + (callers.capped ? '+' : '')
  const noun = callers.total === 1 && !callers.capped ? 'caller' : 'callers'
  const more = callers.total > shown.length ? ' and others' : ''
  const command = 'token-goat refs ' + quotedArg(file + '::' + symbol) + ' --callers'
  return (
    '`' + symbol + '` has ' + count + ' ' + noun + ' in other files, so a changed signature can break them: ' +
    shown.join(', ') + more + '. List them all with `' + command + '`.'
  )
}

interface EditText {
  oldString: string
  newString: string
  replaceAll: boolean
}

/** Every old/new text pair the call replaces in the one file it names. */
function editsOf(event: HookEvent): EditText[] {
  const input = getToolInput(event)
  const raw: unknown[] = getToolName(event) === 'MultiEdit' ? (Array.isArray(input['edits']) ? input['edits'] : []) : [input]
  const edits: EditText[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const edit = item as Record<string, unknown>
    const oldString = edit['old_string']
    const newString = edit['new_string']
    if (typeof oldString === 'string' && typeof newString === 'string') {
      const replaceAll = edit['replace_all'] === true || edit['replaceAll'] === true
      edits.push({ oldString, newString, replaceAll })
    }
  }
  return edits
}

/** The matches one edit rewrites: the unique match of an Edit, or each match of a replace_all. */
function* matchesOf(fileText: string, edit: EditText, lineStarts: number[]): Generator<{ at: number; span: EditSpan }> {
  const { oldString } = edit
  if (!edit.replaceAll) {
    const span = locateEdit({ fileText, oldString })
    if (span !== null) yield { at: fileText.indexOf(oldString), span }
    return
  }
  if (oldString === '') return
  const covered = oldString.endsWith('\n') ? oldString.slice(0, -1) : oldString
  const extraLines = covered.split('\n').length - 1
  let at = fileText.indexOf(oldString)
  while (at >= 0) {
    const startLine = lineOfOffset(lineStarts, at)
    yield { at, span: { startLine, endLine: startLine + extraLines } }
    at = fileText.indexOf(oldString, at + oldString.length)
  }
}

/** Offsets at which each line of `text` starts, in order. */
function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return starts
}

/** The 1-based line holding `offset`, by binary search over `lineStarts`. */
function lineOfOffset(lineStarts: number[], offset: number): number {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if ((lineStarts[mid] ?? 0) <= offset) low = mid
    else high = mid - 1
  }
  return low + 1
}

function withoutCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** Lines `text` takes up once a single trailing newline is set aside; an empty text still leaves the one line it was spliced into. */
function lineCount(text: string): number {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split('\n').length
}

/** The 1-based lines of the file that its edits rewrite, in order. A line counts as rewritten when the text after the edit carries no line equal to it, so a line the edit only touches the far end of (an `old_string` that starts mid-line) or only moves past is not one, and a CRLF file compares the same as an LF one. */
function changedLines(fileText: string, edits: EditText[], cap: number): number[] {
  const before = fileText.split('\n')
  const lineStarts = lineStartsOf(fileText)
  const changed = new Set<number>()
  for (const edit of edits) {
    const { oldString, newString } = edit
    const newCount = lineCount(newString)
    const own = new Set<number>()
    for (const { at, span } of matchesOf(fileText, edit, lineStarts)) {
      // Only the lines the new text lands on matter, so splice into the one line it starts on, not into the whole file.
      const tailFrom = at + oldString.length
      const lineEnd = fileText.indexOf('\n', tailFrom)
      const spliced = fileText.slice(lineStarts[span.startLine - 1] ?? 0, at) + newString + fileText.slice(tailFrom, lineEnd < 0 ? fileText.length : lineEnd)
      const after = spliced.split('\n')
      const kept = new Set<string>()
      for (let i = 0; i < newCount; i++) kept.add(withoutCr(after[i] ?? ''))
      for (let line = span.startLine; line <= span.endLine; line++) {
        if (!kept.has(withoutCr(before[line - 1] ?? ''))) {
          changed.add(line)
          own.add(line)
        }
      }
      // Matches come in file order, so this edit's lowest `cap` lines are in hand: later ones sort past them.
      if (own.size >= cap) break
    }
  }
  return [...changed].sort((a, b) => a - b)
}

/** The note text for an Edit or MultiEdit that changes a symbol's signature line, or null when there is nothing to say. Marks each symbol it names as shown, so the same symbol in the same file is raised once per session. */
export function editCallersHint(event: HookEvent): string | null {
  if (!loadConfig().hints.edit_callers) return null
  const filePath = getFilePath(event)
  if (filePath === undefined || preToolPathDeclined(event, filePath)) return null
  const edits = editsOf(event)
  if (edits.length === 0) return null
  const fileText = readKnownText(filePath)
  // Callers are counted across the repository, as `refs --callers` does: the nearest ancestor holding a `.git` file or folder (a linked worktree has a file), found by stat with no git process.
  let repoDir: string | undefined
  for (let dir = dirname(filePath), parent = dirname(dir); fileText !== ''; dir = parent, parent = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      repoDir = normalizePath(dir)
      break
    }
    if (parent === dir) break
  }
  const rootDir = fileText === '' ? undefined : (repoDir ?? findProject(dirname(filePath))?.root)
  if (rootDir === undefined || !indexMatchesDisk(filePath)) return null
  const changed = changedLines(fileText, edits, MAX_LINES_CHECKED).slice(0, MAX_LINES_CHECKED)
  if (changed.length === 0) return null

  // Paths are shown relative to the hook folder's own project, as hooks_read_post.ts does, so a file in another repository stays absolute and the refs command runs from where the shell is.
  const displayRoot = findProject(getCwd(event) ?? process.cwd())?.root
  const file = toDisplayPath(displayRoot, normalizePath(filePath))
  const notes: string[] = []
  const keys = new Set<string>()
  for (const line of changed) {
    for (const symbol of querySymbols({ filePath, enclosingLine: line, limit: ENCLOSING_SYMBOL_ROWS })) {
      if (notes.length >= MAX_SYMBOLS_PER_EDIT) break
      if (symbol.lineStart !== line || !CALLABLE_KINDS.has(symbol.kind)) continue
      const name = escapeHintName(symbol.name)
      const key = 'edit_callers:' + symbol.filePath + ':' + symbol.name
      if (name === '' || name !== symbol.name || keys.has(key) || wasHintShown(key)) continue
      if (countSymbols({ name, rootDir }) > 1) continue
      const callers = callersOf({ symbol: name, definingFile: symbol.filePath, rootDir, displayRoot })
      if (callers.total === 0) continue
      notes.push(callersMessage({ symbol: name, file, callers }))
      keys.add(key)
    }
  }
  if (notes.length === 0) return null
  for (const key of keys) markHintShown(key)
  recordStat('edit_callers_hint', 0, 0, undefined, 'symbols=' + notes.length)
  return notes.join(' ')
}

/** The architecture doc whose headings own the paths below, project-root relative. */
export const ARCH_DOC = 'CLAUDE.arch.md'

/** Heading in ARCH_DOC -> source paths (project-root relative) that must read it first. */
export const ARCH_OWNED_PATHS: Readonly<Record<string, readonly string[]>> = {
  'Security Boundaries': [
    'src/disk_cache.ts',
    'src/skill_cache.ts',
    'src/session_store.ts',
    'src/session.ts',
    'src/rewrite_permission.ts',
    'src/windows_system32.ts',
    'src/claude_hidden_rules.ts',
    'src/tool_filters/dispatch.ts',
    'src/mcp_cache.ts',
    'src/hooks_mcp.ts',
    // The component map names secret_redact.ts, not the section; CLAUDE.md routes redaction here.
    'src/secret_redact.ts',
  ],
}

/** The pre-edit pointer for an owned path, or null (fails open); the doc is stat-checked, never read. */
export function archOwnerPointer(event: HookEvent): string | null {
  // A multi-file Codex patch sets file_paths only, so the first path with an owning section decides.
  for (const filePath of getFilePaths(event)) {
    const normalized = filePath.replace(/\\/g, '/')
    for (const [heading, paths] of Object.entries(ARCH_OWNED_PATHS)) {
      const rel = paths.find((candidate) => normalized.endsWith('/' + candidate))
      if (rel === undefined) continue
      if (preToolPathDeclined(event, filePath)) return null
      // findProject not used: it checks every marker at each ancestor per hook call; rootDir strips the suffix.
      const rootDir = normalized.slice(0, normalized.length - rel.length - 1)
      if (!existsSync(join(rootDir, ARCH_DOC))) return null
      const key = 'arch_owner:' + heading
      if (wasHintShown(key)) return null
      markHintShown(key)
      return 'Before changing this file read: token-goat section ' + quotedArg(ARCH_DOC + '::' + heading)
    }
  }
  return null
}
