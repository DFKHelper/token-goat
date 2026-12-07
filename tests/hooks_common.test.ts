import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HarnessName } from '../src/bridges/types.js'
import type { HookOutput } from '../src/types.js'
import {
  BODY_FIRST_TOOL_RESPONSE_KEYS,
  contextOutput,
  countNonEmptyLines,
  denyOutput,
  emitRewrite,
  estimateResultCount,
  extractToolResponseField,
  getCwd,
  getFilePath,
  getToolInput,
  getToolName,
  OUTPUT_FIRST_TOOL_RESPONSE_KEYS,
  passOutput,
} from '../src/hooks_common.js'
import { serializeOutput } from '../src/hook_registry.js'
import { recordStat } from '../src/stats.js'
import { HARNESS_HOOK_PAYLOADS, type PayloadHarness } from './fixtures/harness_hook_payloads.js'
import { makeHookEvent as makeEvent } from './helpers/hook-event.js'

vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['recordStat'] as (...args: unknown[]) => void
  return { ...original, recordStat: vi.fn((...args: unknown[]) => real(...args)) }
})

/** A captured PostToolUse envelope from the fixture table, so each row sends the shape its host sends. */
function captured(harness: PayloadHarness, name: string): Record<string, unknown> {
  const hit = HARNESS_HOOK_PAYLOADS.find((c) => c.harness === harness && c.name === name)
  if (hit === undefined || typeof hit.payload !== 'object' || hit.payload === null) {
    throw new Error(`no fixture payload for ${harness} named ${JSON.stringify(name)}`)
  }
  return hit.payload as Record<string, unknown>
}

const REWRITTEN = 'shorter result text, rewritten by token-goat'
const SAVING = { kind: 'bash_compress:body-fold', originalBytes: 100_000, detail: 'per-host rewrite row' }

describe('emitRewrite per host: a rewrite is booked only where the host reads updatedToolOutput', () => {
  beforeEach(() => vi.mocked(recordStat).mockClear())
  afterEach(() => vi.unstubAllEnvs())

  // FORMAT-DERIVED (Codex): openai/codex codex-rs/hooks/src/schema.rs, read 2026-12-06: no updatedToolOutput.
  const rows: Array<{ host: HarnessName; drops: boolean; envelope: Record<string, unknown> }> = [
    { host: 'claudecode', drops: false, envelope: captured('claudecode', 'short Bash result (async detach)') },
    { host: 'copilot_cli', drops: false, envelope: captured('copilot_cli', 'view result') },
    { host: 'codex', drops: true, envelope: captured('codex', 'Bash result') },
    // FORMAT-DERIVED (VS Code): <user>/AppData/Local/Programs/Microsoft VS Code/69047191fc/resources/app/extensions/copilot/dist/extension.js, VS Code 1.146.0 with Copilot Chat 0.74.0, sha256 030d2f4e1ff0eda5b4915a9836e48a1ecb5a58b3a83b6dfe0ee220f777a7cd58, read 2026-12-06: no updatedToolOutput string (0 matches); src/bridges/vscode_hooks.ts returns {} for rewriteOutput. Envelope HAND-DERIVED: the Claude Code capture, reused.
    { host: 'vscode', drops: true, envelope: captured('claudecode', 'short Bash result (async detach)') },
  ]

  it.each(rows)('$host (drops the rewrite: $drops)', ({ host, drops, envelope }) => {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', host)
    const event = makeEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: 'cat big.log' }, raw: envelope })
    const out = emitRewrite(REWRITTEN, 'bashoutput', SAVING)
    const wire = serializeOutput(out, 'post_tool_use', host, event)
    const booked = vi.mocked(recordStat).mock.calls.filter((call) => call[0] === SAVING.kind)
    if (drops) {
      expect(out.hookType, `${host} has no field that replaces the tool result, so a rewrite would reach nothing`).toBe('pass')
      expect(booked, `a saving booked for bytes ${host} delivers unchanged is a false saving`).toEqual([])
      expect(wire, `the wire form must carry no updatedToolOutput on ${host}`).not.toContain('updatedToolOutput')
    } else {
      expect(out.hookType, `${host} reads updatedToolOutput, so the rewrite is kept`).toBe('rewriteOutput')
      expect(booked, 'the saving is booked once, for the emit that is delivered').toHaveLength(1)
      expect(wire, 'the rewritten text is carried in updatedToolOutput').toContain('updatedToolOutput')
      expect(wire).toContain(REWRITTEN)
    }
  })

  // emitRewrite passes on these hosts, so only a rewriteOutput built directly reaches the serializer guard.
  const NOTE = 'the rewrite was not delivered, so this is the original output'
  it.each(rows.filter((row) => row.host !== 'vscode'))('$host serializes a direct rewriteOutput with its context (drops: $drops)', ({ host, drops, envelope }) => {
    const out: HookOutput = { hookType: 'rewriteOutput', updatedOutput: REWRITTEN, context: NOTE }
    const event = makeEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: 'cat big.log' }, raw: envelope })
    const wire = serializeOutput(out, 'post_tool_use', host, event)
    const hookSpecific = (JSON.parse(wire) as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput
    expect(hookSpecific['additionalContext'], `${host} carries the context beside the result`).toBe(NOTE)
    if (drops) {
      expect(wire, `${host} has no updatedToolOutput field to carry the rewritten text`).not.toContain('updatedToolOutput')
      expect(wire, `the rewritten text is not delivered on ${host}`).not.toContain(REWRITTEN)
    } else {
      expect(wire, 'the rewritten text is carried in updatedToolOutput').toContain('updatedToolOutput')
    }
  })
})

describe('hooks_common', () => {
  describe('accessors', () => {
    it('getToolName returns the event tool name', () => {
      expect(getToolName(makeEvent({ toolName: 'Bash' }))).toBe('Bash')
    })

    it('getToolName returns undefined for non-tool events', () => {
      expect(getToolName(makeEvent({ toolName: undefined }))).toBeUndefined()
    })

    it('getToolInput returns the input object', () => {
      const input = { command: 'ls' }
      expect(getToolInput(makeEvent({ toolInput: input }))).toBe(input)
    })

    it('getFilePath extracts file_path', () => {
      expect(getFilePath(makeEvent({ toolInput: { file_path: '/a/b.ts' } }))).toBe('/a/b.ts')
    })

    it('getFilePath returns undefined when absent', () => {
      expect(getFilePath(makeEvent({ toolInput: {} }))).toBeUndefined()
    })

    it('getFilePath returns undefined for an empty string', () => {
      expect(getFilePath(makeEvent({ toolInput: { file_path: '' } }))).toBeUndefined()
    })

    it('getFilePath returns undefined for a non-string value', () => {
      expect(getFilePath(makeEvent({ toolInput: { file_path: 42 } }))).toBeUndefined()
    })

    it('getFilePath falls back to notebook_path when file_path is absent (NotebookEdit)', () => {
      expect(
        getFilePath(makeEvent({ toolName: 'NotebookEdit', toolInput: { notebook_path: '/a/nb.ipynb' } })),
      ).toBe('/a/nb.ipynb')
    })

    it('getFilePath prefers file_path over notebook_path when both are present', () => {
      expect(
        getFilePath(
          makeEvent({ toolInput: { file_path: '/a/b.ts', notebook_path: '/a/nb.ipynb' } }),
        ),
      ).toBe('/a/b.ts')
    })

    it('getFilePath returns undefined when notebook_path is an empty string', () => {
      expect(getFilePath(makeEvent({ toolInput: { notebook_path: '' } }))).toBeUndefined()
    })
  })

  describe('getCwd', () => {
    it('extracts a string cwd from event.raw', () => {
      expect(getCwd(makeEvent({ raw: { cwd: '/proj/root' } }))).toBe('/proj/root')
    })

    it('returns undefined when raw has no cwd key', () => {
      expect(getCwd(makeEvent({ raw: {} }))).toBeUndefined()
    })

    it('returns undefined for an empty-string cwd', () => {
      expect(getCwd(makeEvent({ raw: { cwd: '' } }))).toBeUndefined()
    })

    it('returns undefined for a non-string cwd instead of throwing (malformed payload)', () => {
      expect(getCwd(makeEvent({ raw: { cwd: 42 } }))).toBeUndefined()
    })

    it('returns undefined when raw itself is not an object', () => {
      expect(getCwd(makeEvent({ raw: null as unknown as Record<string, unknown> }))).toBeUndefined()
      expect(getCwd(makeEvent({ raw: 'not-an-object' as unknown as Record<string, unknown> }))).toBeUndefined()
    })
  })

  describe('extractToolResponseField', () => {
    it('returns the tool_response directly when it is already a plain string', () => {
      expect(extractToolResponseField({ tool_response: 'raw text' }, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)).toBe(
        'raw text',
      )
    })

    it('returns the first matching key in caller-supplied priority order', () => {
      const raw = { tool_response: { body: 'b-value', text: 't-value', content: 'c-value' } }
      // OUTPUT_FIRST prefers content over text over body (output absent here).
      expect(extractToolResponseField(raw, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)).toBe('c-value')
      // BODY_FIRST prefers body over text over content (output absent here).
      expect(extractToolResponseField(raw, BODY_FIRST_TOOL_RESPONSE_KEYS)).toBe('b-value')
    })

    it('skips a non-string value for a key and falls through to the next one in priority order', () => {
      const raw = { tool_response: { output: 42, content: 'c-value' } }
      expect(extractToolResponseField(raw, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)).toBe('c-value')
    })

    it('returns empty string when tool_response is absent, null, or has no matching key', () => {
      expect(extractToolResponseField({}, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)).toBe('')
      expect(extractToolResponseField({ tool_response: null }, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)).toBe('')
      expect(extractToolResponseField({ tool_response: { other: 'x' } }, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)).toBe('')
    })
  })

  describe('countNonEmptyLines', () => {
    it('counts only non-empty lines, ignoring blank lines', () => {
      expect(countNonEmptyLines('a\n\nb\n\n\nc')).toBe(3)
    })

    it('returns 0 for an empty string', () => {
      expect(countNonEmptyLines('')).toBe(0)
    })

    it('handles CRLF and lone-CR line endings the same as LF', () => {
      expect(countNonEmptyLines('a\r\nb\rc\nd')).toBe(4)
    })

    it('treats a whitespace-only line as non-empty (only a truly zero-length line is dropped)', () => {
      expect(countNonEmptyLines('a\n   \nb')).toBe(3)
    })
  })

  describe('estimateResultCount', () => {
    // Real Claude Code Grep `files_with_matches` wire format (confirmed against real transcript logs), which prefixes the file list with a "Found N file(s)" summary line that is not itself a match -- countNonEmptyLines would overcount these by exactly one.
    it('reads the count from a "Found N files" summary line rather than counting it as a match', () => {
      expect(estimateResultCount('Found 4 files\na.ts\nb.ts\nc.ts\nd.ts')).toBe(4)
    })

    it('handles the singular "Found 1 file" form', () => {
      expect(estimateResultCount('Found 1 file\na.ts')).toBe(1)
    })

    it('treats "No files found" as zero matches, not one', () => {
      expect(estimateResultCount('No files found')).toBe(0)
    })

    it('treats "No matches found" (content/count mode empty result) as zero matches', () => {
      expect(estimateResultCount('No matches found')).toBe(0)
    })

    it('reads a "Found N matches" summary line the same way', () => {
      expect(estimateResultCount('Found 3 matches\nfoo\nbar\nbaz')).toBe(3)
    })

    it('falls back to a raw non-empty-line count when there is no summary line (Grep content mode, Glob path list)', () => {
      expect(estimateResultCount('a.ts\nb.ts\nc.ts')).toBe(3)
    })

    it('returns 0 for an empty string', () => {
      expect(estimateResultCount('')).toBe(0)
    })
  })

  describe('output builders', () => {
    it('passOutput', () => {
      expect(passOutput()).toEqual({ hookType: 'pass' })
    })

    it('denyOutput', () => {
      expect(denyOutput('blocked')).toEqual({ hookType: 'deny', message: '[tg] blocked' })
    })

    it('contextOutput', () => {
      expect(contextOutput('hint')).toEqual({ hookType: 'context', context: 'hint' })
    })
  })
})
