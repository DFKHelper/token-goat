/** The failed-call handler loads on the first failed call, not at hook start (tests/guards/dist_chunks_deduped.test.ts keeps it out of the eager set). Both hosts' failed-call payloads still reach it through the built bundle: the second identical failure of a session gets the repeat notice, the first stays silent. Provenance: the Claude Code payload is CAPTURE (tests/fixtures/claude_code_2_1_281/bash_failure.json, Claude Code 2.1.281) with its error replaced by HAND-DERIVED text; the Copilot payload is FORMAT-DERIVED as in tests/copilot_shim_failure_hints.test.ts (PostToolUseFailureHookInput: toolName, toolArgs, error). */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { HOOKS_SCRIPT_FILE, installCopilotHooksFile } from '../src/bridges/copilot_cli_install.js'
import { BUNDLE, runBundle, tgIsolatedEnv } from './helpers/bundle.js'
import { CAPTURED_FAILURE } from './helpers/recovery_pairs_fixtures.js'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-failure-deferred-')))
const proj = join(home, 'proj')
const hooksDir = join(home, 'hooks')
mkdirSync(proj, { recursive: true })
installCopilotHooksFile(hooksDir, 'copilot')
const env = tgIsolatedEnv(home, { TOKEN_GOAT_HOME: home })
afterAll(() => rmSync(home, { recursive: true, force: true }))

const NOTICE = 'just failed with the same error as an earlier call this session'
const ERROR = 'Exit code 7\nflux capacitor offline: reactor 88 refused the call'

function claude(sessionId: string): string {
  const payload = { ...CAPTURED_FAILURE, session_id: sessionId, cwd: proj, error: ERROR }
  const res = runBundle(['hook', 'post_tool_use_failure'], { cwd: proj, env, input: JSON.stringify(payload), timeout: 60_000 })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout
}

/** Copilot CLI stamps each event with its own time, and src/vscode_duplicate.ts answers one event once per session, event, timestamp and call, so each call here takes the next millisecond. HAND-DERIVED: that module's standing-down rule. */
let stamp = 1_780_000_000_000

function copilot(sessionId: string): string {
  const payload = { sessionId, timestamp: stamp++, cwd: proj, toolName: 'bash', toolArgs: { command: 'make flux', description: 'run' }, error: ERROR }
  const res = spawnSync(process.execPath, [join(hooksDir, HOOKS_SCRIPT_FILE), 'postToolUseFailure', BUNDLE], { cwd: proj, env, input: JSON.stringify(payload), encoding: 'utf8', timeout: 90_000 })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout
}

describe('the failed-call handler, loaded on first use', () => {
  it('answers a repeated Claude Code failure with the repeat notice and the first one with none', () => {
    expect(claude('deferred-claude')).not.toContain(NOTICE)
    expect(claude('deferred-claude')).toContain(NOTICE)
  })

  it('answers a repeated Copilot CLI failure the same way', () => {
    expect(copilot('deferred-copilot')).not.toContain(NOTICE)
    expect(copilot('deferred-copilot')).toContain(NOTICE)
  })
})
