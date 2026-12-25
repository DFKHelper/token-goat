/** post_tool_use / pre_tool_use handlers for the Grep tool. Grep has no other output-side treatment anywhere in the codebase: unlike Read/Bash/WebFetch, a repeated identical Grep just silently re-runs. This records each Grep's match count keyed by (pattern, path, output_mode, glob) so an identical repeat later in the session, once the last known match count meets hints.grep_dedup_min_matches, gets a recall-style advisory instead. */
import { applyHintTracking, uncorrelatedHint } from './hint_stats.js'
import { registerHook, sessionStateKey } from './hook_registry.js'
import type { HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { emitRewrite, makeDedupHintHandlers, passOutput, contextOutput, getCwd, getToolName, getToolInput, extractToolResponseField, OUTPUT_FIRST_TOOL_RESPONSE_KEYS } from './hooks_common.js'
import { leadWithCommand, docNavigation, docSectionHint, quotedArg } from './hint_suggestion_guard.js'
import { hintTarget } from './hint_target.js'
import { detectHarness } from './bridges/registry.js'
import { readHintCrossesRule } from './rewrite_permission.js'
import { recordGrepQuery, getGrepMatchCount, markHintShown, wasHintShown } from './session.js'
import { isRewriteWorthwhile, resolveMinNetSavingsBytes } from './tool_filters/index.js'
import { redactSecrets } from './secret_redact.js'
import { displaySafePath } from './paths.js'
import { recordStat } from './stats.js'
import { detectLanguage } from './parser_types.js'
import { languageHasFlag } from './language_specs.js'
import { loadConfig } from './config.js'

/** Reads a numeric Grep tool-input param (`-A`/`-B`/`-C`/`context`/`head_limit`/`offset`), tolerating a numeric string. Mirrors hooks_read_slice.ts's readIntToolInput. */
function grepIntInput(toolInput: Record<string, unknown>, key: string): number | undefined {
  const value = toolInput[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/** Session-scoped identity for a Grep call: two calls with the same signature searched the same thing the same way. Returns null when there is no pattern to key on. Keys on every param that can change the output: two Greps with the same pattern/path/output_mode/glob but different case-sensitivity, context lines, or head_limit are NOT the same call. */
function grepSignature(toolInput: Record<string, unknown>): string | null {
  const pattern = toolInput['pattern']
  if (typeof pattern !== 'string' || pattern === '') return null
  const path = typeof toolInput['path'] === 'string' ? toolInput['path'] : ''
  const outputMode = typeof toolInput['output_mode'] === 'string' ? toolInput['output_mode'] : 'files_with_matches'
  const glob = typeof toolInput['glob'] === 'string' ? toolInput['glob'] : ''
  const type = typeof toolInput['type'] === 'string' ? toolInput['type'] : ''
  const caseInsensitive = toolInput['-i'] === true
  const onlyMatching = toolInput['-o'] === true
  const multiline = toolInput['multiline'] === true
  const lineNumbers = toolInput['-n'] !== false
  const contextA = grepIntInput(toolInput, '-A')
  const contextB = grepIntInput(toolInput, '-B')
  const contextC = grepIntInput(toolInput, '-C') ?? grepIntInput(toolInput, 'context')
  const headLimit = grepIntInput(toolInput, 'head_limit')
  const offset = grepIntInput(toolInput, 'offset')
  return JSON.stringify([
    pattern, path, outputMode, glob, type, caseInsensitive, onlyMatching, multiline,
    lineNumbers, contextA, contextB, contextC, headLimit, offset,
  ])
}

const { post: dedupPostHandler, pre: preGrepDedupHandler } = makeDedupHintHandlers({
  toolName: 'Grep',
  buildSignature: grepSignature,
  recordQuery: recordGrepQuery,
  getMatchCount: getGrepMatchCount,
  minMatchesConfigKey: 'grep_dedup_min_matches',
  statName: 'grep_dedup_hint',
  scopeKey: sessionStateKey,
})

/** Strict `path:lineNo:` match-line shape required of every non-empty line before content-mode folding is attempted. One line failing this bails the whole rewrite (guard 5). */
const CONTENT_LINE_RE = /^(.+?):(\d+):(.*)$/s

/** Lossless re-layout of Grep `content`-mode output: groups consecutive-in-source match lines under a single `path:` header instead of repeating the path on every line, e.g. `src/a.ts:12:x` + `src/a.ts:40:y` -> `src/a.ts` + `  12: x` + `  40: y`. Every matched line and line number survives verbatim -- this only removes the repeated path prefix, never a match. Bails to the redacted text (passOutput() unchanged when redaction changed nothing) if any of the mandatory safety guards fails (see module docs / task spec): non-`content` output_mode, `multiline`, any context flag (`-A`/`-B`/`-C`/`context`), `-n: false`, an unparseable line, fewer than 2 lines sharing a file, or the net-benefit floor. */
function foldGrepContentHandler(event: HookEvent): HookOutput {
  try {
    if (getToolName(event) !== 'Grep') return passOutput()

    // Redact at the point the match text arrives, not beside the return that emits it. The fold below replaces the tool's own result with text this handler composes, and every sibling handler that rewrites (bashoutput, taskoutput, mcp, websearch, fetch, agent) already redacts what it composes -- a lone exception here is one a future reader would trust or copy. Placing it at the entry rather than next to the single `rewriteOutput` is the whole lesson of this defect class: a second emit branch added later inherits the redaction for free, whereas one attached to a branch is exactly how the same bug has now shipped seven times. Measured at ~19 us/KB, linear -- 0.4-1.6 ms on realistic grep output, against the ~250 ms of process startup a hook invocation already pays.
    const rawText = extractToolResponseField(event.raw, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)
    if (!rawText) return passOutput()
    const text = redactSecrets(rawText).text
    // Every branch that does not fold sends the redacted text instead, and only when redaction changed it: text without a secret is never rewritten. Context flags (-A/-B/-C), multiline and missing line numbers all reach the model through these branches, so a secret in their output was previously delivered raw.
    const passRedacted = (): HookOutput => (text === rawText ? passOutput() : emitRewrite(text, 'grep'))
    const toolInput = getToolInput(event)
    if (toolInput['output_mode'] !== 'content') return passRedacted()
    if (toolInput['multiline'] === true) return passRedacted()
    if (toolInput['-A'] !== undefined || toolInput['-B'] !== undefined || toolInput['-C'] !== undefined || toolInput['context'] !== undefined) {
      return passRedacted()
    }
    if (toolInput['-n'] === false) return passRedacted()

    const rawLines = text.split(/\r\n|\r|\n/)
    const parsed: Array<{ file: string; lineNo: string; rest: string }> = []
    for (const line of rawLines) {
      if (line.trim() === '') continue
      const m = CONTENT_LINE_RE.exec(line)
      if (!m) return passRedacted()
      parsed.push({ file: m[1]!, lineNo: m[2]!, rest: m[3]! })
    }
    if (parsed.length === 0) return passRedacted()

    // Group by file, preserving first-appearance order (never sorted).
    const order: string[] = []
    const groups = new Map<string, Array<{ lineNo: string; rest: string }>>()
    for (const p of parsed) {
      let group = groups.get(p.file)
      if (group === undefined) {
        group = []
        groups.set(p.file, group)
        order.push(p.file)
      }
      group.push({ lineNo: p.lineNo, rest: p.rest })
    }

    const hasSharedFile = order.some((f) => groups.get(f)!.length >= 2)
    if (!hasSharedFile) return passRedacted()

    const foldedLines: string[] = []
    for (const f of order) {
      foldedLines.push(f)
      for (const { lineNo, rest } of groups.get(f)!) {
        foldedLines.push(`  ${lineNo}: ${rest}`)
      }
    }
    const rewritten = foldedLines.join('\n')

    const originalBytes = Buffer.byteLength(text, 'utf-8')
    const rewrittenBytes = Buffer.byteLength(rewritten, 'utf-8')
    if (
      !isRewriteWorthwhile({
        originalBytes,
        rewrittenBytes,
        noticeBytes: 0,
        minNetSavingsBytes: resolveMinNetSavingsBytes(),
      })
    ) {
      return passRedacted()
    }

    // The redaction itself belongs at the entry point above, so a later branch inherits it. The COUNT belongs here, because whether a redaction actually protected anything is branch- dependent in a way the redaction is not: on a `pass` the harness's own raw output is what reaches the model, so crediting a redaction there would report a protection that did not apply to what was actually shown. Only the emitting branches send redacted text, and each books its own count through emitRewrite. emitRewrite counts the placeholders in the emitted text rather than reusing `redacted.count`, which is the honest number when a rewrite drops lines.
    return emitRewrite(rewritten, 'grep', { kind: 'grep:fold', originalBytes })
  } catch {
    return passOutput()
  }
}

/** Exported for reuse by bash_structural_index.ts, which needs the identical doc-heading test for the Bash-path structural rewrite (see that module's doc comment). */
export const DOC_EXT_RE = /\.(?:md|mdx|rst|txt)$/i

export const STRUCTURAL_DOC_PATTERN_RE = /^(?:\^)?#+\s*/
const STRUCTURAL_SOURCE_PATTERN_RE = /^(?:\^|\s)*(?:def|class|function|async\s+def|async\s+function|export\s+(?:default\s+)?(?:class|function|interface|type|const|enum)|func|fn|struct|interface|impl|type)\b/i

export interface GrepStructuralSearchResult {
  filePath: string
  isDoc: boolean
  isSource: boolean
}

/** Extracts target file and pattern classification from a Grep call targeting a single file with structural symbol/heading patterns. */
export function extractGrepStructuralSearch(toolInput: Record<string, unknown>): GrepStructuralSearchResult | null {
  const pattern = typeof toolInput['pattern'] === 'string' ? toolInput['pattern'].trim() : ''
  if (!pattern) return null

  let rawPath: string | null = null
  if (typeof toolInput['path'] === 'string' && toolInput['path'].trim() !== '') {
    rawPath = toolInput['path'].trim()
  } else if (typeof toolInput['paths'] === 'string' && toolInput['paths'].trim() !== '') {
    rawPath = toolInput['paths'].trim()
  } else if (Array.isArray(toolInput['paths']) && toolInput['paths'].length === 1 && typeof toolInput['paths'][0] === 'string') {
    rawPath = toolInput['paths'][0].trim()
  }

  if (!rawPath) return null
  if (/[*?[{]/.test(rawPath)) return null

  if (DOC_EXT_RE.test(rawPath) && STRUCTURAL_DOC_PATTERN_RE.test(pattern)) {
    return { filePath: rawPath, isDoc: true, isSource: false }
  }

  if (languageHasFlag(detectLanguage(rawPath), 'grepSource') && STRUCTURAL_SOURCE_PATTERN_RE.test(pattern)) {
    return { filePath: rawPath, isDoc: false, isSource: true }
  }

  return null
}

/** pre_tool_use handler for the Grep tool. Checks for single-file structural searches (e.g. def/class in Python, headings in Markdown) to advise surgical token-goat outline/skeleton/section commands instead of dumping large match outputs, and falls back to duplicate-search deduplication advice. */
function preGrepHandler(event: HookEvent): HookOutput {
  try {
    if (getToolName(event) !== 'Grep') return passOutput()
    const toolInput = getToolInput(event)
    const structSearch = extractGrepStructuralSearch(toolInput)
    // A .txt file has no headings for `section` and no extractor for `outline`, so a doc search there gets no structural hint rather than one naming a command that exits 1.
    if (structSearch !== null && (!structSearch.isDoc || docNavigation(structSearch.filePath).section)) {
      // The hint's command reads the file itself, so on a path a deny or ask rule covers it would lead around the rule.
      if (readHintCrossesRule(detectHarness(), getCwd(event) ?? process.cwd(), [structSearch.filePath])) return passOutput()
      recordStat('session_hint', 0, 0)
      // The Grep tool's `path` argument, so a repository chose it, and the hint below goes out on the context channel, which unlike the deny channel neither fences its payload nor escapes the markers token-goat speaks in. Not reachable today: extractGrepStructuralSearch refuses any path containing a `[`, which every spoken marker needs, though it refuses it as a glob character rather than for this reason. This is the layer that survives that check being relaxed, and it is the identity function on any path without a marker or a control character in it.
      const { isDoc } = structSearch
      const filePath = displaySafePath(structSearch.filePath)
      const target = hintTarget(structSearch.filePath, isDoc ? 'section' : 'symbol', { cwd: getCwd(event) ?? process.cwd(), event, pattern: String(toolInput['pattern'] ?? '') })
      const hint = isDoc
        ? docSectionHint(filePath, target.name, 'Scanning a document for headings loads large match output.')
        : target.real
          ? leadWithCommand('token-goat read ' + quotedArg(filePath + '::' + target.name), 'to inspect one symbol, or `token-goat skeleton ' + quotedArg(filePath) + '` to see the file structure', 'Scanning a source file for symbols loads large match output.')
          : leadWithCommand('token-goat skeleton ' + quotedArg(filePath), 'to see the file structure, or `token-goat read ' + quotedArg(filePath + '::SymbolName') + '` to inspect a specific symbol', 'Scanning a source file for symbols loads large match output.')
      return contextOutput(hint)
    }
    return applyHintTracking(event, preGrepDedupHandler(event), uncorrelatedHint('grep_dedup_hint'))
  } catch {
    return passOutput()
  }
}

/** pre_tool_use handler that, with hints.inline_symbol_body on, answers a plain single-file declaration Grep (`def foo(`, `class Foo:`; no -i, context, head_limit, glob, type or non-content output_mode) with the one symbol it names, inlined in a deny. Registered ahead of preGrepHandler so the ordinary hint is the fallback for every case it declines. A file's symbol is answered once per session: the repeat gets the ordinary hint, so the agent is never refused twice for the same Grep. */
async function inlineSymbolGrepHandler(event: HookEvent): Promise<HookOutput> {
  try {
    if (getToolName(event) !== 'Grep' || !loadConfig().hints.inline_symbol_body) return passOutput()
    // Loaded on demand: the answer code is only reached with the opt-in setting on, so it stays out of the hook's eager chunk set.
    const { declaredNameOf, inlineAnswerDeny, inlineAnswerKey, inlineGrepPath, inlineSymbolAnswer, isPlainGrep } = await import('./inline_symbol_answer.js')
    const toolInput = getToolInput(event)
    if (!isPlainGrep(toolInput)) return passOutput()
    const grepPath = inlineGrepPath(toolInput)
    if (grepPath === undefined) return passOutput()
    const cwd = getCwd(event) ?? process.cwd()
    const harness = detectHarness()
    if (readHintCrossesRule(harness, cwd, [grepPath ?? cwd])) return passOutput()
    const pattern = String(toolInput['pattern'] ?? '')
    const structSearch = grepPath === null ? null : extractGrepStructuralSearch(toolInput)
    const name = declaredNameOf(pattern)
    if (structSearch !== null && structSearch.isSource && name !== null) {
      // The ordinary hint's own pick must be this name, so the two paths never disagree about the target.
      const target = hintTarget(structSearch.filePath, 'symbol', { cwd, event, pattern })
      if (!target.real || target.name !== name) return passOutput()
    }
    const decision = await inlineSymbolAnswer({ enabled: true, pattern, grepPath, cwd, event, isBarred: (abs) => readHintCrossesRule(harness, cwd, [abs]) })
    if (!('inline' in decision)) return passOutput()
    const key = inlineAnswerKey(decision.file, decision.symbol)
    if (wasHintShown(key)) return passOutput()
    markHintShown(key)
    recordStat('inline_symbol_body_deny', 0, 0)
    return inlineAnswerDeny(decision)
  } catch {
    return passOutput()
  }
}

/** Combines the dedup-count recorder (unconditional side effect, always passes) with the content-mode path-folding rewrite above: the fold's rewrite wins when it fires, otherwise this falls back to whatever the dedup handler returned (always `pass`). */
function postGrepHandler(event: HookEvent): HookOutput {
  const dedupResult = dedupPostHandler(event)
  const foldResult = foldGrepContentHandler(event)
  if (foldResult.hookType === 'rewriteOutput') return foldResult
  return dedupResult
}

export { inlineSymbolGrepHandler, postGrepHandler, preGrepHandler, preGrepDedupHandler }

// Registered after hooks_read.ts's preReadHandler (see relay.ts import order) so a correctness-relevant deny there (node_modules, oversized file) always takes priority over this purely advisory recall hint.
registerHook('pre_tool_use', inlineSymbolGrepHandler, { toolName: 'Grep' })
registerHook('pre_tool_use', preGrepHandler, { toolName: 'Grep' })
registerHook('post_tool_use', postGrepHandler, { toolName: 'Grep' })
