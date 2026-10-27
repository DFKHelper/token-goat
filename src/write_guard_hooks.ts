/** The checks behind the Write/Edit pre-hook's partial-view guard, sibling-copy advice and pre-edit callers note, with the session and config reads they need. Loaded on demand by hooks_write.ts so the hook entry's eager set does not carry them. */

import { dirname } from 'node:path'
import { fingerprintContent } from './fingerprint.js'
import type { HookEvent } from './hook_registry.js'
import { sessionStateKey } from './hook_registry.js'
import { passOutput, contextOutput, denyOutput, getToolName, getToolInput, getFilePath, getCwd, resolveEventPath } from './hooks_common.js'
import { preToolPathDeclined } from './vscode_path_gate.js'
import { recordStat } from './stats.js'
import { loadConfig } from './config.js'
import { lcsLength, splitLines } from './line_diff.js'
import { escapeHintName } from './hint_target.js'
import { quotedArg } from './hint_suggestion_guard.js'
import { indexMatchesDisk } from './index_freshness.js'
import { countSymbols, queryRefs, querySymbols } from './index_reader.js'
import { displaySafePath, toDisplayPath } from './paths.js'
import { findProject } from './project.js'
import { canonicalize } from './path_containment.js'
import { normalizePath } from './paths.js'
import { resolveProjectRoot } from './project.js'
import { readShapeOf } from './read_shape.js'
import { dropFileLineRangesIfChanged, getFileLineRanges, wasFileFullyReadThisSession, markHintShown, wasHintShown } from './session.js'
import { siblingCandidates, siblingCopyExcluded, siblingCopyMessage } from './sibling_copy.js'
import { isWithinQuietHours } from './util.js'
import { MAX_LINES_FOR_DIFF, locateEdit, readKnownText } from './write_target.js'
import { BLIND_DROP_MIN_LINES, blindDropMessage, countRunLines, findNewElisionLine, patchAddedLines, placeholderMessage, placeholdersMessage, unseenRemovedRuns } from './write_guards.js'
import type { HookOutput } from './types.js'

/** The verdict for a flagged call, shared by both checks: `hints.write_blind_drop` picks deny, note or silence, quiet hours silence only the note (a refusal stays in force, as every other deny here does), and a call already flagged once under `key` passes, so repeating the identical call is the way through. Books the stat only when the verdict is actually delivered. */
function guardVerdict(key: string, message: string, detail: string): HookOutput {
  const hints = loadConfig().hints
  const policy = hints.write_blind_drop
  if (policy === 'off' || wasHintShown(key)) return passOutput()
  if (policy === 'warn' && isWithinQuietHours(hints.quiet_hours)) return passOutput()
  markHintShown(key)
  recordStat('write_blind_drop', 0, 0, undefined, detail)
  return policy === 'deny' ? denyOutput(message) : contextOutput(message)
}

function guardKey(kind: string, file: string, text: string): string {
  return 'write_blind_drop:' + kind + ':' + fingerprintContent(file + '\0' + text)
}

/** Flag a placeholder line in `newText` that `knownText` (the file as it is now) does not already hold. Flagged once per file and text: a verbatim repeat of the same call passes, a different text carrying the same marker is flagged again. */
export function placeholderGuard(event: HookEvent, filePath: string, newText: string, knownText: string | (() => string)): HookOutput {
  if (loadConfig().hints.write_blind_drop === 'off') return passOutput()
  const line = findNewElisionLine(newText, knownText)
  if (line === null) return passOutput()
  return guardVerdict(guardKey('placeholder', filePath, newText), placeholderMessage(line), 'kind=placeholder tool=' + (getToolName(event) ?? 'unknown'))
}

/** Flag a whole-file Write that removes at least {@link BLIND_DROP_MIN_LINES} lines the session never read. Only the last Read's shape and the served ranges the session keeps can say what was seen, so it speaks only when both agree the file was read in part: a file never Read here, one read whole since the last compaction, and a `fold` or `truncated` Read (whose shown lines cannot be placed) all pass, as does a partial Read whose ranges an Edit has since dropped. */
export function blindDropGuard(event: HookEvent, filePath: string, newContent: string, oldLines: string[], newLines: string[]): HookOutput {
  if (loadConfig().hints.write_blind_drop === 'off') return passOutput()
  const normalized = normalizePath(filePath)
  const shape = readShapeOf(sessionStateKey(event), normalized)
  if (shape === null || shape === 'fold' || shape === 'truncated') return passOutput()
  if (wasFileFullyReadThisSession(normalized)) return passOutput()
  dropFileLineRangesIfChanged(normalized)
  const served = getFileLineRanges(normalized)
  if (shape === 'partial' && served.length === 0) return passOutput()
  const runs = unseenRemovedRuns(oldLines, newLines, served)
  if (countRunLines(runs) < BLIND_DROP_MIN_LINES) return passOutput()
  return guardVerdict(guardKey('blind', filePath, newContent), blindDropMessage(filePath, runs), 'kind=blind_drop last_read=' + shape + ' lines=' + countRunLines(runs))
}

/** Advice for a Write that creates a new file named like a copy of an existing sibling (`solver_v2.py` beside `solver.py`) and repeats at least `hints.write_rewrite_unchanged_pct` of its lines: edit the original instead. Advice only, once per original per session; the sibling must have at least `hints.write_rewrite_min_lines` lines and both files stay under the diff caps. */
export function siblingCopyGuard(event: HookEvent, filePath: string, newContent: string): HookOutput {
  const cfg = loadConfig().hints
  if (!cfg.write_sibling_copy) return passOutput()
  const candidates = siblingCandidates(filePath)
  if (candidates.length === 0) return passOutput()
  const cwd = getCwd(event)
  if (siblingCopyExcluded(canonicalize(filePath, cwd), cfg.write_sibling_copy_allow, cwd === undefined ? null : resolveProjectRoot({ project: cwd }))) return passOutput()
  const newLines = splitLines(newContent)
  if (newLines.length > MAX_LINES_FOR_DIFF) return passOutput()
  for (const original of candidates) {
    const oldLines = splitLines(readKnownText(original))
    if (oldLines.length < cfg.write_rewrite_min_lines || oldLines.length > MAX_LINES_FOR_DIFF) continue
    const unchangedPct = (lcsLength(oldLines, newLines) / oldLines.length) * 100
    if (unchangedPct < cfg.write_rewrite_unchanged_pct) continue
    const key = 'write_sibling_copy:' + fingerprintContent(original)
    if (wasHintShown(key)) return passOutput()
    markHintShown(key)
    const shownPct = Math.round(unchangedPct)
    recordStat('write_sibling_copy', 0, 0, undefined, 'unchanged_pct=' + shownPct)
    return contextOutput(siblingCopyMessage(original, unchangedPct))
  }
  return passOutput()
}

/** The most distinct files a multi-edit call is read against for placeholders; entries past the cap on further files are left unchecked, so a hostile list cannot make the hook read without bound. */
const MAX_EDIT_FILES_CHECKED = 20

/** The placeholder check for an Edit, a MultiEdit (each edit's `new_string`), a Codex `apply_patch` or a VS Code `apply_patch` (the `+` lines of each file it adds or updates; the patch sits under `command` for Codex and `input` for VS Code) and a VS Code `multi_replace_string_in_file` (each of its `replacements`, which name their own file). A line counts only when neither the file now nor the text being replaced holds it. VS Code's `insert_edit_into_file` is left out on purpose: its `code` is written with `// ...existing code...` markers by the tool's own contract. */
export function preEditPlaceholderGuard(event: HookEvent): HookOutput {
  if (loadConfig().hints.write_blind_drop === 'off') return passOutput()
  const input = getToolInput(event)
  const patch = typeof input['command'] === 'string' ? input['command'] : input['input']
  if (typeof patch === 'string' && input['new_string'] === undefined && input['edits'] === undefined && input['replacements'] === undefined) {
    for (const file of patchAddedLines(patch)) {
      const target = resolveEventPath(event, file.path)
      if (preToolPathDeclined(event, target)) continue
      const verdict = placeholderGuard(event, target, file.added.join('\n'), () => readKnownText(target))
      if (verdict.hookType !== 'pass') return verdict
    }
    return passOutput()
  }
  const known = new Map<string, string>()
  const fileText = (path: string): string => {
    let text = known.get(path)
    if (text === undefined) known.set(path, (text = readKnownText(path)))
    return text
  }
  const edits: Array<{ path: string | undefined; raw: unknown }> = []
  if (Array.isArray(input['replacements'])) {
    for (const raw of input['replacements'] as unknown[]) {
      const named = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>)['filePath'] : undefined
      edits.push({ path: typeof named === 'string' && named !== '' ? resolveEventPath(event, named) : undefined, raw })
    }
  } else {
    const filePath = getFilePath(event)
    for (const raw of Array.isArray(input['edits']) ? (input['edits'] as unknown[]) : [input]) edits.push({ path: filePath, raw })
  }
  const flagged: Array<{ line: string; key: string }> = []
  const examined = new Set<string>()
  for (const { path, raw } of edits) {
    if (path === undefined || raw === null || typeof raw !== 'object' || preToolPathDeclined(event, path)) continue
    const edit = raw as Record<string, unknown>
    const newString = edit['new_string'] ?? edit['newString']
    if (typeof newString !== 'string') continue
    if (!examined.has(path)) {
      if (examined.size >= MAX_EDIT_FILES_CHECKED) continue
      examined.add(path)
    }
    const oldString = edit['old_string'] ?? edit['oldString']
    const replaced = typeof oldString === 'string' ? oldString : ''
    const line = findNewElisionLine(newString, () => fileText(path) + '\n' + replaced)
    const key = guardKey('placeholder', path, newString)
    if (line !== null && !wasHintShown(key)) flagged.push({ line, key })
  }
  if (flagged.length === 0) return passOutput()
  const verdict = guardVerdict(flagged[0]!.key, placeholdersMessage(flagged.map((f) => f.line)), 'kind=placeholder tool=' + (getToolName(event) ?? 'unknown') + ' entries=' + flagged.length)
  if (verdict.hookType !== 'pass') for (const { key } of flagged) markHintShown(key)
  return verdict
}

/** Call sites named in the note; the refs command lists the rest. */
export const MAX_HINT_CALLERS = 5
/** Symbols one Edit or MultiEdit can draw a note for. */
export const MAX_SYMBOLS_PER_EDIT = 3
/** Symbol rows read for the edited file: enough for a large source file, bounded so a generated one costs one query. */
const SYMBOL_ROWS_PER_FILE = 5000
/** Reference rows read for one symbol; a symbol with more callers than this is reported as having at least that many outside its file. */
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

/** Recorded references to `symbol` in files other than `definingFile`, within the project at `rootDir`. The refs query filters by the call-site file, so the defining file is dropped here rather than in SQL. */
export function callersOf(opts: { symbol: string; definingFile: string; rootDir: string }): Callers {
  const scanned = queryRefs({ name: opts.symbol, rootDir: opts.rootDir, limit: CALLER_SCAN_ROWS })
  const outside = scanned.filter((ref) => ref.filePath !== opts.definingFile)
  const sites: CallSite[] = []
  for (const ref of outside) {
    const path = toDisplayPath(opts.rootDir, ref.filePath)
    const last = sites[sites.length - 1]
    if (last !== undefined && last.path === path && last.line === ref.line) continue
    sites.push({ path, line: ref.line })
  }
  return { sites, total: sites.length, capped: scanned.length >= CALLER_SCAN_ROWS }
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

/** Every old/new text pair the call replaces in the one file it names. */
function editsOf(event: HookEvent): Array<{ oldString: string; newString: string }> {
  const input = getToolInput(event)
  const raw: unknown[] = getToolName(event) === 'MultiEdit' ? (Array.isArray(input['edits']) ? input['edits'] : []) : [input]
  const edits: Array<{ oldString: string; newString: string }> = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const edit = item as Record<string, unknown>
    const oldString = edit['old_string']
    const newString = edit['new_string']
    if (typeof oldString === 'string' && typeof newString === 'string') edits.push({ oldString, newString })
  }
  return edits
}

/** The 1-based lines inside an edit's span that its new text does not carry verbatim, so a line the edit rewrites and not one it only moves past. */
function changedLines(fileText: string, edits: ReturnType<typeof editsOf>): Set<number> {
  const lines = fileText.split('\n')
  const changed = new Set<number>()
  for (const { oldString, newString } of edits) {
    const span = locateEdit({ fileText, oldString })
    if (span === null) continue
    const kept = new Set(newString.split('\n'))
    for (let line = span.startLine; line <= span.endLine; line++) if (!kept.has(lines[line - 1] ?? '')) changed.add(line)
  }
  return changed
}

/** The note text for an Edit or MultiEdit that changes a symbol's signature line, or null when there is nothing to say. Marks each symbol it names as shown, so the same symbol in the same file is raised once per session. */
export function editCallersHint(event: HookEvent): string | null {
  if (!loadConfig().hints.edit_callers) return null
  const filePath = getFilePath(event)
  if (filePath === undefined || preToolPathDeclined(event, filePath)) return null
  const edits = editsOf(event)
  if (edits.length === 0) return null
  const fileText = readKnownText(filePath)
  const rootDir = fileText === '' ? undefined : findProject(dirname(filePath))?.root
  if (rootDir === undefined || !indexMatchesDisk(filePath)) return null
  const changed = changedLines(fileText, edits)
  if (changed.size === 0) return null

  const file = toDisplayPath(rootDir, filePath)
  const notes: string[] = []
  const keys: string[] = []
  for (const symbol of querySymbols({ filePath, limit: SYMBOL_ROWS_PER_FILE })) {
    if (notes.length >= MAX_SYMBOLS_PER_EDIT) break
    if (!CALLABLE_KINDS.has(symbol.kind) || !changed.has(symbol.lineStart)) continue
    const name = escapeHintName(symbol.name)
    const key = 'edit_callers:' + filePath + ':' + symbol.name
    if (name === '' || name !== symbol.name || wasHintShown(key)) continue
    if (countSymbols({ name, rootDir }) > 1) continue
    const callers = callersOf({ symbol: name, definingFile: symbol.filePath, rootDir })
    if (callers.total === 0) continue
    notes.push(callersMessage({ symbol: name, file, callers }))
    keys.push(key)
  }
  if (notes.length === 0) return null
  for (const key of keys) markHintShown(key)
  recordStat('edit_callers_hint', 0, 0, undefined, 'symbols=' + notes.length)
  return notes.join(' ')
}
