/** The modules the hook entry loads only when a call needs them (tests/guards/dist_chunks_deduped.test.ts keeps each out of the eager set) still answer through the built bundle, on a Claude Code payload and on a Copilot CLI payload. */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { HOOKS_SCRIPT_FILE, installCopilotHooksFile } from '../src/bridges/copilot_cli_install.js'
import { HOST_HOOK_TIMEOUT_MS, SHIM_FALLBACK_TIMEOUT_MS, SHIM_WATCHDOG_PARK_MS } from '../src/bridges/shim_common.js'
import * as watchdog from '../src/hook_watchdog.js'
import { BUNDLE, runBundle, tgIsolatedEnv } from './helpers/bundle.js'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-deferred-modules-')))
const proj = join(home, 'proj')
const hooksDir = join(home, 'hooks')
mkdirSync(join(proj, '.claude'), { recursive: true })
// HAND-DERIVED: Claude Code keeps a rewritten Read only when it can read the project's permission rules, so the project carries an empty rule set.
writeFileSync(join(proj, '.claude', 'settings.json'), '{}', 'utf8')
installCopilotHooksFile(hooksDir, 'copilot')
// Offline: an image Read tries OCR before the shrink, and the tesseract child would fetch language data on a cold cache.
const copilotCache = join(home, 'copilot-cache')
// FORMAT-DERIVED: Copilot names an MCP call server-tool; the name is canonicalized to mcp__server__tool only through this per-server tool cache (src/copilot_mcp_names.ts, tests/copilot_mcp_name_canonicalization.test.ts).
mkdirSync(join(copilotCache, 'mcp-tools'), { recursive: true })
writeFileSync(join(copilotCache, 'mcp-tools', 'github.json'), JSON.stringify({ serverName: 'github', updatedAt: '2026-01-01T00:00:00Z', tools: [{ name: 'list_repos', description: 'list', inputSchema: { type: 'object', properties: {} } }] }), 'utf8')
const baseEnv = tgIsolatedEnv(home, { TOKEN_GOAT_HOME: home, TOKEN_GOAT_OFFLINE: '1', COPILOT_CACHE_HOME: copilotCache })
const claudeEnv = { ...baseEnv, CLAUDE_CODE_VERSION: '2.1.0', TOKEN_GOAT_HARNESS_OVERRIDE: 'claudecode', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: String(process.pid), CLAUDE_PROJECT_DIR: proj, CLAUDE_CONFIG_DIR: join(home, 'claude-config') }
afterAll(() => rmSync(home, { recursive: true, force: true }))

let bigImage = ''
let flatScreenshotB64 = ''
beforeAll(async () => {
  // HAND-DERIVED: random noise does not compress, so the re-encode has real bytes to save; the same construction as the large fixture in tests/bridges/inprocess.test.ts.
  const side = 1200
  const noise = Buffer.alloc(side * side * 3)
  for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 256)
  bigImage = join(proj, 'big-screenshot.jpeg')
  writeFileSync(bigImage, await sharp(noise, { raw: { width: side, height: side, channels: 3 } }).jpeg({ quality: 100 }).toBuffer())
  // A flat 1920x1080 picture: a few kilobytes on the wire but past the 1568-pixel vision optimum, as a real screenshot is.
  const flat = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 250, g: 250, b: 250 } } }).png().toBuffer()
  flatScreenshotB64 = flat.toString('base64')
}, 120_000)

function claude(event: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv = claudeEnv): Record<string, unknown> {
  const res = runBundle(['hook', event], { cwd: proj, env, input: JSON.stringify({ cwd: proj, ...payload }), timeout: 90_000 })
  expect(res.status, res.stderr).toBe(0)
  return JSON.parse(res.stdout || '{}') as Record<string, unknown>
}

function copilot(event: string, payload: Record<string, unknown>): Record<string, unknown> {
  const res = spawnSync(process.execPath, [join(hooksDir, HOOKS_SCRIPT_FILE), event, BUNDLE], { cwd: proj, env: baseEnv, input: JSON.stringify({ cwd: proj, timestamp: 1_780_000_000_000, ...payload }), encoding: 'utf8', timeout: 90_000 })
  expect(res.status, res.stderr).toBe(0)
  return JSON.parse(res.stdout || '{}') as Record<string, unknown>
}

describe('the image code, loaded by the call that needs it', () => {
  // Claude Code's own Read rewrite cannot be driven here: its permission check needs the running claude process's command line (src/claude_hidden_rules.ts), so Claude is covered by the screenshot row below.
  it('shrinks a large image view on a Copilot CLI payload', () => {
    const out = copilot('preToolUse', { sessionId: 'deferred-img-copilot', toolName: 'view', toolArgs: { path: bigImage } }) as { modifiedArgs?: { path?: string } }
    expect(basename(out.modifiedArgs?.path ?? ''), JSON.stringify(out)).toMatch(/^token-goat-shrink-\d+-\d+-[a-z0-9-]+\.(jpeg|webp)$/)
  })

  it('leaves a Read of a text file alone on both payloads', () => {
    const file = join(proj, 'notes.txt')
    writeFileSync(file, 'plain text\n')
    expect(claude('pre_tool_use', { session_id: 'deferred-txt-claude', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: file } })['hookSpecificOutput']).toBeUndefined()
    expect(copilot('preToolUse', { sessionId: 'deferred-txt-copilot', toolName: 'view', toolArgs: { path: file } })['modifiedArgs']).toBeUndefined()
  })

  it('shrinks a browser screenshot result on a Claude Code payload', () => {
    const out = claude('post_tool_use', {
      session_id: 'deferred-shot-claude',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__claude-in-chrome__computer',
      tool_input: {},
      tool_response: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: flatScreenshotB64 } }],
    })
    expect(JSON.stringify(out), 'no shrunk screenshot came back').toContain('screenshot')
    expect(JSON.stringify(out).length, 'the answer still carries the full picture').toBeLessThan(flatScreenshotB64.length)
  })
})

describe('the MCP packs, loaded by a large MCP result', () => {
  // HAND-DERIVED: GitHub list items carry `node_id` and `_links` keys the GitHub pack strips (mcp_compress_packs.ts GITHUB_STRIP_EXACT_KEYS); 200 of them pass the 2000-byte floor.
  const result = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `repo-${i}`, node_id: `MDEwOlJlcG9zaXRvcnk${i}`, _links: { self: { href: `https://api.example.test/repos/${i}` } } })))
  const NOTICE = 'compressed, full via mcp-output'

  it('compresses a large GitHub result on a Claude Code payload', () => {
    const out = claude('post_tool_use', { session_id: 'deferred-mcp-claude', hook_event_name: 'PostToolUse', tool_name: 'mcp__github__list_repos', tool_input: {}, tool_response: { content: [{ type: 'text', text: result }] } })
    expect(JSON.stringify(out)).toContain(NOTICE)
    expect(JSON.stringify(out)).not.toContain('node_id')
  })

  it('compresses a large GitHub result on a Copilot CLI payload', () => {
    const out = copilot('postToolUse', { sessionId: 'deferred-mcp-copilot', toolName: 'github-list_repos', toolArgs: {}, toolResult: { resultType: 'success', textResultForLlm: result } })
    expect(JSON.stringify(out)).toContain(NOTICE)
    expect(JSON.stringify(out)).not.toContain('node_id')
  })
})

describe('the shim timing constants, read from the hook watchdog and kept equal in shim_common', () => {
  it('has one value for each constant on both sides', () => {
    // HAND-DERIVED: the delay is the host's cap minus the 1000 ms margin (WATCHDOG_MARGIN_MS) minus the uptime, here 0.
    const delay = (harness: string): number | undefined => watchdog.watchdogDelayMs({ TOKEN_GOAT_HARNESS_OVERRIDE: harness }, 0, 0)
    expect(delay('claudecode')).toBe(SHIM_FALLBACK_TIMEOUT_MS.claudecode - watchdog.WATCHDOG_MARGIN_MS)
    expect(delay('copilot')).toBe(SHIM_FALLBACK_TIMEOUT_MS.copilot - watchdog.WATCHDOG_MARGIN_MS)
    expect(delay('antigravity')).toBe(HOST_HOOK_TIMEOUT_MS.antigravity - watchdog.WATCHDOG_MARGIN_MS)
    expect(SHIM_WATCHDOG_PARK_MS).toBe(1_500)
  })
})
