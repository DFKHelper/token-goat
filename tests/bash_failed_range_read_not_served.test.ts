// A `sed -n 'A,Bp'` read that failed, or printed nothing, showed the model no lines, so a ranged Read of those lines must not be refused as already served. HAND-DERIVED: the failure shapes are the exit codes and empty stdout a shell reports, read off the post hook's own extractors (extractExitCode, extractBashOutput), not off what the range recorder writes.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { relayInProcess } from '../src/relay.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const LINE_COUNT = 120
const ORIGINAL = Array.from({ length: LINE_COUNT }, (_, i) => `export const v${i + 1} = ${i + 1}`)
const ALREADY_READ = /already read lines/i

let project: string
let seq = 0
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of ['TOKEN_GOAT_HARNESS_OVERRIDE', 'CLAUDE_CODE_SESSION_ID']) savedEnv[key] = process.env[key]
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  project = mkdtempSync(nonTempPrefix('tg-failed-range-'))
})

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(project, { recursive: true, force: true })
})

function newSessionId(): string {
  seq += 1
  return `failed-range-${seq}-${Math.random().toString(36).slice(2, 10)}`
}

/** One Bash round trip through both hooks. The post hook gets the exit code and stdout the shell would report; returns what the pre hook emitted. */
async function sedRange(sid: string, file: string, start: number, end: number, exitCode: number, stdout: string): Promise<string> {
  const command = `sed -n '${start},${end}p' ${file.split(/[\\/]/).pop()}`
  const base = { session_id: sid, cwd: project, permission_mode: 'default', tool_name: 'Bash', tool_input: { command }, tool_use_id: `toolu_failed_${seq}_${start}_${end}` }
  const emitted = await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse' })
  await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_response: { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false, exit_code: exitCode } })
  return emitted
}

function makeFile(): string {
  const file = join(project, 'app.ts')
  writeFileSync(file, ORIGINAL.join('\n'))
  return file
}

describe('a sed range that failed or printed nothing is not recorded as served', () => {
  const printed = ORIGINAL.slice(0, 20).join('\n') + '\n'

  it('a range whose command exited non-zero does not make the same range overlap on the next read', async () => {
    const sid = newSessionId()
    const file = makeFile()
    await sedRange(sid, file, 1, 20, 1, '')
    expect(await sedRange(sid, file, 1, 20, 0, printed)).not.toMatch(ALREADY_READ)
  })

  it('a range the host reports as a failure does not make the same range overlap on the next read', async () => {
    const sid = newSessionId()
    const file = makeFile()
    const command = `sed -n '1,20p' ${file.split(/[\\/]/).pop()}`
    const base = { session_id: sid, cwd: project, permission_mode: 'default', tool_name: 'Bash', tool_input: { command }, tool_use_id: `toolu_failed_fail_${seq}` }
    await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse' })
    await relayInProcess('post_tool_use_failure', { ...base, hook_event_name: 'PostToolUseFailure', error: 'Exit code 1' })
    expect(await sedRange(sid, file, 1, 20, 0, printed)).not.toMatch(ALREADY_READ)
  })

  // FORMAT-DERIVED: Claude Code's PowerShell tool takes the same `command` input and sends the same PostToolUseFailure envelope as Bash, and src/hooks_bash.ts registers the booking pre hook for both tool names.
  it('a PowerShell range the host reports as a failure does not make the same range overlap on the next read', async () => {
    const sid = newSessionId()
    const file = makeFile()
    const command = `sed -n '1,20p' ${file.split(/[\\/]/).pop()}`
    const base = { session_id: sid, cwd: project, permission_mode: 'default', tool_name: 'PowerShell', tool_input: { command }, tool_use_id: `toolu_failed_ps_${seq}` }
    await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse' })
    await relayInProcess('post_tool_use_failure', { ...base, hook_event_name: 'PostToolUseFailure', error: 'Exit code 1' })
    const retry = { ...base, tool_use_id: `toolu_failed_ps_retry_${seq}` }
    expect(await relayInProcess('pre_tool_use', { ...retry, hook_event_name: 'PreToolUse' })).not.toMatch(ALREADY_READ)
  })

  it('a range that printed nothing does not make the same range overlap on the next read', async () => {
    const sid = newSessionId()
    const file = makeFile()
    await sedRange(sid, file, 1, 20, 0, '')
    expect(await sedRange(sid, file, 1, 20, 0, printed)).not.toMatch(ALREADY_READ)
  })

  it('control: a range that printed its lines makes the same range overlap on the next read', async () => {
    const sid = newSessionId()
    const file = makeFile()
    await sedRange(sid, file, 1, 20, 0, printed)
    expect(await sedRange(sid, file, 1, 20, 0, printed)).toMatch(ALREADY_READ)
  })
})
