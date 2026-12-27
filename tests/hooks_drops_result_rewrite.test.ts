// A host that never delivers a rewritten tool result gets no rewrite and no saving booked. Which hosts those are comes from docs/hook-channel-matrix.md row "post rewriteOutput", checked against each bridge: Grok's shim answers `{}` for every event but pre_tool_use, Kimi's schema reads no result field, OpenClaw's after_tool_call handler discards the hook reply.

import { afterEach, describe, expect, it } from 'vitest'

import { dropsResultRewrite, emitRewrite } from '../src/hooks_common.js'

const saved = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']

afterEach(() => {
  if (saved === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved
})

describe('dropsResultRewrite', () => {
  for (const harness of ['vscode', 'codex', 'grok', 'kimi', 'openclaw']) {
    it(`passes a rewrite on ${harness} instead of booking it`, () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = harness
      expect(dropsResultRewrite()).toBe(true)
      expect(emitRewrite('short', 'test').hookType).toBe('pass')
    })
  }

  for (const harness of ['claudecode', 'copilot_cli', 'opencode', 'pi']) {
    it(`keeps a rewrite on ${harness}`, () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = harness
      expect(dropsResultRewrite()).toBe(false)
      expect(emitRewrite('short', 'test').hookType).toBe('rewriteOutput')
    })
  }
})
