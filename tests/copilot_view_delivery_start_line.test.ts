// Copilot CLI's `view` hands the hook the file's own lines with no line numbers. Provenance: the unnumbered text of a view_range result is FORMAT-DERIVED from the P29 review's read of 4 logged `view` calls that start after line 1 (HAND-DERIVED fixtures here: no capture of a ranged view is under tests/fixtures/copilot_cli_1_0_88, so one is still owed); the bridge's view_range to offset/limit mapping is src/bridges/copilot_cli.ts.
import { describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { parseReadDelivery, readStartLine } from '../src/hooks_read_slice.js'

function copilotPost(text: string, offset?: number, limit?: number, harness: string = 'copilot_cli'): HookEvent {
  const toolInput: Record<string, unknown> = { file_path: '/proj/data.txt', ...(offset === undefined ? {} : { offset, limit }) }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: 'copilot-view-start', agentId: undefined, raw: { _tg_harness: harness, tool_name: 'Read', tool_input: toolInput, tool_response: text } }
}

describe('a Copilot CLI view numbers its lines from the request', () => {
  it('a range starting after line 1 names its own lines', () => {
    const event = copilotPost('line150\nline151\nline152', 150, 3)
    expect(readStartLine(event)).toBe(150)
    expect(parseReadDelivery(event, 'line150\nline151\nline152')?.rows.map((r) => r.no)).toEqual([150, 151, 152])
  })

  it('a file whose own lines look numbered is not read as a numbered listing', () => {
    const text = '     7\tseven\n     8\teight'
    const rows = parseReadDelivery(copilotPost(text, 20, 2), text)?.rows
    expect(rows?.map((r) => [r.no, r.text])).toEqual([[20, '     7\tseven'], [21, '     8\teight']])
  })

  it('a whole-file view starts at line 1', () => {
    expect(parseReadDelivery(copilotPost('a\nb'), 'a\nb')?.rows.map((r) => r.no)).toEqual([1, 2])
  })

  it('a host this change did not name keeps reading numbered rows', () => {
    const text = '     7\tseven\n     8\teight'
    expect(parseReadDelivery(copilotPost(text, 20, 2, 'claude'), text)?.rows.map((r) => r.no)).toEqual([7, 8])
  })
})
