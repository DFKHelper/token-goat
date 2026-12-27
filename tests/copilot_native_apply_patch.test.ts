/** A Copilot CLI apply_patch that reaches the hook through the native route (src/hook_adapters.ts, no shim) names its files only inside the patch, so the post-edit hook must still see them as an Edit's file_paths. */
import { describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { normalizePayload } from '../src/hooks_cli.js'

// HAND-DERIVED: V4A patch headers as src/hooks_cli.ts PATCH_PATH_HEADERS declares them; Copilot CLI's postToolUse shape (sessionId, workingDirectory, toolName, toolArgs) as tests/copilot_adapter_view_shrink.test.ts builds it.
const PATCH = ['*** Begin Patch', '*** Update File: src/a.ts', '@@', '-a', '+b', '*** Add File: src/b.ts', '+x', '*** End Patch'].join('\n')

async function relayed(toolArgs: unknown): Promise<Record<string, unknown>> {
  const input = JSON.stringify({ sessionId: 'native-patch', workingDirectory: '/w', toolName: 'apply_patch', toolArgs })
  let seen: unknown
  await runAdapter('copilot_cli', { event: 'postToolUse', input }, { early: () => 0, relay: async (_event, payload) => ((seen = payload), '{}') })
  return normalizePayload(JSON.parse(JSON.stringify(seen)) as unknown, 'copilot_cli') as Record<string, unknown>
}

describe('a raw Copilot apply_patch is an edit that queues every file the patch names', () => {
  it('reads the patch from toolArgs.input', async () => {
    const result = await relayed({ input: PATCH })
    expect(result['tool_name']).toBe('Edit')
    expect((result['tool_input'] as Record<string, unknown>)['file_paths']).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('reads the patch from a bare string toolArgs', async () => {
    const result = await relayed(PATCH)
    expect(result['tool_name']).toBe('Edit')
    expect((result['tool_input'] as Record<string, unknown>)['file_paths']).toEqual(['src/a.ts', 'src/b.ts'])
  })
})
