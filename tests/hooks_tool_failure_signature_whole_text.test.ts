// A new build error must not be called a repeat of the last one because both start with the same warnings (w462). Fixture provenance: the Claude Code payload keys (`session_id`, `tool_name`, `error`, `is_interrupt`, `duration_ms`) are those the header of src/hooks_tool_failure.ts records from a capture on Claude Code 2.1.281 (FORMAT-DERIVED from that header and from tests/fixtures/claude_code_2_1_281/bash_failure.json); the Copilot CLI payload keys (`sessionId`, `timestamp`, `toolName`, `toolArgs`, `error`) follow tests/hooks_tool_failure_deferred.test.ts (FORMAT-DERIVED). The compiler text follows the gcc `file:line:col: severity: text` form (FORMAT-DERIVED, https://gcc.gnu.org/onlinedocs/gcc/Diagnostic-Message-Formatting-Options.html). No test here reads a clock: each Copilot call takes its own stamp from a counter.

import { describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { failureSignature, postToolUseFailureHandler } from '../src/hooks_tool_failure.js'

let counter = 0
function uniqueSession(): string {
  counter += 1
  return `sig-whole-${process.pid}-${counter}`
}

const WARNINGS = Array.from({ length: 12 }, (_, i) => `src/net/part${i}.c:${i}:5: warning: unused variable "slot${i}" [-Wunused-variable]`).join('\n')
const ERROR_A = 'src/core/frame.c:98:12: error: "struct frame" has no member named "width"'
const ERROR_B = 'src/core/pack.c:41:3: error: implicit declaration of function "unpack_header"'

function claudeEvent(sessionId: string, error: string): HookEvent {
  return {
    eventName: 'post_tool_use_failure',
    toolName: 'Bash',
    toolInput: { command: 'make' },
    sessionId,
    agentId: undefined,
    raw: { session_id: sessionId, tool_name: 'Bash', tool_input: { command: 'make' }, error, is_interrupt: false, duration_ms: 1234 },
  }
}

let stamp = 1_780_000_000_000
function copilotEvent(sessionId: string, error: string): HookEvent {
  stamp += 1
  return {
    eventName: 'post_tool_use_failure',
    toolName: 'bash',
    toolInput: { command: 'make' },
    sessionId,
    agentId: undefined,
    raw: { sessionId, timestamp: stamp, toolName: 'bash', toolArgs: { command: 'make' }, error },
  }
}

const HOSTS: Array<[string, (session: string, error: string) => HookEvent]> = [
  ['Claude Code', claudeEvent],
  ['Copilot CLI', copilotEvent],
]

describe.each(HOSTS)('repeat notice on %s', (_host, make) => {
  it('a different error after the same first 200 characters is not a repeat', () => {
    expect(WARNINGS.length).toBeGreaterThan(400)
    const session = uniqueSession()
    expect(postToolUseFailureHandler(make(session, `${WARNINGS}\n${ERROR_A}`)).hookType).toBe('pass')
    expect(postToolUseFailureHandler(make(session, `${WARNINGS}\n${ERROR_B}`)).hookType).toBe('pass')
  })

  it('the same long failure twice still gives the repeat notice', () => {
    const session = uniqueSession()
    expect(postToolUseFailureHandler(make(session, `${WARNINGS}\n${ERROR_A}`)).hookType).toBe('pass')
    expect(postToolUseFailureHandler(make(session, `${WARNINGS}\n${ERROR_A}`)).hookType).toBe('context')
  })

  it('the same failure whose later text differs only in times and durations still gives the repeat notice', () => {
    const session = uniqueSession()
    const run = (clock: string, took: string): string => `${WARNINGS}\n${ERROR_A}\nfinished at ${clock} after ${took}\nreal 0m${took}`
    expect(postToolUseFailureHandler(make(session, run('2026-12-28T21:03:35Z', '3.2s'))).hookType).toBe('pass')
    expect(postToolUseFailureHandler(make(session, run('2026-12-28T21:09:50Z', '4.7s'))).hookType).toBe('context')
  })
})

describe('failureSignature on a very large text', () => {
  it('still tells two errors apart at either end of a text of several megabytes', () => {
    const filler = `${WARNINGS}\n`.repeat(40_000)
    expect(filler.length).toBeGreaterThan(3_000_000)
    const a = failureSignature('Bash', `${filler}${ERROR_A}`)
    const b = failureSignature('Bash', `${filler}${ERROR_B}`)
    expect(a).not.toBe(b)
    expect(failureSignature('Bash', `${ERROR_A}\n${filler}`)).not.toBe(failureSignature('Bash', `${ERROR_B}\n${filler}`))
  })

  it('keeps the signature of a text that fits in 200 characters as it was', () => {
    expect(failureSignature('Read', 'no such   file\n')).toBe('Read :: no such file')
  })
})
