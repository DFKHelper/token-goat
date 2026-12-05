// Provenance: deny shape as in cli_doctor_copilot_read_deny.test.ts; shim text is the bridge's own script.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkHookShim } from '../src/cli_doctor.js'
import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { CODEX_HOOK_SCRIPT } from '../src/bridges/codex.js'
import { resetReadDenyCache, type ReadDenyContext } from '../src/read_deny.js'
import { clearModuleCaches } from '../src/reset.js'

let savedConfigDir: string | undefined
const roots: string[] = []

function tmp(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-shim-read-deny-')))
  roots.push(dir)
  return dir
}

/** A project whose .claude/settings.json denies the given Read rules, and the context that reads it. */
function projectDenying(rules: string[]): { proj: string; ctx: ReadDenyContext } {
  const proj = tmp()
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: rules } }))
  return { proj, ctx: { cwd: proj, projectDir: proj, home: path.join(proj, 'home'), enabled: true } }
}

/** A shim beside the project holding `text`; the deny rules decide whether checkHookShim reads it. */
function writeShim(proj: string, text: string): string {
  const scriptPath = path.join(proj, 'token-goat-shim.cjs')
  fs.writeFileSync(scriptPath, text)
  return scriptPath
}

beforeEach(() => {
  savedConfigDir = process.env['CLAUDE_CONFIG_DIR']
  process.env['CLAUDE_CONFIG_DIR'] = tmp()
  resetReadDenyCache()
})

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir
  clearModuleCaches()
  resetReadDenyCache()
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('checkHookShim reads its shim through the Read-deny check, per host', () => {
  it('warns on a denied Claude Code shim instead of comparing it', () => {
    const { proj, ctx } = projectDenying(['Read(token-goat-shim.cjs)'])
    const scriptPath = writeShim(proj, CLAUDECODE_HOOK_SCRIPT)
    const result = checkHookShim('Claude Code', scriptPath, CLAUDECODE_HOOK_SCRIPT, 'token-goat install', [], ctx)
    expect(result?.status, 'a refused Claude Code shim must WARN').toBe('warn')
    expect(result?.message, 'the refusal is named').toContain('read refused')
    expect(result?.message, 'the refused shim is named').toContain('token-goat-shim.cjs')
  })

  it('warns on a denied Codex shim instead of comparing it', () => {
    const { proj, ctx } = projectDenying(['Read(token-goat-shim.cjs)'])
    const scriptPath = writeShim(proj, CODEX_HOOK_SCRIPT)
    const result = checkHookShim('Codex CLI', scriptPath, CODEX_HOOK_SCRIPT, 'token-goat install --codex', [], ctx)
    expect(result?.status, 'a refused Codex shim must WARN').toBe('warn')
    expect(result?.message, 'the refusal is named').toContain('read refused')
    expect(result?.message, 'the refused shim is named').toContain('token-goat-shim.cjs')
  })

  it('reports a current Claude Code shim ok when the deny names a different file', () => {
    const { proj, ctx } = projectDenying(['Read(token-goat-shim.js)'])
    const scriptPath = writeShim(proj, CLAUDECODE_HOOK_SCRIPT)
    const result = checkHookShim('Claude Code', scriptPath, CLAUDECODE_HOOK_SCRIPT, 'token-goat install', [], ctx)
    expect(result?.status, 'a deny on another file must not refuse this shim').toBe('ok')
  })

  it('reports a current Codex shim ok when the deny names a different file', () => {
    const { proj, ctx } = projectDenying(['Read(token-goat-shim.js)'])
    const scriptPath = writeShim(proj, CODEX_HOOK_SCRIPT)
    const result = checkHookShim('Codex CLI', scriptPath, CODEX_HOOK_SCRIPT, 'token-goat install --codex', [], ctx)
    expect(result?.status, 'a deny on another file must not refuse this shim').toBe('ok')
  })
})
