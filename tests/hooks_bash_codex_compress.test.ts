/** Codex CLI and the Bash compression rewrite: commands whose output a script parses are left alone, a long build keeps the 7200 s bound, a command that keeps running is never wrapped, cmd.exe lines are skipped on Windows, and a remote target gets no rewrite. */
import * as fs from 'node:fs'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

const _testConfigPath = tempConfigPath('tg-codex-compress-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

import { invalidateConfigCache } from '../src/config.js'
import type { HookEvent } from '../src/hook_registry.js'
import type { HookOutput } from '../src/types.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Provenance: HAND-DERIVED. The payload shape is the one hooks_cli.ts stamps (`_tg_harness`); Codex sends no `timeout` and no shell name (P30 report, bugs 2, 3, 5, 10).
function event(command: string, harness: string, extra: Record<string, unknown> = {}): HookEvent {
  return makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: 's', raw: { tool_name: 'Bash', tool_input: { command }, _tg_harness: harness, ...extra } })
}

function rewritten(out: HookOutput): string | null {
  return out.hookType === 'rewriteInput' ? String(out.updatedInput['command']) : null
}

const ORIG_BC = process.env['TOKEN_GOAT_BASH_COMPRESS']
beforeEach(() => {
  fs.rmSync(_testConfigPath, { force: true })
  delete process.env['TOKEN_GOAT_BASH_COMPRESS']
  invalidateConfigCache()
})
afterEach(() => {
  if (ORIG_BC === undefined) delete process.env['TOKEN_GOAT_BASH_COMPRESS']
  else process.env['TOKEN_GOAT_BASH_COMPRESS'] = ORIG_BC
  invalidateConfigCache()
})
afterAll(() => {
  fs.rmSync(_testConfigPath, { force: true })
})

describe('Codex output a script parses is not rewritten', () => {
  const scripted = ['grep -rn foo src', 'rg foo src', 'git grep foo', 'findstr /s foo *.ts', 'Select-String -Path a.txt -Pattern foo', 'ls -la', 'find . -name x', 'fd foo', 'dir', 'tree', 'git ls-files', 'gh api repos/o/r/pulls', 'gh pr list --json number', 'kubectl get pods --format json', 'jq . a.json']
  it.each(scripted)('leaves `%s` alone on Codex', (command) => {
    expect(rewritten(preBashHandler(event(command, 'codex')))).toBeNull()
  })

  it('still rewrites test and build output on Codex', () => {
    expect(rewritten(preBashHandler(event('cargo build', 'codex')))).toContain('token-goat compress')
    expect(rewritten(preBashHandler(event('npm test', 'codex')))).toContain('token-goat compress')
  })

  it('rewrites a search on Claude Code as before', () => {
    for (const command of ['rg foo src', 'gh api repos/o/r/pulls', 'dir']) expect(rewritten(preBashHandler(event(command, 'claude'))), command).toContain('token-goat compress')
  })
})

describe('Codex rewrite timeout and long-running commands', () => {
  it('gives a rewritten Codex command and a Claude Code command that names no timeout the 7200 s bound', () => {
    expect(rewritten(preBashHandler(event('cargo build', 'codex')))).toContain('--timeout 7200')
    expect(rewritten(preBashHandler(event('cargo build', 'claude')))).toContain('--timeout 7200')
  })

  it('keeps a Claude Code call that names its own timeout, and every other host, at the configured 600 s', () => {
    const named = makeHookEvent({ toolName: 'Bash', toolInput: { command: 'cargo build', timeout: 120000 }, sessionId: 's', raw: { tool_name: 'Bash', _tg_harness: 'claude' } })
    expect(rewritten(preBashHandler(named))).toContain('--timeout 600')
    expect(rewritten(preBashHandler(event('cargo build', 'copilot_cli')))).toContain('--timeout 600')
  })

  it('lets a timeout the user wrote in config.toml win over the 7200 s bound on Claude Code', () => {
    fs.writeFileSync(_testConfigPath, '[bash_compress]\ntimeout_seconds = 900\n')
    invalidateConfigCache()
    expect(rewritten(preBashHandler(event('cargo build', 'claude')))).toContain('--timeout 900')
    fs.writeFileSync(_testConfigPath, '[bash_compress]\ntimeout_seconds = 600\n')
    invalidateConfigCache()
    expect(rewritten(preBashHandler(event('cargo build', 'claude')))).toContain('--timeout 600')
  })

  it.each(['npm run dev', 'npm start', 'yarn serve', 'pnpm watch', 'vite serve', 'cargo watch -x test'])('never rewrites `%s` on Codex', (command) => {
    expect(rewritten(preBashHandler(event(command, 'codex')))).toBeNull()
  })
})

describe('Codex on Windows skips lines cmd.exe or a quote would break', () => {
  const realPlatform = process.platform
  afterEach(() => Object.defineProperty(process, 'platform', { value: realPlatform }))
  const skipped = ['"C:\\tools\\cargo.exe" build', 'echo %PATH%', 'cargo build --target-dir %TMP%', 'copy a b', 'type a.txt', 'del a.txt']
  it.each(skipped)('leaves `%s` alone', (command) => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    expect(rewritten(preBashHandler(event(command, 'codex')))).toBeNull()
  })

  it.skipIf(process.platform !== 'win32')('still rewrites a plain build line there', () => {
    expect(rewritten(preBashHandler(event('cargo build', 'codex')))).toContain('token-goat compress')
  })
})

describe('a remote tool target', () => {
  it('passes with no rewrite when the payload says the target is remote', () => {
    const out = preBashHandler(event('cargo build', 'codex', { tool_target_is_remote: true }))
    expect(out.hookType).toBe('pass')
  })

  it('rewrites as before when the flag is false or absent', () => {
    expect(rewritten(preBashHandler(event('cargo build', 'codex', { tool_target_is_remote: false })))).toContain('token-goat compress')
    expect(rewritten(preBashHandler(event('cargo build', 'claude')))).toContain('token-goat compress')
  })
})
