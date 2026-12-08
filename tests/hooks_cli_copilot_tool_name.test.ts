import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copilotCliMcpToolsDir } from '../src/copilot_home.js'
import { resetCopilotMcpToolNameCache } from '../src/copilot_mcp_names.js'
import { runAdapter } from '../src/hook_adapters.js'
import { normalizePayload } from '../src/hooks_cli.js'

// CAPTURE: tests/fixtures/copilot_cli_1_0_88/C1a-005-postToolUse-view.json (PROVENANCE.tsv)
const VIEW_CAPTURE = fileURLToPath(new URL('./fixtures/copilot_cli_1_0_88/C1a-005-postToolUse-view.json', import.meta.url))
const ENV_KEYS = ['COPILOT_HOME', 'COPILOT_CACHE_HOME', 'TOKEN_GOAT_HARNESS_OVERRIDE', 'TOKEN_GOAT_COPILOT_HOOKS_DIR']

// The relay stub receives its payload as unknown: JSON text or an object, depending on the adapter path.
function relayedObject(payload: unknown): Record<string, unknown> {
  if (typeof payload === 'string') return JSON.parse(payload) as Record<string, unknown>
  return payload as Record<string, unknown>
}

describe('Copilot camel-case toolName normalization', () => {
  it('leaves a Claude Code snake_case tool_name unchanged', () => {
    expect(normalizePayload({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } }, 'claude')['tool_name']).toBe('Read')
  })

  it('maps the captured Copilot view payload to Read on copilot_cli', () => {
    const captured = JSON.parse(fs.readFileSync(VIEW_CAPTURE, 'utf8')) as Record<string, unknown>
    expect(captured['toolName']).toBe('view')
    expect(normalizePayload(captured, 'copilot_cli')['tool_name']).toBe('Read')
  })

  // HAND-DERIVED: a bare toolName, to test harness gating rather than payload shape.
  it('maps a bare toolName on the default harness', () => {
    expect(normalizePayload({ toolName: 'view', toolArgs: { path: 'a.ts' } })['tool_name']).toBe('Read')
  })

  it('does not map a bare toolName on codex', () => {
    expect(normalizePayload({ toolName: 'view', toolArgs: { path: 'a.ts' } }, 'codex')['tool_name']).toBeUndefined()
  })
})

describe('Copilot MCP tool names on both hook paths', () => {
  const saved: Record<string, string | undefined> = {}
  let root = ''

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-mcp-names-'))
    process.env['COPILOT_HOME'] = path.join(root, 'home')
    process.env['COPILOT_CACHE_HOME'] = root
    fs.mkdirSync(copilotCliMcpToolsDir(), { recursive: true })
    // HAND-DERIVED: hook_adapters, hooks_cli canonicalize alike. Wire format: tests/copilot_mcp_tools.test.ts
    const cache = { serverName: 'github', updatedAt: '2026-01-01T00:00:00.000Z', tools: [{ name: 'create_issue' }] }
    fs.writeFileSync(path.join(copilotCliMcpToolsDir(), 'github.json'), JSON.stringify(cache))
    resetCopilotMcpToolNameCache()
  })

  afterEach(() => {
    resetCopilotMcpToolNameCache()
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  it.each([
    ['github-create_issue', 'mcp__github__create_issue'],
    ['view', 'Read'],
  ])('resolves %s to %s through hooks_cli and hook_adapters alike', async (toolName, expected) => {
    const input = JSON.stringify({ toolName, toolArgs: {} })
    const relayed: Record<string, unknown>[] = []
    await runAdapter('copilot_cli', { event: 'preToolUse', input }, {
      early: () => 0,
      relay: async (_event, payload) => {
        relayed.push(relayedObject(payload))
        return '{}'
      },
    })
    expect(relayed[0]?.['tool_name']).toBe(expected)
    expect(normalizePayload(JSON.parse(input) as Record<string, unknown>, 'copilot_cli')['tool_name']).toBe(expected)
  })
})
