/** `token-goat hook pre_tool_use` on the built bundle, given a whole payload on a stdin pipe the harness never closes. The in-process rows in stdin_json.test.ts prove the read resolves after its idle window; only a spawned process shows whether the process then EXITS instead of staying alive on the referenced pipe. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { BUNDLE, tgIsolatedEnv } from './helpers/bundle.js'

let home: string
const started: ChildProcess[] = []

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-open-stdin-'))
})

afterEach(() => {
  for (const child of started.splice(0)) endTree(child)
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

/** End the child and everything it started, by the pid this test recorded. */
function endTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true })
  else child.kill('SIGKILL')
}

// FORMAT-DERIVED: the Claude Code shape is tool_name/tool_input (src/hooks_cli.ts normalizePayload); the Copilot CLI shape is toolName/toolArgs, as tests/hook_watchdog.test.ts sends it.
const PAYLOADS: ReadonlyArray<readonly [string, object]> = [
  ['Claude Code', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 'open-stdin-claude' }],
  ['Copilot CLI', { toolName: 'bash', toolArgs: { command: 'ls' }, session_id: 'open-stdin-copilot' }],
]

describe('hook with a whole payload on a stdin that never closes (built bundle)', () => {
  it.each(PAYLOADS)('%s payload: answers and exits instead of staying alive on the open pipe', async (_host, payload) => {
    const child = spawn(process.execPath, [BUNDLE, 'hook', 'pre_tool_use'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: tgIsolatedEnv(home, { TOKEN_GOAT_HOME: path.join(home, 'tg') }),
      windowsHide: true,
    })
    started.push(child)
    let stdout = ''
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify(payload))
    // The pipe stays open: no end(), no close. A process that stays alive never settles this promise; the test's own timeout is the deadline and afterEach ends the tree.
    await new Promise<void>((resolve) => child.on('exit', () => resolve()))
    expect(stdout.trim().length).toBeGreaterThan(0)
  }, 60_000)
})
