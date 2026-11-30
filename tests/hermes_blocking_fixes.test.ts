import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HERMES_HOOK_SCRIPT } from '../src/bridges/hermes.js'
import { HERMES_EVENT_TO_TG } from '../src/bridges/hermes_hooks.js'
import { HermesConfigRefusedError, installHermes, uninstallHermes } from '../src/bridges/hermes_install.js'
import { SHIM_FILE } from '../src/bridges/shim_common.js'
import { normalizePayload } from '../src/hooks_cli.js'

// Provenance: the post_tool_call envelope is the CAPTURE tests/fixtures/hermes/post_tool_call-1.json (Hermes v0.23.5 probe). The result strings are HAND-DERIVED from the read and terminal result shapes the herm12 dogfood driver sends.
function capture(name: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(fileURLToPath(new URL(`./fixtures/hermes/${name}.json`, import.meta.url)), 'utf8'))
}

describe('Hermes post results reach the post handlers (B6)', () => {
  it('a read_file result string becomes tool_response with its content', () => {
    const payload: Record<string, unknown> = { ...capture('post_tool_call-1'), tool_name: 'read_file', tool_input: { path: '/x/probe.txt' }, extra: { result: JSON.stringify({ content: '1|alpha', total_lines: 1 }) } }
    const out = normalizePayload(payload, 'hermes') as Record<string, unknown>
    expect(out['tool_response']).toEqual({ content: '1|alpha', total_lines: 1 })
  })

  it('a terminal result keeps its output and exit code', () => {
    const payload: Record<string, unknown> = { ...capture('post_tool_call-1'), tool_name: 'terminal', tool_input: { command: 'echo hi' }, extra: { result: JSON.stringify({ output: 'hi', exit_code: 0 }) } }
    const out = normalizePayload(payload, 'hermes') as Record<string, unknown>
    expect(out['tool_response']).toEqual({ output: 'hi', exit_code: 0 })
  })

  it('a plain-text result is wrapped as output', () => {
    const payload: Record<string, unknown> = { ...capture('post_tool_call-1'), tool_name: 'terminal', tool_input: { command: 'echo hi' }, extra: { result: 'hi' } }
    const out = normalizePayload(payload, 'hermes') as Record<string, unknown>
    expect(out['tool_response']).toEqual({ output: 'hi' })
  })
})

describe('Hermes event ownership (B5)', () => {
  it('the shell hooks never wire post_tool_call, because the plugin owns post_tool_use', () => {
    expect([...HERMES_EVENT_TO_TG.keys()]).not.toContain('post_tool_call')
  })

  it('the shim keeps its own-property lookup for rewritten keys (A11, shape pin)', () => {
    expect(HERMES_HOOK_SCRIPT).not.toContain('back[key] ||')
  })
})

describe('Hermes uninstall keeps what the user wrote (B1, B2, B3, pycache)', () => {
  let tmp: string
  let home: string
  let configPath: string
  let pluginDir: string
  let previousHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-blocking-'))
    home = path.join(tmp, 'hermes')
    previousHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
    configPath = path.join(home, 'config.yaml')
    pluginDir = path.join(home, 'plugins', 'token-goat')
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = previousHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('a key the user adds after install survives uninstall', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, 'model:\n  default: test-model\n')
    installHermes()
    fs.appendFileSync(configPath, 'user_setting: kept\n')
    uninstallHermes()
    const text = fs.readFileSync(configPath, 'utf8')
    expect(text).toContain('user_setting: kept')
    expect(text).not.toContain(SHIM_FILE)
  })

  it('a comment the user added to a created config makes uninstall refuse, not drop it', () => {
    installHermes()
    fs.appendFileSync(configPath, '# keep me\n')
    expect(() => uninstallHermes()).toThrow(HermesConfigRefusedError)
    expect(fs.readFileSync(configPath, 'utf8')).toContain('# keep me')
  })

  it('a date-like scalar makes install refuse before a re-dump changes its text', () => {
    fs.mkdirSync(home, { recursive: true })
    const before = 'released: 2026-01-05\nmodel:\n  default: test-model\n'
    fs.writeFileSync(configPath, before)
    expect(() => installHermes()).toThrow(HermesConfigRefusedError)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('uninstall removes the plugin __pycache__ it left behind', () => {
    installHermes()
    fs.mkdirSync(path.join(pluginDir, '__pycache__'), { recursive: true })
    fs.writeFileSync(path.join(pluginDir, '__pycache__', '__init__.cpython-314.pyc'), 'x')
    uninstallHermes()
    expect(fs.existsSync(pluginDir)).toBe(false)
  })
})

describe('Hermes shim events pin (item 8)', () => {
  it('the shim wires no post-tool event: the plugin alone owns post_tool_use', () => {
    const events = /const EVENTS = (\{[^}]*\})/.exec(HERMES_HOOK_SCRIPT)?.[1] ?? ''
    expect(events).not.toBe('')
    expect(events).not.toContain('post_tool_call')
    expect(events).not.toContain('post_tool_use')
  })
})

describe('Hermes config comment scan (item 3)', () => {
  let tmp: string
  let home: string
  let configPath: string
  let previousHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-comment-'))
    home = path.join(tmp, 'hermes')
    previousHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
    configPath = path.join(home, 'config.yaml')
    fs.mkdirSync(home, { recursive: true })
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = previousHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('an apostrophe inside a plain scalar does not hide the comment after it', () => {
    const before = "note: don 't # keep this\nmodel:\n  default: test-model\n"
    fs.writeFileSync(configPath, before)
    expect(() => installHermes()).toThrow(HermesConfigRefusedError)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(before)
  })

  it('a comment-like run inside a single-quoted scalar is not a comment', () => {
    fs.writeFileSync(configPath, "a: 'x # y'\nmodel:\n  default: test-model\n")
    expect(() => installHermes()).not.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toContain('# y')
  })

  it('a comment-like run inside a double-quoted scalar with an escaped quote is not a comment', () => {
    fs.writeFileSync(configPath, 'a: "x \\" # y"\nmodel:\n  default: test-model\n')
    expect(() => installHermes()).not.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toContain('# y')
  })
})
