/** Pre-edit pointer through the shipped dist/token-goat.mjs, spawned the way the hook runs it. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const BUNDLE = path.join(process.cwd(), 'dist', 'token-goat.mjs')
const POINTER = 'Before changing this file read: token-goat section "CLAUDE.arch.md::Security Boundaries"'
// The same text inside a JSON-encoded hook output, where each quote is escaped.
const POINTER_IN_JSON = JSON.stringify(POINTER).slice(1, -1)

let root = ''

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-archowner-bundle-'))
  fs.writeFileSync(path.join(root, 'CLAUDE.arch.md'), '# Architecture\n\n## Security Boundaries\n\nRedaction runs before any write.\n')
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

// FORMAT-DERIVED: PreToolUse stdin keys as captured in tests/fixtures/claude_code_2_1_281/edit_not_found.json
function editHook(sessionId: string, filePath: string): string {
  const payload = {
    session_id: sessionId,
    cwd: root,
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: filePath, old_string: 'token = 1', new_string: 'token = 2' },
    tool_use_id: 'toolu_arch_owner_bundle',
  }
  const run = spawnSync(process.execPath, [BUNDLE, 'hook', 'pre_tool_use'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, TOKEN_GOAT_HOOK_SERVER: '0', TOKEN_GOAT_NO_WORKER_SPAWN: '1' },
  })
  expect(run.status, run.stderr).toBe(0)
  return run.stdout
}

describe('security-boundary pointer through the built bundle', () => {
  it('names the owning heading on the first Edit, then stays silent in the same session', () => {
    const file = path.join(root, 'src', 'secret_redact.ts')
    expect(editHook('arch-owner-bundle-1', file)).toContain(POINTER_IN_JSON)
    expect(editHook('arch-owner-bundle-1', file)).not.toContain(POINTER_IN_JSON)
  })

  it('stays silent for an Edit of a path the doc does not own', () => {
    expect(editHook('arch-owner-bundle-2', path.join(root, 'src', 'render_table.ts'))).not.toContain(POINTER_IN_JSON)
  })
})
