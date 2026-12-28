/** Recognises the notice a host puts at the end of a Read it cut short, so only the lines shown are booked as served. Loaded on demand by the post_tool_use Read handler, since few answers carry a notice. */

import { detectHarness } from './bridges/registry.js'
import type { HookEvent } from './hook_registry.js'
import { extractToolResponseField, getCwd, getReadTarget, isReadEvent, OUTPUT_FIRST_TOOL_RESPONSE_KEYS, passOutput } from './hooks_common.js'
import { CUT_SHOWN_END_KEY, hookReadDenied, QWEN_STATUS_RE, readRequestedSliceWindow } from './hooks_read_slice.js'
import { readWindowFromDiskStreaming } from './hooks_read_window_stream.js'
import { hostPathOfIndexKey, normalizePath } from './paths.js'
import { bookReadWindow, toolUseIdOf, unrecordFailedRead } from './session.js'
import type { HookOutput } from './types.js'
import { statSize } from './util.js'

// FORMAT-DERIVED: GitHub Copilot CLI 1.0.129 (prebuilds/win32-x64/runtime.node, read only): `File too large to read at once (<size>). Consider using the <tool> tool ...` and `Content too large to read at once, even with forceReadLargeFiles: ...`; each answers the whole view alone, in one line.
const COPILOT_NOTHING_DELIVERED_RE = /^(?:File|Content) too large to read at once[^\n]*$/
// FORMAT-DERIVED: microsoft/vscode-copilot-chat src/extension/tools/node/readFileTool.tsx (main, 2026-12-28): the code block ends with `[File content truncated at line N. Use read_file with offset/limit parameters to view more.]`, then the closing fence.
const VSCODE_CUT_RE = /\[File content truncated at line (\d+)\. Use read_file[^\]]*\]\s*(?:`{3}\s*)?$/
// FORMAT-DERIVED: opencode 1.18.16 (opencode-windows-x64/bin/opencode.exe, read only): `(Output capped at 50 KB. Showing lines A-N. Use offset=K to continue.)` or `(Showing lines A-N of M. Use offset=K to continue.)`, then `</content>` and an optional system-reminder. FORMAT-DERIVED: badlogic/pi-mono packages/coding-agent/src/core/tools/read.ts (main, 2026-12-28): `[Showing lines A-N of T. Use offset=K to continue.]` or `[Showing lines A-N of T (50KB limit). Use offset=K to continue.]`, always the last line; opencode's closes with `)` and a `</content>` line after it, so one pattern serves both.
const OFFSET_CUT_RE = /Showing lines [^.]*\. Use offset=(\d+) to continue\.[)\]]\s*(?:<\/content>\s*(?:<system-reminder>[\s\S]*)?)?$/

/** The last line of the file a whole read's own cut notice says the host showed (VS Code, opencode, pi), or null: no notice, another host, or a notice that is not the answer's last line. */
export function cutNoticeShownEnd(event: HookEvent, respText: string): number | null {
  if (readRequestedSliceWindow(event).isExplicitSlice) return null
  if (event.raw['_tg_harness'] === 'vscode') {
    const m = VSCODE_CUT_RE.exec(respText)
    return m === null ? null : Number(m[1])
  }
  const host = detectHarness()
  const next = host === 'opencode' || host === 'pi' ? Number(OFFSET_CUT_RE.exec(respText)?.[1]) : NaN
  return next >= 2 ? next - 1 : null
}

/** True when a Copilot CLI view was answered with its too-large notice alone: the model was shown nothing of the file. */
export function readDeliveredNothing(event: HookEvent, respText: string): boolean {
  return event.raw['_tg_harness'] === 'copilot_cli' && COPILOT_NOTHING_DELIVERED_RE.test(respText.trim())
}

/** A Qwen Code ranged read answered with fewer lines than asked names the lines it shows in its header (FORMAT-DERIVED: qwen-code 0.24.7 read-file, as QWEN_STATUS_RE cites): hold those as the booked window when they lie inside the asked one. */
function bookQwenShownRange(event: HookEvent, target: string, respText: string): void {
  const window = readRequestedSliceWindow(event)
  if (event.raw['_tg_harness'] !== 'qwen' || !window.isExplicitSlice || window.offset === undefined) return
  const m = QWEN_STATUS_RE.exec(respText.split('\n', 1)[0] ?? '')
  if (m === null) return
  const start = Number(m[1])
  const end = Number(m[2])
  const askedEnd = window.limit === undefined ? Infinity : window.offset + window.limit - 1
  if (start >= window.offset && end >= start && end < askedEnd) bookReadWindow(target, start, end)
}

// FORMAT-DERIVED: the host-changelog audit of MoonshotAI/kimi-code (Read input `max_chars`, a 100,000-character page limit); not re-read from source in this run.
const KIMI_PAGE_LIMIT_CHARS = 100_000
// limit: a file past 64 MiB keeps the whole-file rule for a slice revisit-when: a ranged read of a huge file must not count as read
const KIMI_SLICE_MEASURE_MAX_BYTES = 64 * 1024 * 1024

/** True when a Kimi Read may have been cut at the host's own character limit: the file is longer than the page limit or than the call's `max_chars`. Kimi's cut notice is not known, so the shown range cannot be told; the size on disk (bytes, never fewer than characters) stands in, and a doubt counts as cut. A read naming a line range is measured by the bytes of the lines it asked for. */
export function kimiReadIsCut(event: HookEvent, target: string): boolean {
  if (event.raw['_tg_harness'] !== 'kimi') return false
  const hostPath = hostPathOfIndexKey(normalizePath(target))
  const size = statSize(hostPath)
  if (size === null) return false
  const asked = event.toolInput['max_chars']
  const limit = typeof asked === 'number' && asked > 0 ? Math.min(asked, KIMI_PAGE_LIMIT_CHARS) : KIMI_PAGE_LIMIT_CHARS
  if (size <= limit) return false
  const window = readRequestedSliceWindow(event)
  const lines = window.limit
  if (!window.isExplicitSlice || lines === undefined || size > KIMI_SLICE_MEASURE_MAX_BYTES) return true
  try {
    const text = readWindowFromDiskStreaming(hostPath, window.offset ?? 1,Math.min(lines, limit + 2))
    return text === undefined || Buffer.byteLength(text) > limit
  } catch {
    return true
  }
}

/** Answers a Read whose host cut it short, or null so the ordinary post handler runs. A view answered by the too-large notice alone is taken back: no count, range, stored copy or snapshot stands for lines the model never saw. A whole read with a cut notice of its own leaves the last shown line on the event and returns null: the ordinary handler then books only those lines and marks the file truncated (a ranged read of the rest passes, a repeat of the whole read is refused), and it still does everything else for a delivered read but rewrite it, since a truncated delivery is never folded or elided. */
export function handleCutNotice(event: HookEvent): HookOutput | null {
  const target = isReadEvent(event) ? getReadTarget(event) : undefined
  if (target === undefined || hookReadDenied(target, getCwd(event))) return null
  const respText = extractToolResponseField(event.raw, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)
  if (readDeliveredNothing(event, respText)) {
    unrecordFailedRead(target, toolUseIdOf(event))
    return passOutput()
  }
  if (kimiReadIsCut(event, target)) {
    unrecordFailedRead(target, toolUseIdOf(event))
    return passOutput()
  }
  bookQwenShownRange(event, target, respText)
  const end = cutNoticeShownEnd(event, respText)
  if (end === null) return null
  event.raw[CUT_SHOWN_END_KEY] = end
  return null
}
