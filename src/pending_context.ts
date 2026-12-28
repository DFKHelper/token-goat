/** Deferred hint delivery, for harnesses that run a prompt-submit hook but discard its response. Copilot CLI is the case this exists for. Its `userPromptSubmitted` hook runs token-goat and throws the answer away: the event does read a response body, but only `modifiedPrompt`, and only for SDK-registered hooks -- "Command and HTTP config-file userPromptSubmitted hooks have their output dropped" (https://docs.github.com/en/copilot/reference/hooks-reference). token-goat installs command hooks, so every hint it produced at prompt-submit time reached nothing. The skill-drift nudge and the resident-context hints were computed and discarded on every prompt. So the hint is held here and delivered on the next tool call instead. That is a few hundred milliseconds later in the same turn, and the shape is strictly safer than the alternative: appending guidance after a tool result is additive and visible, where rewriting the prompt would silently change what the user asked for. The channel it lands on is the next tool call's `additionalContext`. On Copilot CLI 1.0.88 that field reaches the model once, appended to the tool output under "Additional guidance from postToolUse hooks:" (captured on the wire, tg-captures C1a). An earlier reading of the 1.0.80 bundle had it dropped there, so the `postToolUse` branch in `src/bridges/copilot_cli.ts` also folded the text into `modifiedResult.textResultForLlm`; on 1.0.88 that delivered it twice, and the fold is gone. What is still open is not the channel but the population: `PROMPT_SUBMIT_CONTEXT_DROPPED` in `src/harness_channels.ts` is empty, because captures on 1.0.88 (tg-captures C3) show Copilot's `userPromptSubmitted` context does reach the model despite the documentation saying otherwise. So no harness currently reroutes through here for prompt-submit hints. The pre-compact queue beside it is not empty and does use this path -- see `dropsPreCompactContext`. The per-tool-call price is one memoised `getHarnessName()` read and a `Set.has()`. State lives in a sidecar file beside the session, not inside the session JSON, so no field has to be threaded through that store's serialize/deserialize/validate/merge paths -- a shape where omitting one half disables the feature with nothing failing. */

import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { stripUnsafeSuggestions } from './hint_suggestion_guard.js'
import { sessionSidecarPath } from './session_store.js'
import { ensureDirSync } from './util.js'

/** Sidecar suffix holding text queued for the next tool call. */
const PENDING_SUFFIX = '.pending-context.txt'

/** Largest queued payload retained, in bytes. A hint that outgrows this is not worth the context it would cost to deliver, and an unbounded queue would let a runaway producer write a file that then gets injected whole. Oldest text is dropped rather than newest, and whole rather than cut: the newest hint is the one describing the session's state now. */
export const MAX_PENDING_CONTEXT_BYTES = 4_096

/** Queue `text` for delivery on the next tool call made under `stateKey`. Appends, so two hints produced by one prompt both survive. Silently does nothing when the key is unusable or the write fails -- a hint that cannot be stored is a lost hint, never a failed hook. The key is `sessionStateKey(event)`, never a bare session id: a subagent shares its parent's session id and makes tool calls of its own, so a queue keyed on the id alone let the first child tool call read and consume a manifest queued for the parent's compaction, and the parent -- the one that compacted and lost the context -- got nothing. The composite key is the one `session_store.ts` already understands: `sessionFileStem` splits on `:agent:` and hashes the agent half, so parent and child land on different sidecars. */
export function queuePendingContext(stateKey: string, text: string): void {
  const trimmed = text.trim()
  if (trimmed === '') return
  const target = sessionSidecarPath(stateKey, PENDING_SUFFIX)
  if (target === null) return
  try {
    const capped = fitPending(readPending(target), trimmed)
    ensureDirSync(dirname(target))
    writeFileSync(target, capped, 'utf8')
  } catch {
    // Storage is best-effort; see the doc comment above.
  }
}

/** Queue `text` like {@link queuePendingContext}, first dropping a block an earlier call queued that began with `blockStart`. Text queued before that block is kept; the block runs to the end of the queue, so anything queued after it goes with it. */
export function replacePendingContextBlock(stateKey: string, text: string, blockStart: string): void {
  const target = sessionSidecarPath(stateKey, PENDING_SUFFIX)
  if (target === null) return
  try {
    const existing = readPending(target)
    const at = existing === null ? -1 : existing.indexOf(blockStart)
    if (existing !== null && at >= 0) {
      const kept = existing.slice(0, at).trim()
      if (kept === '') rmSync(target, { force: true })
      else writeFileSync(target, kept, 'utf8')
    }
  } catch {
    // Best-effort, as for queuePendingContext: a stale block left behind is the cost.
  }
  queuePendingContext(stateKey, text)
}

/** Read everything queued under `stateKey`, or null when nothing is, without consuming it. Peek rather than take, because reading is not delivering. The handler that reads this queue is registered advisory, and `runHook` returns the first non-advisory non-pass result it sees and drops the advisory one it was holding alongside it. Consuming at read time therefore deleted a queued compaction manifest on any tool call where another handler also had something to say -- `postBashHandler`'s compression and delta branches are the common case -- and the manifest was gone for the rest of the session with nothing failing and the hint still counted as emitted. Pair every peek with {@link commitPendingContext} against the text that actually got emitted. */
export function peekPendingContext(stateKey: string): string | null {
  const target = sessionSidecarPath(stateKey, PENDING_SUFFIX)
  return target === null ? null : readPending(target)
}

/** What a tool call delivers when it also holds text of its own that is not in the queue: `carried` appended to what is queued, within the cap. The carried text is for this call alone -- it is in no file another process could peek, so a racing call cannot deliver it too -- and {@link commitPendingContext} still clears the queued part once the output proves it landed. When the cap pushes the queued text out whole, the file is cleared with it, as {@link queuePendingContext} would have done, so the dropped text is not delivered later. */
export function peekPendingContextWith(stateKey: string, carried: string): string {
  const target = sessionSidecarPath(stateKey, PENDING_SUFFIX)
  const existing = target === null ? null : readPending(target)
  const text = fitPending(existing, carried.trim())
  if (target !== null && existing !== null && !text.includes(existing)) {
    try {
      rmSync(target, { force: true })
    } catch {
      // An unremovable file is delivered again later; never a blocked tool call.
    }
  }
  return text
}

/** Clear the queue for `stateKey`, but only when `delivered` actually carries the queued text. Delivery is proven from the string about to be serialized rather than assumed from the fact that the reading handler ran, so a peek whose result lost the turn leaves the text queued for the next tool call instead of dropping it. When it did land, this clear is what keeps a one-shot hint one-shot. `delivered` is compared against the queued text put through the same suggestion guard the relay applies on its way out, because the relay sanitizes AFTER the handler returns and BEFORE this runs. A queued block naming an unsafe `token-goat ...` span therefore arrives here rewritten, a raw substring test fails on text that plainly was delivered, and the sidecar is never cleared -- so the same block is re-emitted on every subsequent tool call for the rest of the session, each time counted as a fresh emission. The manifest's own safe-to-discard section embeds this session's cached commands, so the trigger is ordinary content, not a crafted one. The guard is idempotent, which is what lets it stand in for identity here: comparing two canonical forms answers "did this text go out" without either side needing to know who rewrote it. */
export function commitPendingContext(stateKey: string, delivered: string | null): void {
  if (delivered === null || delivered === '') return
  const target = sessionSidecarPath(stateKey, PENDING_SUFFIX)
  if (target === null) return
  const queued = readPending(target)
  if (queued === null) return
  // A joined answer the length cut ended (it ends in an ellipsis) carries only the head of a queued text that fell on the cut; that head going out counts as delivered once, or the text comes again on every later call. A text the cut dropped whole is not in the answer and stays queued.
  const cutHeadOut = delivered.endsWith('…') && delivered.includes(queued.slice(0, 64))
  if (!cutHeadOut && !delivered.includes(queued) && !delivered.includes(stripUnsafeSuggestions(queued))) return
  try {
    rmSync(target, { force: true })
  } catch {
    // Already gone, or unremovable; a repeated hint is the cost here, never a blocked tool call.
  }
}

/** Append `text` to what is already queued, within the cap. When both do not fit, the earlier text goes whole: the newest hint is the accurate one, and a tail slice across the join delivered the end of an earlier hint, often half a command span, as the head of the queue. A single text over the cap keeps its opening lines, cut at a line boundary, since that is where a hint says what it is. */
function fitPending(existing: string | null, text: string): string {
  if (existing !== null) {
    const merged = `${existing}\n${text}`
    if (merged.length <= MAX_PENDING_CONTEXT_BYTES) return merged
  }
  if (text.length <= MAX_PENDING_CONTEXT_BYTES) return text
  const head = text.slice(0, MAX_PENDING_CONTEXT_BYTES)
  const lineEnd = head.lastIndexOf('\n')
  if (lineEnd > 0) return head.slice(0, lineEnd).trimEnd()
  // No line boundary to cut at: never end on the first half of a surrogate pair.
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head
}

/** Read a queued payload, or null when the file is absent, unreadable, or empty. */
function readPending(target: string): string | null {
  try {
    const raw = readFileSync(target, 'utf8').trim()
    return raw === '' ? null : raw
  } catch {
    return null
  }
}
