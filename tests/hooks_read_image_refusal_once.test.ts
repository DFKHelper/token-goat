// Provenance: FORMAT-DERIVED from the wire keys src/relay.ts buildEvent documents (Claude Code tool_name, tool_input, session_id, agent_id) and Copilot CLI toolName with toolArgs as a JSON string.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

const _testConfigPath = tempConfigPath('tg-image-refusal-once-config.toml')

// vi.mock is hoisted -- keeps configPath() off the shared per-worker config file.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    configPath: () => _testConfigPath,
  }
})

// relayInProcess: Claude Code wire. runAdapter: Copilot CLI shim. Both reach the real hook registry.
import { runAdapter } from '../src/hook_adapters.js'
import { relayInProcess } from '../src/relay.js'

const tmpDirs: string[] = []
const savedHarnessOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
const savedHooksDir = process.env['TOKEN_GOAT_COPILOT_HOOKS_DIR']

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

function makeImage(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-image-refusal-'))
  tmpDirs.push(dir)
  const filePath = path.join(dir, name)
  fs.writeFileSync(filePath, 'pixels')
  return filePath
}

function newSessionId(label: string): string {
  return `img-refuse-${label}-${Math.random().toString(36).slice(2)}`
}

function claudeRead(sessionId: string, filePath: string, agentId?: string): Promise<string> {
  return relayInProcess('pre_tool_use', {
    tool_name: 'Read',
    tool_input: { file_path: filePath },
    session_id: sessionId,
    ...(agentId !== undefined ? { agent_id: agentId } : {}),
  })
}

async function copilotView(sessionId: string, filePath: string, agentId?: string): Promise<string> {
  const payload = {
    toolName: 'view',
    toolArgs: JSON.stringify({ path: filePath }),
    sessionId,
    workingDirectory: path.dirname(filePath),
    ...(agentId !== undefined ? { agentId } : {}),
  }
  const io = {
    early: (): number => 0,
    relay: (event: string, body: unknown, waitMs?: number) => relayInProcess(event, body, waitMs),
  }
  return (await runAdapter('copilot_cli', { event: 'preToolUse', input: JSON.stringify(payload) }, io)).stdout
}

function refused(wire: string): boolean {
  return wire.includes('Image gate')
}

function blocked(wire: string): boolean {
  return /"(decision|permissionDecision)":\s*"(block|deny)"/.test(wire)
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  restoreEnv('TOKEN_GOAT_HARNESS_OVERRIDE', savedHarnessOverride)
  restoreEnv('TOKEN_GOAT_COPILOT_HOOKS_DIR', savedHooksDir)
})

describe('image gate refuses an image path once per session, then lets the next read through', () => {
  it('Claude Code Read: the first Read is refused, the second Read of the same path passes', async () => {
    const imagePath = makeImage('claude-refuse-once.png')
    const sessionId = newSessionId('claude')
    const first = await claudeRead(sessionId, imagePath)
    expect(refused(first)).toBe(true)
    expect(blocked(await claudeRead(sessionId, imagePath))).toBe(false)
    expect(first).toContain('a second Read is allowed')
  })

  it('Copilot CLI view: the first view is refused, the second view of the same path passes', async () => {
    const imagePath = makeImage('copilot-refuse-once.png')
    const sessionId = newSessionId('copilot')
    const first = await copilotView(sessionId, imagePath)
    expect(refused(first)).toBe(true)
    expect(blocked(await copilotView(sessionId, imagePath))).toBe(false)
    expect(first).toContain('a second Read is allowed')
  })

  it('a refusal in the parent session does not count for a subagent, and the subagent gets its own once', async () => {
    const imagePath = makeImage('subagent-refuse-once.png')
    const sessionId = newSessionId('subagent')
    expect(refused(await copilotView(sessionId, imagePath))).toBe(true)
    expect(refused(await copilotView(sessionId, imagePath, 'sub-1'))).toBe(true)
    expect(blocked(await copilotView(sessionId, imagePath, 'sub-1'))).toBe(false)
    expect(blocked(await copilotView(sessionId, imagePath))).toBe(false)
  })
})
