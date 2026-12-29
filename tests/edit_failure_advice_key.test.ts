import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { postToolUseFailureHandler } from '../src/hooks_tool_failure.js'

// PROVENANCE: FORMAT-DERIVED. Claude Code sends `file_path` and `old_string` (https://code.claude.com/docs/en/hooks.md, PostToolUseFailure input); Copilot CLI's edit tool sends `path` and `old_str` and its multiple-match error names no file (src/hook_adapters.ts comment on remapToolInput). The error texts are HAND-DERIVED.
let counter = 0
function uniqueSession(): string {
  counter += 1
  return `edit-advice-key-${process.pid}-${counter}`
}

function claudeEdit(session: string, file: string, oldString: string): HookEvent {
  return {
    eventName: 'post_tool_use_failure',
    toolName: 'Edit',
    toolInput: { file_path: file, old_string: oldString },
    sessionId: session,
    agentId: undefined,
    raw: { session_id: session, tool_name: 'Edit', error: 'Multiple matches found' },
  }
}

function copilotEdit(session: string, file: string, oldString: string): HookEvent {
  return {
    eventName: 'post_tool_use_failure',
    toolName: 'edit',
    toolInput: { path: file, old_str: oldString },
    sessionId: session,
    agentId: undefined,
    raw: { session_id: session, tool_name: 'edit', error: 'Multiple matches found for old_str' },
  }
}

const HOSTS: Array<[string, (s: string, f: string, o: string) => HookEvent]> = [
  ['Claude Code', claudeEdit],
  ['Copilot CLI', copilotEdit],
]

function withTwoFiles(body: (a: string, b: string) => void): void {
  const base = join(tmpdir(), `tg-edit-key-${process.pid}-${Math.random().toString(36).slice(2)}`)
  const a = `${base}-a.txt`
  const b = `${base}-b.txt`
  writeFileSync(a, 'alpha\nalpha\nbeta\nbeta\n', 'utf8')
  writeFileSync(b, 'alpha\nalpha\nbeta\nbeta\n', 'utf8')
  try {
    body(a, b)
  } finally {
    unlinkSync(a)
    unlinkSync(b)
  }
}

describe('a failed edit is advised once per file and old string', () => {
  for (const [host, make] of HOSTS) {
    it(`${host}: two files with the same error text each get advice`, () => {
      withTwoFiles((a, b) => {
        const session = uniqueSession()
        expect(postToolUseFailureHandler(make(session, a, 'alpha')).hookType).toBe('context')
        expect(postToolUseFailureHandler(make(session, b, 'alpha')).hookType).toBe('context')
      })
    })

    it(`${host}: one file with two different old strings gets advice for both`, () => {
      withTwoFiles((a) => {
        const session = uniqueSession()
        expect(postToolUseFailureHandler(make(session, a, 'alpha')).hookType).toBe('context')
        expect(postToolUseFailureHandler(make(session, a, 'beta')).hookType).toBe('context')
      })
    })

    it(`${host}: the identical event twice is advised once`, () => {
      withTwoFiles((a) => {
        const session = uniqueSession()
        expect(postToolUseFailureHandler(make(session, a, 'alpha')).hookType).toBe('context')
        expect(postToolUseFailureHandler(make(session, a, 'alpha')).hookType).toBe('pass')
      })
    })
  }
})
