import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_PENDING_CONTEXT_BYTES,
  commitPendingContext,
  peekPendingContext,
  queuePendingContext,
  replacePendingContextBlock,
} from '../src/pending_context.js'

/** Peek plus the commit a successful delivery makes, which is what the queue's storage contract is about. The half these tests are not exercising -- a peek whose text never reaches the output -- is covered separately below, at the relay level where that decision is actually made. */
function drainPendingContext(sessionId: string): string | null {
  const text = peekPendingContext(sessionId)
  commitPendingContext(sessionId, text)
  return text
}

describe('pending context', () => {
  let home: string
  let prevHome: string | undefined

  beforeEach(() => {
    prevHome = process.env['TOKEN_GOAT_HOME']
    home = mkdtempSync(join(tmpdir(), 'tg-pending-'))
    process.env['TOKEN_GOAT_HOME'] = home
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
    else process.env['TOKEN_GOAT_HOME'] = prevHome
    rmSync(home, { recursive: true, force: true })
  })

  // Provenance: HAND-DERIVED. Literal strings; BLOCK stands in for a preamble line.
  it('replaces an earlier block that starts with the marker and keeps the text queued before it', () => {
    queuePendingContext('s1', 'KEEP-ME')
    replacePendingContextBlock('s1', 'BLOCK old', 'BLOCK')
    replacePendingContextBlock('s1', 'BLOCK new', 'BLOCK')
    expect(peekPendingContext('s1')).toBe('KEEP-ME\nBLOCK new')
  })

  it('behaves as a plain queue when no earlier block exists', () => {
    replacePendingContextBlock('s2', 'BLOCK only', 'BLOCK')
    expect(peekPendingContext('s2')).toBe('BLOCK only')
  })

  it('round-trips queued text', () => {
    queuePendingContext('s1', 'your task list is large')
    expect(drainPendingContext('s1')).toBe('your task list is large')
  })

  it('delivers exactly once, so every later tool call in the turn is a no-op', () => {
    // The drain runs on EVERY tool call. Without the delete, one hint would repeat for the rest of the session -- turning a one-shot nudge into a per-tool-call tax, the opposite of the point.
    queuePendingContext('s1', 'hint text')

    expect(drainPendingContext('s1')).toBe('hint text')
    expect(drainPendingContext('s1')).toBeNull()
    expect(drainPendingContext('s1')).toBeNull()
  })

  it('keeps both hints when one prompt produces two', () => {
    queuePendingContext('s1', 'first hint')
    queuePendingContext('s1', 'second hint')

    expect(drainPendingContext('s1')).toBe('first hint\nsecond hint')
  })

  it('keeps sessions separate', () => {
    queuePendingContext('s1', 'for one')
    queuePendingContext('s2', 'for two')

    expect(drainPendingContext('s2')).toBe('for two')
    expect(drainPendingContext('s1')).toBe('for one')
  })

  it('caps the queue and keeps the newest text, not the oldest', () => {
    // The newest hint describes the session as it is now; an old one may already be stale.
    queuePendingContext('s1', 'A'.repeat(MAX_PENDING_CONTEXT_BYTES))
    queuePendingContext('s1', 'NEWEST')

    const drained = drainPendingContext('s1')
    expect(drained).not.toBeNull()
    expect(drained?.length).toBeLessThanOrEqual(MAX_PENDING_CONTEXT_BYTES)
    expect(drained?.endsWith('NEWEST')).toBe(true)
  })

  // Provenance: HAND-DERIVED. hooks_compact.ts sizes its manifest block to fill MAX_PENDING_CONTEXT_BYTES, so any hint queued before it overflowed the cap, and the tail slice delivered the end of that hint -- here half a command span -- as the head of the queue.
  it('drops an earlier hint whole rather than delivering a fragment of it when the cap forces a choice', () => {
    queuePendingContext('s1', 'Earlier hint: run `token-goat read "src/a.ts::alpha"` before editing alpha.')
    const block = `RECOVERY\n\n${'m'.repeat(MAX_PENDING_CONTEXT_BYTES - 40)}`
    queuePendingContext('s1', block)

    expect(drainPendingContext('s1')).toBe(block)
  })

  it('keeps both hints when they fit together', () => {
    queuePendingContext('s1', 'first hint')
    queuePendingContext('s1', 'm'.repeat(MAX_PENDING_CONTEXT_BYTES - 20))

    expect(drainPendingContext('s1')?.startsWith('first hint\n')).toBe(true)
  })

  it('keeps the opening lines of a single hint that outgrows the cap, cut at a line boundary', () => {
    const opening = 'Heading line that says what this hint is.'
    queuePendingContext('s1', `${opening}\n${'x'.repeat(MAX_PENDING_CONTEXT_BYTES)}`)

    expect(drainPendingContext('s1')).toBe(opening)
  })

  it('ignores empty text and an unusable session id', () => {
    queuePendingContext('s1', '   ')
    expect(drainPendingContext('s1')).toBeNull()

    expect(() => queuePendingContext('', 'text')).not.toThrow()
    expect(drainPendingContext('')).toBeNull()
  })

  it('never writes outside the sessions directory, whatever the session id looks like', () => {
    // The id arrives in hook JSON and lands in a filename. The stem sanitizer neutralizes traversal by rewriting rather than rejecting, so asserting "returns null" would pin the wrong thing -- the property that matters is where the bytes land, not what the call returns.
    for (const id of ['../../escape', '..\\..\\escape', 'a/b/c', 'a\0b', '.'.repeat(40)]) {
      expect(() => queuePendingContext(id, 'text')).not.toThrow()
      expect(() => drainPendingContext(id)).not.toThrow()
    }

    const strays: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (!full.startsWith(join(home, 'sessions'))) strays.push(full)
      }
    }
    walk(home)

    expect(strays).toEqual([])
  })
})

/** The half the storage tests above cannot see: whether a peeked hint is cleared when it was never emitted. pendingContextHandler is registered advisory, and runHook returns the first non-advisory non-pass result it meets, discarding the advisory one it was holding. While the queue was consumed at read time, that combination deleted a queued compaction manifest on any tool call where another handler also had something to return -- postBashHandler's compression and delta branches are the everyday case -- and it was gone for the rest of the session with nothing failing. Fixture provenance: HAND-DERIVED. The rewriteOutput shape is the HookOutput variant declared in src/types.ts; the probe handler stands in for any non-advisory post_tool_use handler, since what decides the outcome is runHook's advisory rule and not which handler won. */
describe('deferred hint delivery, through the real relay', () => {
  let home: string
  let prevHome: string | undefined
  let prevHarness: string | undefined

  beforeEach(() => {
    prevHome = process.env['TOKEN_GOAT_HOME']
    prevHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    home = mkdtempSync(join(tmpdir(), 'tg-pending-relay-'))
    process.env['TOKEN_GOAT_HOME'] = home
    // The queue only has a reader on a harness that drops what pre-compact returns.
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
    else process.env['TOKEN_GOAT_HOME'] = prevHome
    if (prevHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = prevHarness
    rmSync(home, { recursive: true, force: true })
  })

  it('keeps the hint queued when another handler returns the output for that call', async () => {
    const { registerHook } = await import('../src/hook_registry.js')
    const { relayInProcess } = await import('../src/relay.js')
    registerHook('post_tool_use', () => ({ hookType: 'rewriteOutput', updatedOutput: 'compressed' }), {
      toolName: 'TgPendingRewriteProbe',
    })
    queuePendingContext('relay-lost', 'MANIFEST-MARKER-ONE')

    await relayInProcess('post_tool_use', {
      session_id: 'relay-lost',
      tool_name: 'TgPendingRewriteProbe',
      tool_input: {},
      tool_response: { output: 'raw' },
    })

    expect(peekPendingContext('relay-lost')).toBe('MANIFEST-MARKER-ONE')
  })

  it('clears the hint once it is in the output, so it stays one-shot', async () => {
    const { relayInProcess } = await import('../src/relay.js')
    queuePendingContext('relay-delivered', 'MANIFEST-MARKER-TWO')

    const emitted = await relayInProcess('post_tool_use', {
      session_id: 'relay-delivered',
      tool_name: 'TgPendingPassProbe',
      tool_input: {},
      tool_response: { output: 'raw' },
    })

    expect(emitted).toContain('MANIFEST-MARKER-TWO')
    expect(peekPendingContext('relay-delivered')).toBeNull()
  })

  it('clears a hint the relay rewrote on its way out, rather than re-emitting it on every later tool call', async () => {
    const { relayInProcess } = await import('../src/relay.js')
    const { stripUnsafeSuggestions } = await import('../src/hint_suggestion_guard.js')
    // HAND-DERIVED: the `$` is the guard's own first unsafe test, applied to the shape the manifest really queues -- buildSafeToDiscardSection lists this session's cached commands, so a path with a shell metacharacter in it arrives here as ordinary content. Held as a variable so the assertion below proves the rewrite happened rather than assuming it; if the guard ever stops rewriting this line the test says so instead of passing vacuously.
    const queued = 'MANIFEST-MARKER-REWRITTEN\n- `token-goat read "src/a$b.ts::fn"` — already served'
    expect(stripUnsafeSuggestions(queued), 'the trigger must actually be rewritten, or this proves nothing').not.toBe(queued)
    queuePendingContext('relay-rewritten', queued)

    const emitted = await relayInProcess('post_tool_use', {
      session_id: 'relay-rewritten',
      tool_name: 'TgPendingPassProbe',
      tool_input: {},
      tool_response: { output: 'raw' },
    })

    expect(emitted, 'the hint still goes out, in its sanitized form').toContain('MANIFEST-MARKER-REWRITTEN')
    expect(peekPendingContext('relay-rewritten'), 'delivered text that the relay rewrote must still count as delivered').toBeNull()
  })

  it("leaves a parent's queued manifest alone when a subagent sharing its session id makes a tool call (regression: the queue was keyed on the bare session id, so the first child tool call read the parent's compaction manifest, relay then cleared it as delivered, and the parent -- the one that compacted -- received nothing)", async () => {
    const { relayInProcess } = await import('../src/relay.js')
    // HAND-DERIVED: the composite key is sessionStateKey's own documented shape, applied here rather than read back from the queue.
    queuePendingContext('parent-session', 'RECOVERY-FOR-PARENT')

    const toChild = await relayInProcess('post_tool_use', {
      session_id: 'parent-session',
      agent_id: 'child-agent',
      tool_name: 'TgPendingPassProbe',
      tool_input: {},
      tool_response: { output: 'raw' },
    })
    expect(toChild).not.toContain('RECOVERY-FOR-PARENT')
    expect(peekPendingContext('parent-session')).toBe('RECOVERY-FOR-PARENT')

    // Still reaches the session that queued it, on its own next tool call.
    const toParent = await relayInProcess('post_tool_use', {
      session_id: 'parent-session',
      tool_name: 'TgPendingPassProbe',
      tool_input: {},
      tool_response: { output: 'raw' },
    })
    expect(toParent).toContain('RECOVERY-FOR-PARENT')
    expect(peekPendingContext('parent-session')).toBeNull()
  })

  it('queues the compaction manifest on VS Code, which runs preCompact and discards its message, and delivers it once on the next tool call', async () => {
    // HAND-DERIVED: VS Code 1.146 runs the shared hooks file's preCompact entry and reads no message from it (the brief's finding, bug 5); the marker text is the recovery preamble the queue itself writes.
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'vscode'
    // The harness name is memoized per module instance and the beforeEach above had settled on copilot_cli; fresh modules re-register every handler, which clearModuleCaches would wipe.
    vi.resetModules()
    const { relayInProcess } = await import('../src/relay.js')
    const { MANIFEST_RECOVERY_PREAMBLE } = await import('../src/manifest.js')
    const sessionId = 'vscode-compaction'
    // A project-shaped path the manifest keeps (it drops OS temp paths); recordFileRead only stats it. HAND-DERIVED from tests/hooks_compact.test.ts::makeTmpFile.
    const { recordFileRead } = await import('../src/session.js')
    // The relay would otherwise seed its own session from the payload and read a different ledger than this read lands in.
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', sessionId)
    recordFileRead(join(process.platform === 'win32' ? 'C:/proj' : '/proj', 'src', 'vscode_compaction_probe.ts'))

    const atCompaction = await relayInProcess('pre_compact', { session_id: sessionId, cwd: process.platform === 'win32' ? 'C:/proj' : '/proj', hook_event_name: 'PreCompact', trigger: 'auto' })
    expect(atCompaction, 'nothing for VS Code to discard').not.toContain(MANIFEST_RECOVERY_PREAMBLE)
    expect(peekPendingContext(sessionId), `after pre_compact the relay answered: ${atCompaction}`).toContain(MANIFEST_RECOVERY_PREAMBLE)

    const first = await relayInProcess('post_tool_use', { session_id: sessionId, tool_name: 'TgPendingPassProbe', tool_input: {}, tool_response: { output: 'raw' } })
    expect(first).toContain(MANIFEST_RECOVERY_PREAMBLE)
    const second = await relayInProcess('post_tool_use', { session_id: sessionId, tool_name: 'TgPendingPassProbe', tool_input: {}, tool_response: { output: 'raw' } })
    expect(second, 'one delivery only').not.toContain(MANIFEST_RECOVERY_PREAMBLE)
    expect(peekPendingContext(sessionId)).toBeNull()
  })
})
