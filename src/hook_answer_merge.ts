/** Several hook answers made one: the advisory answers of one event, and a session-start answer with its resume packet. Loaded only when a second answer exists or the answer may run long, so the hook start-up bundle stays under its ceiling. */
import type { HookOutput } from './types.js'
import { closeCutFence } from './untrusted_fence.js'
import { safeSlice } from './util.js'

/** Claude Code cuts an additionalContext over 10,000 characters to a short preview (https://code.claude.com/docs/en/hooks); the strictest host limit, so an answer built from several parts stays within it on every host. */
export const JOINED_CONTEXT_MAX_CHARS = 10_000

/** Codex spills a hook's additionalContext over about 2,500 tokens to a file behind a head and tail preview (https://developers.openai.com/codex/hooks), so its session-start answer is held to 3 characters a token. */
export const CODEX_CONTEXT_MAX_CHARS = 7_500

/** The room the resume packet keeps even when the text before it is long: its first lines name what the session was doing. */
const RESUME_PACKET_MIN_CHARS = 2_000

/** `text` cut to `max` characters, ending in an ellipsis when it was cut. A cut that lands inside a data fence closes the fence before the ellipsis, the closing tag counted in `max`, and the cut never splits a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text
  let budget = Math.max(0, max - 1)
  let closed = closeCutFence(safeSlice(text, budget))
  while (closed.length + 1 > max && budget > 0) {
    budget = Math.max(0, budget - (closed.length + 1 - max))
    closed = closeCutFence(safeSlice(text, budget))
  }
  return `${closed}…`
}

/** What the advisory answers of one event say together. Context answers join in answer order, within the host limit. A refusal or a rewrite keeps its old rank (the last one wins) and a refusal drops every context text. An output rewrite carries the context texts in its own `context` field; an input rewrite has no such field, so its answer goes out alone. */
export function mergeAdvisory(results: readonly HookOutput[]): HookOutput | undefined {
  if (results.length < 2) return results[0]
  let other: HookOutput | undefined
  for (const r of results) if (r.hookType !== 'context') other = r
  if (other !== undefined && other.hookType !== 'rewriteOutput') return other
  const texts: string[] = []
  const correlators: string[] = []
  const notices: string[] = []
  for (const r of results) {
    if (r.hookType === 'context') {
      texts.push(r.context)
      correlators.push(...(r.correlators ?? []))
      if (r.notice !== undefined) notices.push(r.notice)
    } else if (r === other && r.hookType === 'rewriteOutput' && r.context !== undefined) texts.push(r.context)
  }
  const context = cutText(texts.join('\n\n'), JOINED_CONTEXT_MAX_CHARS)
  if (other !== undefined) return texts.length === 0 ? other : { ...other, context }
  return { hookType: 'context', context, ...(correlators.length > 0 ? { correlators } : {}), ...(notices.length > 0 ? { notice: notices.join('\n') } : {}) }
}

/** `front` then the packet, within the limit: the packet gets the room the front leaves, never less than its first RESUME_PACKET_MIN_CHARS, and the front gives way for that. With no packet, `front` alone is cut to the limit. */
export function fitAnswer(front: string, recovery: string | null, limit: number = JOINED_CONTEXT_MAX_CHARS): string {
  if (recovery === null) return cutText(front, limit)
  if (front.length + recovery.length + 2 <= limit) return `${front}\n\n${recovery}`
  const room = limit - 2
  const packetRoom = Math.max(Math.min(recovery.length, RESUME_PACKET_MIN_CHARS), room - front.length)
  return `${cutText(front, room - packetRoom)}\n\n${cutText(recovery, packetRoom)}`
}

/** The notes and the packet alone, within the limit; null when there is neither. The answer a session start gives when its main path throws. */
export function fitTail(notes: string | null, recovery: string | null, limit: number = JOINED_CONTEXT_MAX_CHARS): string | null {
  if (notes !== null) return fitAnswer(notes, recovery, limit)
  return recovery === null ? null : cutText(recovery, limit)
}
