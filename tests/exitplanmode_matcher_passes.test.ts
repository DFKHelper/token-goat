import { afterEach, describe, expect, it } from 'vitest'
// Importing relay registers every hook module, so runHook dispatches through the real production registry.
import { buildEvent } from '../src/relay.js'
import { runHook } from '../src/hook_registry.js'
import { clearPerRequestCaches } from '../src/reset.js'

// An install made before the plan echo hook was removed still carries an ExitPlanMode matcher, so the call still reaches us and must pass untouched. CAPTURE -- ExitPlanMode {filePath,isAgent,plan}: the response shape recorded in tests/rewrite_output_shape.test.ts.
const RESPONSE = { filePath: '/p/plan.md', isAgent: false, plan: 'step one\nstep two' }

describe('a leftover ExitPlanMode matcher answers with an empty pass', () => {
  const saved = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  afterEach(() => {
    if (saved === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved
    clearPerRequestCaches()
  })

  it.each([
    ['claudecode', 'ExitPlanMode'],
    ['copilot_cli', 'exit_plan_mode'],
  ])('%s (%s)', async (host, toolName) => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
    clearPerRequestCaches()
    const result = await runHook(
      buildEvent('post_tool_use', {
        tool_name: toolName,
        tool_input: { plan: RESPONSE.plan },
        session_id: `exitplan-pass-${host}`,
        tool_response: RESPONSE,
      }),
    )
    expect(result.hookType).toBe('pass')
  })
})
