import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkCopilotCli, checkHookShim } from '../src/cli_doctor.js'
import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { resetReadDenyCache, type ReadDenyContext } from '../src/read_deny.js'
import { clearModuleCaches } from '../src/reset.js'

let savedConfigDir: string | undefined
const roots: string[] = []

function tmp(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-read-deny-')))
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

/** A Copilot config whose preToolUse runs a stub that answers with JSON, beside a shim holding `shimText`. */
function writeInstall(proj: string, shimText: string): { configPath: string; scriptPath: string } {
  const stubPath = path.join(proj, 'stub-hook.js')
  fs.writeFileSync(stubPath, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{}'))")
  const scriptPath = path.join(proj, 'token-goat-shim.js')
  fs.writeFileSync(scriptPath, shimText)
  const configPath = path.join(proj, 'token-goat.json')
  const preToolUse = [{ type: 'command', command: `"${process.execPath}" "${stubPath}"`, timeoutSec: 60 }]
  fs.writeFileSync(configPath, JSON.stringify({ hooks: { preToolUse } }))
  return { configPath, scriptPath }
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

describe('checkCopilotCli reads through the Read-deny check', () => {
  it('warns on the refused config read, not a missing-shim failure, when the .cjs shim is absent', () => {
    const { proj, ctx } = projectDenying(['Read(token-goat.json)'])
    const configPath = path.join(proj, 'token-goat.json')
    const shimCjs = path.join(proj, 'token-goat-shim.cjs')
    const preToolUse = [{ type: 'command', command: `node "${shimCjs}"`, timeoutSec: 60 }]
    fs.writeFileSync(configPath, JSON.stringify({ hooks: { preToolUse } }))
    const result = checkCopilotCli(configPath, path.join(proj, 'token-goat-shim.js'), 'user', ctx)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('read refused')
  })

  it('warns when the host permission settings cannot be read', () => {
    const { proj, ctx } = projectDenying([])
    const { configPath, scriptPath } = writeInstall(proj, COPILOT_CLI_HOOK_SCRIPT)
    const unreadable: ReadDenyContext = {
      ...ctx,
      loadSnapshot: () => {
        throw new Error('settings unreadable')
      },
    }
    const result = checkCopilotCli(configPath, scriptPath, 'user', unreadable)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('read refused')
  })

  it('refuses the parse read when the host stops answering between the two reads', () => {
    const { proj, ctx } = projectDenying([])
    const { configPath, scriptPath } = writeInstall(proj, COPILOT_CLI_HOOK_SCRIPT)
    let loads = 0
    const flipping: ReadDenyContext = {
      ...ctx,
      loadSnapshot: () => {
        loads += 1
        if (loads > 1) throw new Error('settings unreadable')
        return { allow: [], deny: [], ask: [], blockReadsOutside: false, permissionHooks: false }
      },
    }
    const result = checkCopilotCli(configPath, scriptPath, 'user', flipping)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('read refused')
    expect(result?.message).toContain('token-goat.json')
  })

  it('warns on the refused shim read instead of comparing the shim', () => {
    const { proj, ctx } = projectDenying(['Read(token-goat-shim.js)'])
    const { configPath, scriptPath } = writeInstall(proj, COPILOT_CLI_HOOK_SCRIPT)
    const result = checkCopilotCli(configPath, scriptPath, 'user', ctx)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('read refused')
    expect(result?.message).toContain('token-goat-shim.js')
  })

  it('reports ok for a current shim when the host allows every read', () => {
    const { proj, ctx } = projectDenying([])
    const { configPath, scriptPath } = writeInstall(proj, COPILOT_CLI_HOOK_SCRIPT)
    expect(checkCopilotCli(configPath, scriptPath, 'user', ctx)?.status).toBe('ok')
  })
})

describe('checkHookShim reads through the Read-deny check', () => {
  it('warns on a denied shim instead of comparing it', () => {
    const { proj, ctx } = projectDenying(['Read(token-goat-shim.js)'])
    const { scriptPath } = writeInstall(proj, COPILOT_CLI_HOOK_SCRIPT)
    const result = checkHookShim('Copilot CLI', scriptPath, COPILOT_CLI_HOOK_SCRIPT, 'token-goat install --copilot', [], ctx)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('read refused')
  })
})
