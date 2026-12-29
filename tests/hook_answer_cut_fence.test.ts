import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JOINED_CONTEXT_MAX_CHARS, cutText, fitAnswer, mergeAdvisory } from '../src/hook_answer_merge.js'
import {
  UNTRUSTED_FILE_TAG,
  UNTRUSTED_GITHUB_TAG,
  UNTRUSTED_HTML_TAG,
  UNTRUSTED_OCR_TAG,
  UNTRUSTED_TOOL_TAG,
  UNTRUSTED_WEB_TAG,
  fenceUntrustedContent,
} from '../src/injection_scan.js'
import { closeCutFence } from '../src/untrusted_fence.js'
import type { HookOutput } from '../src/types.js'

// Provenance: FORMAT-DERIVED. Every fence is built by src/injection_scan.ts::fenceUntrustedContent, the one builder of the tags a hook answer can carry; the tag list is the one neutralizeOutsideFences names.
const TAGS = [UNTRUSTED_WEB_TAG, UNTRUSTED_FILE_TAG, UNTRUSTED_OCR_TAG, UNTRUSTED_TOOL_TAG, UNTRUSTED_GITHUB_TAG, UNTRUSTED_HTML_TAG]

function ctx(context: string): HookOutput {
  return { hookType: 'context', context }
}

describe('a length cut closes the data fence it lands in', () => {
  for (const tag of TAGS) {
    it(`closes <${tag}> and stays within the limit`, () => {
      const fenced = fenceUntrustedContent('x'.repeat(12_000), [], tag)
      const merged = mergeAdvisory([ctx('front'), ctx(fenced)])
      const text = merged?.hookType === 'context' ? merged.context : ''
      expect(text.length).toBeLessThanOrEqual(JOINED_CONTEXT_MAX_CHARS)
      expect(text.endsWith(`\n</${tag}>…`)).toBe(true)
    })
  }

  it('closes the fence of a session-start front cut for its resume packet', () => {
    const front = fenceUntrustedContent('n'.repeat(11_000), [], UNTRUSTED_FILE_TAG)
    const answer = fitAnswer(front, 'RESUME '.repeat(400))
    expect(answer.length).toBeLessThanOrEqual(JOINED_CONTEXT_MAX_CHARS)
    expect(answer).toContain(`\n</${UNTRUSTED_FILE_TAG}>…\n\nRESUME`)
  })

  it('counts the closing tag in the limit at every cut point', () => {
    const fenced = fenceUntrustedContent('y'.repeat(300), [], UNTRUSTED_TOOL_TAG)
    for (let max = 1; max < fenced.length; max++) {
      const cut = cutText(fenced, max)
      expect(cut.length, `max ${max}`).toBeLessThanOrEqual(Math.max(max, 1))
    }
  })

  it('keeps an answer inside the limit byte for byte', () => {
    const fenced = fenceUntrustedContent('z'.repeat(500), [], UNTRUSTED_FILE_TAG)
    expect(cutText(fenced, JOINED_CONTEXT_MAX_CHARS)).toBe(fenced)
    const open = `<${UNTRUSTED_FILE_TAG}>\nnever closed`
    expect(cutText(open, JOINED_CONTEXT_MAX_CHARS)).toBe(open)
  })

  it('leaves a cut outside any fence, or after a closed one, without a close tag', () => {
    const closed = fenceUntrustedContent('c', [], UNTRUSTED_WEB_TAG) + 'p'.repeat(200)
    expect(cutText(closed, 150)).not.toMatch(/\n<\/untrusted[^>]*>…$/)
    expect(cutText('q'.repeat(200), 50)).toBe(`${'q'.repeat(49)}…`)
  })

  it('never splits a surrogate pair', () => {
    const text = 'a'.repeat(9) + '\u{1F600}'.repeat(20)
    const cut = cutText(text, 11)
    expect(cut).toBe(`${'a'.repeat(9)}…`)
    expect(cut).not.toMatch(/[\uD800-\uDBFF]/)
  })

  it('closes a fence whose close tag the cut split in half', () => {
    const kept = `<${UNTRUSTED_FILE_TAG}>\nbody\n</untrusted-fi`
    expect(closeCutFence(kept)).toBe(`<${UNTRUSTED_FILE_TAG}>\nbody\n</${UNTRUSTED_FILE_TAG}>`)
  })
})

describe('a queued text cut to the limit counts as delivered once, through the real relay', () => {
  let home: string
  let prevHome: string | undefined
  let prevHarness: string | undefined

  beforeEach(() => {
    prevHome = process.env['TOKEN_GOAT_HOME']
    prevHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    home = mkdtempSync(join(tmpdir(), 'tg-cut-queue-'))
    process.env['TOKEN_GOAT_HOME'] = home
    // The queue only has a reader on a harness that drops what pre-compact returns.
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    vi.resetModules()
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
    else process.env['TOKEN_GOAT_HOME'] = prevHome
    if (prevHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = prevHarness
    rmSync(home, { recursive: true, force: true })
  })

  async function call(tool: string, probeText: string, session: string, queued: string): Promise<{ emitted: string; left: string | null }> {
    // Registered before the relay loads the session handlers, so its answer joins ahead of the queued text and the cut falls on the queue.
    const { registerHook } = await import('../src/hook_registry.js')
    registerHook('post_tool_use', () => ({ hookType: 'context', context: probeText }), { toolName: tool, advisory: true })
    const { queuePendingContext, peekPendingContext } = await import('../src/pending_context.js')
    const { relayInProcess } = await import('../src/relay.js')
    queuePendingContext(session, queued)
    const emitted = await relayInProcess('post_tool_use', { session_id: session, tool_name: tool, tool_input: {}, tool_response: { output: 'raw' } })
    return { emitted, left: peekPendingContext(session) }
  }

  it('clears a queued text the joined answer cut, so it does not come again', async () => {
    const queued = 'QUEUED-HEAD-MARKER ' + 'w'.repeat(3_000)
    const { emitted, left } = await call('TgCutProbeA', 'P'.repeat(8_000), 'cut-queue-a', queued)
    expect(emitted).toContain('QUEUED-HEAD-MARKER')
    expect(emitted).not.toContain(queued)
    expect(left).toBeNull()
  })

  it('keeps a queued text the cut dropped entirely', async () => {
    const queued = 'QUEUED-HEAD-MARKER ' + 'w'.repeat(3_000)
    const { emitted, left } = await call('TgCutProbeB', 'P'.repeat(9_999), 'cut-queue-b', queued)
    expect(emitted).not.toContain('QUEUED-HEAD-MARKER')
    expect(left).toBe(queued)
  })
})
