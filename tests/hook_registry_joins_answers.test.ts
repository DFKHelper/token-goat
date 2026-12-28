// When two advisory handlers answer one event, runHook keeps both context texts (joined in the order they were made) instead of the last one only. PROVENANCE: HAND-DERIVED. The handlers are stand-ins; the host limit is Claude Code's documented 10,000-character additionalContext cap (https://code.claude.com/docs/en/hooks), the number serializeOutput's own comment cites.

import { afterEach, describe, expect, it } from 'vitest'

import { registerHook, runHook, serializeOutput } from '../src/hook_registry.js'
import type { HookEvent } from '../src/hook_registry.js'
import { clearModuleCaches } from '../src/reset.js'
import type { HookOutput } from '../src/types.js'

const EVENT: HookEvent = { eventName: 'pre_tool_use', toolName: 'Read', toolInput: {}, sessionId: 's', agentId: undefined, raw: {} }

function answer(output: HookOutput, advisory = true): void {
  registerHook('pre_tool_use', () => output, { advisory })
}

afterEach(() => clearModuleCaches())

describe('runHook with several advisory answers', () => {
  it('joins two context answers in the order they were made', async () => {
    answer({ hookType: 'context', context: 'first note' })
    answer({ hookType: 'context', context: 'second note' })
    expect(await runHook(EVENT)).toEqual({ hookType: 'context', context: 'first note\n\nsecond note' })
  })

  it('keeps both texts on the wire for Claude Code and Copilot CLI', async () => {
    answer({ hookType: 'context', context: 'first note' })
    answer({ hookType: 'context', context: 'second note' })
    const joined = await runHook(EVENT)
    for (const harness of ['claudecode', 'copilot_cli'] as const) {
      const wire = JSON.parse(serializeOutput(joined, 'pre_tool_use', harness, EVENT))
      expect(wire.hookSpecificOutput.additionalContext, harness).toBe('first note\n\nsecond note')
    }
  })

  it('joins the correlators and the user notices too', async () => {
    answer({ hookType: 'context', context: 'a', correlators: ['x.ts'], notice: 'n1' })
    answer({ hookType: 'context', context: 'b', correlators: ['y.ts'], notice: 'n2' })
    expect(await runHook(EVENT)).toEqual({ hookType: 'context', context: 'a\n\nb', correlators: ['x.ts', 'y.ts'], notice: 'n1\nn2' })
  })

  it('lets a later refusal win over an earlier context answer', async () => {
    answer({ hookType: 'context', context: 'a note' })
    answer({ hookType: 'deny', message: 'no' })
    expect(await runHook(EVENT)).toEqual({ hookType: 'deny', message: 'no' })
  })

  it('lets an earlier refusal win over a later context answer', async () => {
    answer({ hookType: 'deny', message: 'no' })
    answer({ hookType: 'context', context: 'a note' })
    expect(await runHook(EVENT)).toEqual({ hookType: 'deny', message: 'no' })
  })

  it('carries a context text beside an output rewrite, in answer order, where the host has a field for it', async () => {
    answer({ hookType: 'context', context: 'before' })
    answer({ hookType: 'rewriteOutput', updatedOutput: 'new body', context: 'own' })
    answer({ hookType: 'context', context: 'after' })
    expect(await runHook(EVENT)).toEqual({ hookType: 'rewriteOutput', updatedOutput: 'new body', context: 'before\n\nown\n\nafter' })
  })

  it('keeps a rewrite that has no context text of its own, adding the others', async () => {
    answer({ hookType: 'rewriteOutput', updatedOutput: 'new body' })
    answer({ hookType: 'context', context: 'after' })
    expect(await runHook(EVENT)).toEqual({ hookType: 'rewriteOutput', updatedOutput: 'new body', context: 'after' })
  })

  it('keeps an input rewrite whole; its answer has no field for a context text', async () => {
    answer({ hookType: 'context', context: 'a note' })
    answer({ hookType: 'rewriteInput', updatedInput: { command: 'ls' }, approve: false })
    expect(await runHook(EVENT)).toEqual({ hookType: 'rewriteInput', updatedInput: { command: 'ls' }, approve: false })
  })

  it('gives one single answer its own bytes, even past the host limit', async () => {
    const long = 'x'.repeat(15_000)
    answer({ hookType: 'context', context: long })
    expect(await runHook(EVENT)).toEqual({ hookType: 'context', context: long })
  })

  it('keeps the joined answer within the 10,000 character host limit and the first text whole', async () => {
    answer({ hookType: 'context', context: 'a'.repeat(6_000) })
    answer({ hookType: 'context', context: 'b'.repeat(6_000) })
    const joined = await runHook(EVENT)
    if (joined.hookType !== 'context') throw new Error('expected a context answer')
    expect(joined.context.length).toBeLessThanOrEqual(10_000)
    expect(joined.context.startsWith('a'.repeat(6_000) + '\n\nb')).toBe(true)
  })

  it('still returns a non-advisory answer first', async () => {
    answer({ hookType: 'context', context: 'a note' })
    answer({ hookType: 'deny', message: 'gate' }, false)
    expect(await runHook(EVENT)).toEqual({ hookType: 'deny', message: 'gate' })
  })
})
