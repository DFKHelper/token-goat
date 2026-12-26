// Provenance: FORMAT-DERIVED from src/hook_adapters.ts (copilotCli postToolUse input: toolResult {resultType, textResultForLlm}, and its snake_case text_result_for_llm reader). The image field binaryResultsForLlm is UNVERIFIED: no Copilot docs or captured payload were read for it; the rows pin only that every field of the original toolResult other than the text reaches the rewrite.
import { describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'

const IMAGE = [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }]

/** Drive the Copilot CLI adapter with a relay that always rewrites the tool output to 'short'; return the modifiedResult it sends back. */
async function rewriteOf(toolResult: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const input = JSON.stringify({
    toolName: 'bash',
    toolArgs: JSON.stringify({ command: 'echo hi' }),
    toolResult,
    cwd: process.cwd(),
  })
  const result = await runAdapter(
    'copilot_cli',
    { event: 'postToolUse', input },
    {
      early: () => 0,
      relay: async () => JSON.stringify({ hookSpecificOutput: { hookEventName: 'postToolUse', updatedToolOutput: 'short' } }),
    },
  )
  const parsed = JSON.parse(result.stdout) as { modifiedResult?: Record<string, unknown> }
  return parsed.modifiedResult
}

describe('copilot_cli adapter: a rewritten postToolUse result keeps every field of the original toolResult', () => {
  it('text only: the rewrite carries resultType and the new text, and no other field', async () => {
    const modified = await rewriteOf({ resultType: 'success', textResultForLlm: 'a long original output' })
    expect(Object.keys(modified ?? {}).sort()).toEqual(['resultType', 'textResultForLlm'])
    expect(modified?.['textResultForLlm']).toBe('short')
  })

  it('text and image: the rewrite keeps the image part of the original toolResult', async () => {
    const modified = await rewriteOf({ resultType: 'success', textResultForLlm: 'a long original output', binaryResultsForLlm: IMAGE })
    expect(modified?.['binaryResultsForLlm'], 'the rewrite dropped the image that rode with the text').toEqual(IMAGE)
    expect(modified?.['textResultForLlm']).toBe('short')
  })

  it('unknown extra field: the rewrite keeps a field the adapter does not know', async () => {
    const modified = await rewriteOf({ resultType: 'success', textResultForLlm: 'a long original output', someFutureField: { kept: true } })
    expect(modified?.['someFutureField'], 'the rewrite dropped a field it does not know').toEqual({ kept: true })
  })

  it('snake_case text key: the rewrite replaces the text under that key too, so the old text cannot reach the model', async () => {
    const modified = await rewriteOf({ resultType: 'success', text_result_for_llm: 'a long original output' })
    expect(modified?.['text_result_for_llm']).toBe('short')
  })
})
