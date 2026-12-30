/** Codex gets the session start text: install wires SessionStart, uninstall takes it away, a config without it counts as not installed, and the answer stays within Codex's hook-output limit. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

// HAND-DERIVED: a resume packet far longer than any host's limit, so the cut the answer takes is the only thing the row measures.
vi.mock('../src/resume.js', () => ({ buildResumePacket: vi.fn(async () => `${'resume line\n'.repeat(1500)}`) }))

import * as os from 'node:os'

import { parse, stringify } from 'smol-toml'

import { codexConfigPath, computeCodexHookHash, installCodex, isCodexInstalled, uninstallCodex } from '../src/bridges/codex_install.js'
import { codexTrustConfigPath } from '../src/purge.js'
import { sessionStartOutput } from '../src/hooks_session_start.js'
import type { HookEvent } from '../src/hook_registry.js'
import { withHarnessOverride } from './helpers/harness-env.js'

type Cfg = { hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }> | Record<string, { trusted_hash?: string }>> }

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-sessionstart-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
})

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

const readCfg = (): Cfg => parse(fs.readFileSync(codexConfigPath(), 'utf8')) as Cfg
const groupsOf = (cfg: Cfg, event: string): Array<{ matcher?: string; hooks: Array<{ command: string }> }> =>
  (cfg.hooks?.[event] ?? []) as Array<{ matcher?: string; hooks: Array<{ command: string }> }>

describe('Codex SessionStart wiring', () => {
  // FORMAT-DERIVED: https://developers.openai.com/codex/hooks (read 2026-12-30) names SessionStart, a matcher over source (omitted matches every source), and plain stdout or hookSpecificOutput.additionalContext as developer context; the trust key shape is the one the installer writes for the other global events.
  it('install writes a matcher-less SessionStart hook with its trust entry', () => {
    installCodex()
    const cfg = readCfg()
    const groups = groupsOf(cfg, 'SessionStart')
    expect(groups).toHaveLength(1)
    expect(groups[0]?.matcher).toBeUndefined()
    const command = groups[0]?.hooks[0]?.command ?? ''
    expect(command).toContain('session_start')
    const state = (cfg.hooks as Record<string, Record<string, { trusted_hash?: string }>>)['state'] ?? {}
    expect(state[`${codexTrustConfigPath()}:session_start:0:0`]?.trusted_hash).toBe(computeCodexHookHash('session_start', command))
  })

  it('a config written before SessionStart existed is not installed until install runs again', () => {
    installCodex()
    expect(isCodexInstalled()).toBe(true)
    const cfg = readCfg()
    const hooks = cfg.hooks as Record<string, unknown>
    delete hooks['SessionStart']
    const state = hooks['state'] as Record<string, unknown>
    delete state[`${codexTrustConfigPath()}:session_start:0:0`]
    fs.writeFileSync(codexConfigPath(), stringify(cfg))
    expect(isCodexInstalled()).toBe(false)
    installCodex()
    expect(isCodexInstalled()).toBe(true)
    expect(groupsOf(readCfg(), 'SessionStart')).toHaveLength(1)
  })

  it('uninstall removes the SessionStart hook and its trust entry', () => {
    installCodex()
    expect(groupsOf(readCfg(), 'SessionStart')).toHaveLength(1)
    uninstallCodex()
    const raw = fs.existsSync(codexConfigPath()) ? fs.readFileSync(codexConfigPath(), 'utf8') : ''
    expect(raw).not.toContain('SessionStart')
    expect(raw).not.toContain('session_start')
  })
})

describe('session start answer length per host', () => {
  // HAND-DERIVED: Codex spills a hook output over about 2,500 tokens to a file behind a head and tail preview (https://developers.openai.com/codex/hooks, read 2026-12-30), so its answer is held to 7,500 characters (3 characters a token); Claude Code's own limit is 10,000.
  const compactEvent = (): HookEvent => ({
    eventName: 'session_start',
    toolName: undefined,
    toolInput: {},
    sessionId: 'codex-ss-limit',
    agentId: undefined,
    raw: { source: 'compact', cwd: TMP },
  })

  it('keeps the Codex answer within 7,500 characters while another host keeps its 10,000', async () => {
    const codex = await withHarnessOverride('codex', () => sessionStartOutput(compactEvent()))
    const claude = await withHarnessOverride('claudecode', () => sessionStartOutput(compactEvent()))
    const length = (o: { hookType: string; context?: string }): number => (o.hookType === 'context' ? (o.context ?? '').length : -1)
    expect(length(codex)).toBeGreaterThan(2000)
    expect(length(codex)).toBeLessThanOrEqual(7500)
    expect(length(claude)).toBeGreaterThan(7500)
  })
})
