/** A failed Edit prints no text of an env file, whatever the file is called (.env, .envrc, prod.env), and still advises for a source file such as environment.ts. Provenance: the Claude Code error wordings and payload keys are FORMAT-DERIVED from tests/fixtures/claude_code_2_1_281/edit_multiple_matches.json and edit_not_found.json (rows in PROVENANCE.tsv); the "Claude Code" rows pin the handler to the payload shape it would get, an assumption not a capture, since that host sent no failure hook for a failed Edit in the captured sessions; the Copilot CLI payload is the canonical path/old_str/new_str shape from src/hook_adapters.ts and its multiple-match wording is HAND-DERIVED; the env file names follow isDotenvPath in src/dotenv_redact.ts; the value is invented and sits under a key name no secret pattern matches, so only the file-name rule can hide it. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { diagnoseEditFailure, loadNearMiss } from '../src/hooks_tool_failure.js'

const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'claude_code_2_1_281', name), 'utf8')) as Record<string, unknown>
const MULTIPLE = fixture('edit_multiple_matches.json')
const NOT_FOUND = fixture('edit_not_found.json')
const claudeError = (payload: Record<string, unknown>): string => payload['error'] as string
const COPILOT_MULTIPLE = 'Multiple matches found for old_str'
const COPILOT_NOT_FOUND = 'No match found'
const VALUE = 'plumtreeforty'

const dir = mkdtempSync(join(tmpdir(), 'tg-env-names-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeAll(loadNearMiss)
let counter = 0
function fileWith(body: string, name: string): string {
  counter += 1
  const folder = join(dir, `d${counter}`)
  mkdirSync(folder, { recursive: true })
  const path = join(folder, name)
  writeFileSync(path, body, 'utf8')
  return path
}

function editEvent(toolInput: Record<string, unknown>): HookEvent {
  return { eventName: 'post_tool_use_failure', toolName: 'Edit', toolInput, sessionId: 'env-names', agentId: undefined, raw: { session_id: 'env-names', tool_name: 'Edit', tool_input: toolInput } }
}
const claudeEdit = (payload: Record<string, unknown>, path: string, oldString: string): HookEvent => editEvent({ ...(payload['tool_input'] as Record<string, unknown>), file_path: path, old_string: oldString })
const copilotEdit = (path: string, oldStr: string): HookEvent => editEvent({ path, old_str: oldStr, new_str: 'x' })

const DUPLICATED = `A=1\nDATABASE_PASS=${VALUE}\nB=2\nDATABASE_PASS=${VALUE}\nC=3\n`
const TRAILING = `ALPHA=1  \nDATABASE_PASS=${VALUE}\t\nZ=1\n`

describe('a failed edit of an env file prints none of its text', () => {
  for (const name of ['.envrc', 'prod.env', '.env']) {
    it(`${name}: Claude Code and Copilot CLI payloads, more than one match`, () => {
      const old = `DATABASE_PASS=${VALUE}`
      const claude = diagnoseEditFailure(claudeEdit(MULTIPLE, fileWith(DUPLICATED, name), old), claudeError(MULTIPLE)) ?? ''
      const copilot = diagnoseEditFailure(copilotEdit(fileWith(DUPLICATED, name), old), COPILOT_MULTIPLE) ?? ''
      for (const out of [claude, copilot]) {
        expect(out).toContain('matched 2 times')
        expect(out).not.toContain('untrusted-file-content')
        expect(out).not.toContain(VALUE)
        expect(out).not.toContain('B=2')
      }
    })

    it(`${name}: Claude Code and Copilot CLI payloads, one near miss`, () => {
      const old = `ALPHA=1\nDATABASE_PASS=${VALUE}`
      const claude = diagnoseEditFailure(claudeEdit(NOT_FOUND, fileWith(TRAILING, name), old), claudeError(NOT_FOUND)) ?? ''
      const copilot = diagnoseEditFailure(copilotEdit(fileWith(TRAILING, name), old), COPILOT_NOT_FOUND) ?? ''
      for (const out of [claude, copilot]) {
        expect(out).not.toContain('untrusted-file-content')
        expect(out).not.toContain('Z=1')
      }
    })
  }

  it('environment.ts is a source file and still gets the on-disk text', () => {
    const body = `const a = 1\nconst b = 2\nconst a = 1\n`
    const claude = diagnoseEditFailure(claudeEdit(MULTIPLE, fileWith(body, 'environment.ts'), 'const a = 1'), claudeError(MULTIPLE)) ?? ''
    const copilot = diagnoseEditFailure(copilotEdit(fileWith(body, 'environment.ts'), 'const a = 1'), COPILOT_MULTIPLE) ?? ''
    for (const out of [claude, copilot]) {
      expect(out).toContain('untrusted-file-content')
      expect(out).toContain('const b = 2')
    }
  })
})
