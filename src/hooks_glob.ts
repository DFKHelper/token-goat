/** post_tool_use / pre_tool_use handlers for the Glob tool. Investigated two compression angles for feature-queue #301 before building anything: (a) Session-scoped dedup/hint, mirroring hooks_grep.ts's grep_dedup_hint: like Grep, Glob has zero existing output-side treatment anywhere in the codebase (confirmed via `rg "toolName: 'Glob'" src/*.ts` before this file existed -- zero hits), so a repeated identical Glob pattern+path just silently re-runs and re-returns the same path list, exactly the gap Grep already closes. This is a direct, low-risk mirror of a pattern already proven in hooks_grep.ts. (b) Structural compression of the raw path list itself (group by common directory prefix instead of a flat list), gated on overflow_guard.ts's `trimToBudget`/`capJsonRows` being genuinely inadequate for Glob's shape. Investigation finding: overflow_guard.ts is NOT wired to any raw tool_response reaching the model at all -- its only two callers (read_commands.ts and dep_docs.ts) cap token-goat's own CLI-command output, never a harness tool's raw result. Grep's raw tool_response goes over the wire uncapped today (the same gap Glob has), and hooks_grep.ts deliberately does not add capping for it either -- it only dedups. So the honest comparison isn't "flat truncation is inadequate for Glob's shape" (there is no flat truncation in play to begin with for either tool's raw output); it's "would a *new* compression mechanism, applied only to Glob and not to Grep or any other uncapped raw tool output, be scoped correctly here." It would not: adding path-list grouping here means one tool gets bespoke result-shape compression while every structurally similar tool (Grep's `files_with_matches` mode returns an equally flat, equally directory-clustered file list) does not, which is exactly the kind of one-off, uncoordinated abstraction CLAUDE.md's "no premature abstraction" rule warns against. If raw-tool-response capping is wanted, it belongs as a generic post_tool_use mechanism applied uniformly (a separate, larger design decision, out of scope for #301), not smuggled in as a Glob-only special case. Decision at the time: (a) only. Revisited since: Grep's content-mode output now has a structural rewrite of its own (hooks_grep.ts foldGrepContentHandler, stat kind `grep:fold`), and the rewrite helper `emitRewrite` is the one place a host that drops result rewrites is handled, so a Glob fold is no longer a bespoke mechanism. postGlobHandler therefore also folds a large result (see foldLargeGlobResult below and glob_fold.ts), still gated by the same net-saving floor as the Grep fold. */
import { applyHintTracking, uncorrelatedHint } from './hint_stats.js'
import { registerHook, sessionStateKey } from './hook_registry.js'
import type { HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { contextOutput, dropsResultRewrite, emitRewrite, passOutput, getCwd, getToolInput, getToolName, makeDedupHintHandlers } from './hooks_common.js'
import { detectHarness } from './bridges/registry.js'
import { storeBashOutputResultSync } from './bash_output_cache.js'
import { GLOB_FOLD_MIN_BYTES, foldGlobPaths, globPathsOf } from './glob_fold.js'
import { UNTRUSTED_TOOL_TAG } from './injection_scan.js'
import { redactSecrets } from './secret_redact.js'
import { isRewriteWorthwhile, resolveMinNetSavingsBytes } from './tool_filters/index.js'
import { fenceUntrusted } from './untrusted_fence.js'
import { normalizePath } from './paths.js'
import { foldPath } from './path_containment.js'
import { recordGlobQuery, getGlobMatchCount } from './session.js'
import { recordStat } from './stats.js'
import { echoedValue } from './hint_suggestion_guard.js'

/** Whether `target` names the same directory as `cwd`, the absolute form Claude Code sends for a whole-project Glob. Compared as spelled (no disk access), folded on case-insensitive filesystems. */
function isSameDirAsCwd(target: string, cwd: string): boolean {
  const norm = (p: string): string => foldPath(normalizePath(p).replace(/\/+$/, ''))
  return norm(target) === norm(cwd)
}

/** Returns true if pattern is a broad catch-all glob on a root or unscoped directory (e.g. wildcards on empty, dot, top-level roots, or an absolute path equal to the event's `cwd`). */
export function isBroadCatchAllGlob(pattern: string, pathArg?: string, cwd?: string): boolean {
  const p = pattern.trim()
  const isBroad = p === '*' || p === '**/*' || p === '**' || p === '*.*' || p === '**/*.*' || p === '**/*.**'
  if (!isBroad) return false
  const target = (pathArg ?? '').trim().replace(/[\\/]+$/, '')
  if (target === '' || target === '.' || target === './' || target === '.\\' || (!target.includes('/') && !target.includes('\\'))) return true
  return cwd !== undefined && isSameDirAsCwd(target, cwd)
}

/** Session-scoped identity for a Glob call: two calls with the same signature searched the same thing the same way. Returns null when there is no pattern to key on. Glob's tool_input has only `pattern` and optional `path` (no output_mode/glob/type/case-sensitivity knobs like Grep has -- confirmed against the tool's own schema), so those two fields are the whole signature. */
function globSignature(toolInput: Record<string, unknown>): string | null {
  const pattern = toolInput['pattern']
  if (typeof pattern !== 'string' || pattern === '') return null
  const path = typeof toolInput['path'] === 'string' ? toolInput['path'] : ''
  return JSON.stringify([pattern, path])
}

const { post: recordGlobResult, pre: preGlobDedupHandler } = makeDedupHintHandlers({
  toolName: 'Glob',
  buildSignature: globSignature,
  recordQuery: recordGlobQuery,
  getMatchCount: getGlobMatchCount,
  minMatchesConfigKey: 'glob_dedup_min_matches',
  statName: 'glob_dedup_hint',
  scopeKey: sessionStateKey,
})

/** Stands in for the recall id while the fold is sized, so the worthwhile gate runs before anything is stored. Same width as a real bash-output cache id. */
const SIZING_RECALL_ID = '0'.repeat(16)

/** Folds a large Glob result to a head, counts and recall command; null leaves it as delivered. */
function foldLargeGlobResult(event: HookEvent): HookOutput | null {
  if (getToolName(event) !== 'Glob' || dropsResultRewrite()) return null
  const found = globPathsOf(event.raw)
  if (found === null) return null
  // The floor is judged on the paths as the harness delivered them, before redaction.
  const originalBytes = Buffer.byteLength(found.join('\n'), 'utf-8')
  if (originalBytes < GLOB_FOLD_MIN_BYTES) return null
  // Redacted where the paths arrive, as the Grep fold does, so what is stored for recall and what is emitted both come from the redacted copy.
  const paths = found.map((p) => redactSecrets(p).text)
  const full = paths.join('\n')
  const sizingFold = foldGlobPaths(paths, SIZING_RECALL_ID)
  // The head paths are bytes whoever created those files chose, so they sit inside the fence while token-goat's notice and recall pointer stay outside it; the fence does not depend on the recall id, so one copy serves the sizing pass and the emitted body.
  const fencedCounts = fenceUntrusted(sizingFold.counts, UNTRUSTED_TOOL_TAG)
  const fencedHead = fenceUntrusted(sizingFold.head.join('\n'), UNTRUSTED_TOOL_TAG)
  const sizing = Buffer.byteLength([sizingFold.notice, fencedCounts, fencedHead].join('\n'), 'utf-8')
  if (!isRewriteWorthwhile({ originalBytes, rewrittenBytes: sizing, noticeBytes: 0, minNetSavingsBytes: resolveMinNetSavingsBytes() })) return null
  const pattern = getToolInput(event)['pattern']
  // The label cannot be a shell command, so a later Bash run of the same text never finds this copy and reads it as its own prior run.
  const { id, persisted } = storeBashOutputResultSync(`Glob ${typeof pattern === 'string' ? pattern : ''}`, full, 0, getCwd(event) ?? null)
  // A body the cache refused cannot be recalled, so the result passes through unfolded.
  if (!persisted) return null
  const { notice } = foldGlobPaths(paths, id)
  const emitted = emitRewrite([notice, fencedCounts, fencedHead].join('\n'), 'glob', { kind: 'glob:fold', originalBytes, detail: 'glob' })
  // Claude Code's Glob shape keeps the paths in `filenames`, so the notice and counts ride in `context`.
  if (detectHarness() !== 'claudecode' || emitted.hookType !== 'rewriteOutput') return emitted
  return { ...emitted, context: [notice, fencedCounts].join('\n') }
}

/** post_tool_use handler for the Glob tool: records the result's match count for the dedup recall hint, then folds a large result. The recorder always passes, so the fold is the only thing here that can change what the model sees. */
function postGlobHandler(event: HookEvent): HookOutput {
  const recorded = recordGlobResult(event)
  try {
    return foldLargeGlobResult(event) ?? recorded
  } catch {
    return recorded
  }
}

/** pre_tool_use handler for the Glob tool. Checks for broad catch-all wildcard patterns and advises `token-goat map --compact`, or delegates to dedup recall hints. */
function preGlobHandler(event: HookEvent): HookOutput {
  try {
    if (getToolName(event) !== 'Glob') return passOutput()
    const toolInput = getToolInput(event)
    const pattern = typeof toolInput['pattern'] === 'string' ? toolInput['pattern'] : ''
    const pathArg =
      typeof toolInput['path'] === 'string'
        ? toolInput['path']
        : typeof toolInput['paths'] === 'string'
          ? toolInput['paths']
          : Array.isArray(toolInput['paths']) && toolInput['paths'].length === 1 && typeof toolInput['paths'][0] === 'string'
            ? toolInput['paths'][0]
            : undefined

    if (pattern && isBroadCatchAllGlob(pattern, pathArg, getCwd(event))) {
      recordStat('session_hint', 0, 0)
      return contextOutput(
        'Broad recursive glob pattern ' +
          echoedValue(pattern) +
          ' traverses entire directory trees and may dump thousands of paths into context. Use `token-goat map --compact` to inspect project directory structure efficiently, or narrow the glob path.',
      )
    }

    return applyHintTracking(event, preGlobDedupHandler(event), uncorrelatedHint('glob_dedup_hint'))
  } catch {
    return passOutput()
  }
}

export { postGlobHandler, preGlobDedupHandler, preGlobHandler }

// Registered after hooks_read.ts's preReadHandler (see relay.ts import order) so a correctness-relevant deny there (node_modules, oversized file) always takes priority over this purely advisory recall hint.
registerHook('pre_tool_use', preGlobHandler, { toolName: 'Glob' })
registerHook('post_tool_use', postGlobHandler, { toolName: 'Glob' })
