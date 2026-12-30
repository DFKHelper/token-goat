/** The Write/Edit pre-hook's syntax and content-safety preflight, partial-view guard and sibling-copy advice. Loaded on demand by hooks_write.ts so the hook entry's eager set does not carry them. */

import { fingerprintContent } from './fingerprint.js'
import type { HookEvent } from './hook_registry.js'
import { sessionStateKey } from './hook_registry.js'
import { passOutput, contextOutput, denyOutput, policyDenyOutput, getToolName, getToolInput, getFilePath, getCwd, resolveEventPath } from './hooks_common.js'
import { preToolPathDeclined } from './vscode_path_gate.js'
import { recordStat } from './stats.js'
import { loadConfig } from './config.js'
import { lcsLength, splitLines } from './line_diff.js'
import { canonicalize } from './path_containment.js'
import { displaySafePath, normalizePath } from './paths.js'
import { resolveProjectRoot } from './project.js'
import { armStampForEdit, ownStampVerdict, readShapeOf } from './read_shape.js'
import { dropFileLineRangesIfChanged, getCompactedAt, getFileLineRanges, wasFileFullyReadThisSession, markHintShown, wasHintShown } from './session.js'
import { siblingCandidates, siblingCopyExcluded, siblingCopyMessage } from './sibling_copy.js'
import { isWithinQuietHours } from './util.js'
import { MAX_LINES_FOR_DIFF, inspectFile, readKnownText } from './write_target.js'
import { BLIND_DROP_MIN_LINES, blindDropMessage, countRunLines, findNewElisionLine, findSyntaxError, findWriteSafetyViolation, patchAddedLines, placeholderMessage, placeholdersMessage, unseenRemovedRuns } from './write_guards.js'
import type { SafetyViolation, SyntaxIssue } from './write_guards.js'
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

/** True when this identical text was refused once already: the retry of a prose model-name refusal passes. */
export function mentionRetryPasses(kind: string, target: string, text: string): boolean {
  const key = guardKey(kind, target, text)
  if (wasHintShown(key)) return true
  markHintShown(key)
  return false
}

/** Refuses a subagent's full rewrite of a mostly-unchanged file once per session; an identical retry passes. */
export function rewriteDenyOnce(sessionId: string, filePath: string, newContent: string, oldLineCount: number, unchangedPct: number): HookOutput {
  const key = guardKey('rewrite', sessionId + '\0' + filePath, newContent)
  if (wasHintShown(key)) return passOutput()
  markHintShown(key)
  const pct = Math.round(unchangedPct)
  recordStat('write_rewrite_hint', 0, 0, undefined, 'subagent=deny lines=' + oldLineCount + ' unchanged_pct=' + pct)
  return denyOutput(
    'this Write rewrites an existing ' + oldLineCount + '-line file with about ' + pct + '% of its lines unchanged; ' +
      'send the changed lines with Edit (or token-goat replace) instead; ' +
      'an identical retry passes',
  )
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
  const shape = readShapeOf(sessionStateKey(event), normalized, getCompactedAt())
  if (shape === null || shape === 'fold' || shape === 'truncated') return passOutput()
  // A whole Read is no proof the model still holds the file once the stamp taken then stops matching: the lines another agent added since were never shown. A missing or unreadable stamp keeps the answer the Read alone gave.
  if (wasFileFullyReadThisSession(normalized) && ownStampVerdict(sessionStateKey(event), normalized, getCompactedAt()) !== 'moved') return passOutput()
  dropFileLineRangesIfChanged(normalized)
  const served = getFileLineRanges(normalized)
  if (shape === 'partial' && served.length === 0) return passOutput()
  const runs = unseenRemovedRuns(oldLines, newLines, served)
  if (countRunLines(runs) < BLIND_DROP_MIN_LINES) return passOutput()
  return guardVerdict(guardKey('blind', filePath, newContent), blindDropMessage(filePath, runs), 'kind=blind_drop last_read=' + shape + ' lines=' + countRunLines(runs))
}

/** Before an own Edit of the event's file: note whether our copy of it is current, so the post hook can move the stamp past the edit (read_shape.ts). Best-effort. */
export function armStampForOwnEdit(event: HookEvent): void {
  const filePath = getFilePath(event)
  if (filePath === undefined) return
  armStampForEdit(sessionStateKey(event), normalizePath(filePath), getCompactedAt())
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

function syntaxIssueOutput(filePath: string, issue: SyntaxIssue): HookOutput {
  return denyOutput(
    `Syntax error in ${displaySafePath(filePath)} at line ${issue.line}, column ${issue.column}, token ${JSON.stringify(issue.token)}: ${issue.message}; an identical retry of this write passes`,
  )
}

function safetyViolationOutput(filePath: string, violation: SafetyViolation): HookOutput {
  return policyDenyOutput(
    `Safety violation (${violation.rule}) in ${displaySafePath(filePath)} at line ${violation.line}, column ${violation.column}, token ${JSON.stringify(violation.token)}: ${violation.message}`,
  )
}

export function preWriteContentGuard(filePath: string, content: string): HookOutput {
  const violation = findWriteSafetyViolation(filePath, content, () => readKnownText(filePath))
  if (violation !== null && !(violation.retryPasses === true && mentionRetryPasses('commit-mention', filePath, content))) {
    return safetyViolationOutput(filePath, violation)
  }
  const issue = findSyntaxError(filePath, content)
  return issue === null || alreadyBrokenOnDisk(filePath) ? passOutput() : syntaxIssueOnce(filePath, content, issue)
}

/** A syntax refusal lands once per file and text: an identical retry passes, so no write stays blocked for good. */
function syntaxIssueOnce(filePath: string, content: string, issue: SyntaxIssue): HookOutput {
  const key = guardKey('syntax', filePath, content)
  if (wasHintShown(key)) return passOutput()
  markHintShown(key)
  return syntaxIssueOutput(filePath, issue)
}

/** True only when the file on disk is text that already fails to parse: the edit did not add the error. */
function alreadyBrokenOnDisk(filePath: string): boolean {
  const before = inspectFile(filePath)
  return before.state === 'text' && findSyntaxError(filePath, before.text) !== null
}

type ContentReplacement = {
  oldText: string
  newText: string
  replaceAll: boolean
}

/** The apply_patch text of an edit's input (Codex `command`, Copilot CLI and VS Code `input`), or undefined when the input is any other edit shape. */
function patchTextOf(input: Record<string, unknown>): string | undefined {
  const patch = typeof input['command'] === 'string' ? input['command'] : input['input']
  return typeof patch === 'string' && input['new_string'] === undefined && input['edits'] === undefined && input['replacements'] === undefined ? patch : undefined
}

function preEditContentGuard(event: HookEvent): HookOutput {
  const input = getToolInput(event)
  const patch = patchTextOf(input)
  if (patch !== undefined) {
    // Only the added lines are checked, per file: a key on a removed or an unchanged line is not this patch's to answer for.
    const seen = new Set<string>()
    for (const file of patchAddedLines(patch)) {
      const target = resolveEventPath(event, file.path)
      if (preToolPathDeclined(event, target)) continue
      if (!seen.has(target)) {
        if (seen.size >= MAX_EDIT_FILES_CHECKED) continue
        seen.add(target)
      }
      const violation = findWriteSafetyViolation(target, file.added.join('\n'), () => readKnownText(target))
      if (violation !== null) return safetyViolationOutput(target, violation)
    }
    return passOutput()
  }
  const replacements: Array<{ path: string | undefined; replacement: ContentReplacement }> = []
  if (Array.isArray(input['replacements'])) {
    for (const raw of input['replacements'] as unknown[]) {
      if (raw === null || typeof raw !== 'object') continue
      const edit = raw as Record<string, unknown>
      const namedPath = edit['filePath'] ?? edit['file_path'] ?? edit['path']
      const oldText = edit['old_string'] ?? edit['oldString']
      const newText = edit['new_string'] ?? edit['newString']
      if (typeof oldText !== 'string' || typeof newText !== 'string') continue
      replacements.push({
        path: typeof namedPath === 'string' && namedPath !== '' ? resolveEventPath(event, namedPath) : undefined,
        replacement: { oldText, newText, replaceAll: edit['replace_all'] === true || edit['replaceAll'] === true },
      })
    }
  } else {
    const filePath = getFilePath(event)
    const edits = Array.isArray(input['edits']) ? input['edits'] as unknown[] : [input]
    for (const raw of edits) {
      if (raw === null || typeof raw !== 'object') continue
      const edit = raw as Record<string, unknown>
      const oldText = edit['old_string'] ?? edit['oldString']
      const newText = edit['new_string'] ?? edit['newString']
      if (typeof oldText !== 'string' || typeof newText !== 'string') continue
      replacements.push({
        path: filePath,
        replacement: { oldText, newText, replaceAll: edit['replace_all'] === true || edit['replaceAll'] === true },
      })
    }
  }

  const grouped = new Map<string, ContentReplacement[]>()
  for (const { path, replacement } of replacements) {
    if (path === undefined || preToolPathDeclined(event, path)) continue
    let edits = grouped.get(path)
    if (edits === undefined) {
      if (grouped.size >= MAX_EDIT_FILES_CHECKED) continue
      edits = []
      grouped.set(path, edits)
    }
    edits.push(replacement)
  }

  for (const [filePath, edits] of grouped) {
    let content = readKnownText(filePath)
    let applicable = true
    for (const edit of edits) {
      if (edit.oldText === edit.newText) continue
      let { oldText, newText } = edit
      let index = content.indexOf(oldText)
      // A multi-line old text written with LF names a CRLF file's lines; it is matched, and its new text written, with CRLF so the checked text keeps the file's endings.
      if (index < 0 && content.includes('\r\n') && !oldText.includes('\r') && oldText.includes('\n')) {
        oldText = oldText.replace(/\n/g, '\r\n')
        newText = newText.replace(/\r?\n/g, '\r\n')
        index = content.indexOf(oldText)
      }
      if (index < 0) {
        applicable = false
        break
      }
      if (edit.replaceAll && oldText !== '') {
        content = content.split(oldText).join(newText)
      } else {
        content = content.slice(0, index) + newText + content.slice(index + oldText.length)
      }
    }
    if (!applicable) continue
    const output = preWriteContentGuard(filePath, content)
    if (output.hookType !== 'pass') return output
  }
  return passOutput()
}

/** The placeholder check for an Edit, a MultiEdit (each edit's `new_string`), a Codex `apply_patch` or a VS Code `apply_patch` (the `+` lines of each file it adds or updates; the patch sits under `command` for Codex and `input` for VS Code) and a VS Code `multi_replace_string_in_file` (each of its `replacements`, which name their own file). A line counts only when neither the file now nor the text being replaced holds it. VS Code's `insert_edit_into_file` is left out on purpose: its `code` is written with `// ...existing code...` markers by the tool's own contract. */
export function preEditPlaceholderGuard(event: HookEvent): HookOutput {
  const contentGuard = preEditContentGuard(event)
  if (contentGuard.hookType !== 'pass') return contentGuard
  if (loadConfig().hints.write_blind_drop === 'off') return passOutput()
  const input = getToolInput(event)
  const patch = patchTextOf(input)
  if (patch !== undefined) {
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
