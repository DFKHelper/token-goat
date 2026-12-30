/** Hook fires that a Claude Code transcript records by label only, and where the session audit and the harness-storage check look for Copilot CLI's session state. CAPTURE of the label form: one hook_success attachment from a real Claude Code transcript (2.1.x, written Dec 2026), whose `command` field reads `command hook 1`, with every private value (hook output text, ids, timestamps) replaced by a placeholder; the field names and nesting are kept as captured. HAND-DERIVED older form: the same attachment with the command line a Claude Code before 2.1.317 recorded. COPILOT_HOME rows: HAND-DERIVED from copilotCliUserRoot in src/copilot_home.ts, which replaces `~/.copilot` when the variable is set and not blank. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getHarnessStorageCandidates } from '../src/cli_doctor_harness_perf.js'
import { auditSessionCorpus, defaultCorpusDir } from '../src/session_audit.js'
import { formatSessionAudit } from '../src/session_audit_report.js'

const LABEL_ONLY = '{"parentUuid":null,"isSidechain":false,"attachment":{"type":"hook_success","hookName":"SessionStart:startup","toolUseID":"tool-use-id","hookEvent":"SessionStart","content":"hook text","stdout":"hook text","stderr":"","exitCode":0,"command":"command hook 1","durationMs":4501,"hookKinds":["SettingsHookText"]},"type":"attachment","uuid":"uuid","timestamp":"2026-01-01T00:00:00.000Z"}'
const NAMED = LABEL_ONLY.replace('"command":"command hook 1"', '"command":"node token-goat hook session-start"')
const ENV_KEYS = ['COPILOT_HOME', 'CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'APPDATA'] as const

let root = ''
const saved = new Map<string, string | undefined>()

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unnamed-hooks-'))
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

async function hookRows(line: string): Promise<Array<{ origin: string; fires: number }>> {
  const dir = path.join(root, 'corpus', 'C--Projects-example')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.jsonl'), `${line}\n`)
  const summary = await auditSessionCorpus({ dir: path.join(root, 'corpus') })
  return summary.hookOutputs.map((h) => ({ origin: h.origin, fires: h.fires }))
}

describe('a hook fire recorded by label only', () => {
  it('is counted as unnamed, not as another program', async () => {
    expect(await hookRows(LABEL_ONLY)).toEqual([{ origin: 'unnamed', fires: 1 }])
  })

  it('keeps a recorded token-goat command line as token-goat', async () => {
    expect(await hookRows(NAMED)).toEqual([{ origin: 'token-goat', fires: 1 }])
  })

  it('prints the unnamed count as unknown in the report', async () => {
    const dir = path.join(root, 'corpus', 'C--Projects-example')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.jsonl'), `${LABEL_ONLY}\n`)
    const text = formatSessionAudit(await auditSessionCorpus({ dir: path.join(root, 'corpus') }))
    expect(text).toContain('unnamed')
    expect(text).toContain('command not recorded, origin unknown')
    expect(text).toContain('hooked-session counts are a lower bound')
  })

  it('prints no lower-bound note when every fire names its command', async () => {
    const dir = path.join(root, 'corpus', 'C--Projects-example')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.jsonl'), `${NAMED}\n`)
    expect(formatSessionAudit(await auditSessionCorpus({ dir: path.join(root, 'corpus') }))).not.toContain('lower bound')
  })
})

describe('Copilot CLI session state follows COPILOT_HOME', () => {
  function isolate(): { home: string; copilotHome: string } {
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
    process.env['APPDATA'] = path.join(root, 'appdata')
    process.env['CLAUDE_CONFIG_DIR'] = path.join(root, 'no-claude')
    return { home, copilotHome: path.join(root, 'elsewhere') }
  }
  function plantTranscript(base: string): string {
    const dir = path.join(base, 'session-state', 'one')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '{}\n')
    return path.join(base, 'session-state')
  }

  it('looks under COPILOT_HOME when it is set', () => {
    const { home, copilotHome } = isolate()
    plantTranscript(path.join(home, '.copilot'))
    const wanted = plantTranscript(copilotHome)
    process.env['COPILOT_HOME'] = copilotHome
    expect(defaultCorpusDir()).toBe(wanted)
    expect(getHarnessStorageCandidates(home)[0]?.dirPath).toBe(wanted)
  })

  it('looks under ~/.copilot when it is unset', () => {
    const { home } = isolate()
    delete process.env['COPILOT_HOME']
    const wanted = plantTranscript(path.join(home, '.copilot'))
    expect(defaultCorpusDir()).toBe(wanted)
    expect(getHarnessStorageCandidates(home)[0]?.dirPath).toBe(wanted)
  })

  it('looks under ~/.copilot when it is empty', () => {
    const { home, copilotHome } = isolate()
    plantTranscript(copilotHome)
    const wanted = plantTranscript(path.join(home, '.copilot'))
    process.env['COPILOT_HOME'] = ''
    expect(defaultCorpusDir()).toBe(wanted)
    expect(getHarnessStorageCandidates(home)[0]?.dirPath).toBe(wanted)
  })
})
