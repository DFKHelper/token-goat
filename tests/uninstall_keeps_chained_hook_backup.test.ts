import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'
import { settingsPath, uninstallHooks } from '../src/install.js'
import { nativeHookCommandLine } from '../src/native_hook.js'
import { displaySafeText } from '../src/paths.js'

useStubbedHookSelftest()

// A synthetic install root: only the shapes matter, so the paths are plain absolute names.
const ROOT = process.platform === 'win32' ? 'C:\\tg-fixture' : '/tg-fixture'
const SHIM = path.join(ROOT, '.claude', 'hooks', 'token-goat-shim.cjs')
const LEGACY_SHIM = path.join(ROOT, '.claude', 'hooks', 'token-goat-shim.js')
const ENTRY = path.join(ROOT, 'dist', 'token-goat.mjs')
const NODE_EXE = path.join(ROOT, 'nodejs', 'node.exe')

type Wired = string | { command: string; args: string[] }

describe('uninstall keeps the backup that holds a command the user chained into our hook entry', () => {
  let tmp: string
  let origCwd: string
  const saved: Record<string, string | undefined> = {}
  let stderr: string[]

  beforeEach(() => {
    for (const key of ['HOME', 'USERPROFILE', 'TOKEN_GOAT_CLAUDE_EXEC_FORM_HOOKS']) saved[key] = process.env[key]
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-chained-hook-')))
    origCwd = process.cwd()
    process.chdir(tmp)
    process.env['HOME'] = path.join(tmp, 'home')
    process.env['USERPROFILE'] = path.join(tmp, 'home')
    process.env['TOKEN_GOAT_CLAUDE_EXEC_FORM_HOOKS'] = '0'
    fs.mkdirSync(path.join(tmp, 'home'), { recursive: true })
    stderr = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    process.chdir(origCwd)
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  /** Wire `wired` as the only PreToolUse hook of a project settings file, run the uninstall, and report what is left. */
  function uninstallWith(wired: Wired): { settings: { hooks?: Record<string, unknown> }; backups: string[]; notices: string[]; file: string } {
    const file = settingsPath('project')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const hook = typeof wired === 'string' ? { type: 'command', command: wired } : { type: 'command', ...wired }
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '', hooks: [hook] }] } }, null, 2))
    expect(uninstallHooks('project')).toBe(true)
    const dir = path.dirname(file)
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.bak.')).sort().map((f) => path.join(dir, f))
    return { settings: JSON.parse(fs.readFileSync(file, 'utf8')) as { hooks?: Record<string, unknown> }, backups, notices: stderr.filter((l) => l.includes('uninstall kept')), file }
  }

  // HAND-DERIVED: each row is a user edit of the command src/util.ts::hookCommandFor writes (quoted node, quoted shim, event, quoted entry), adding text before or after it.
  const quoted = `"${NODE_EXE}" "${SHIM}" pre_tool_use "${ENTRY}"`
  const chained: Array<[string, Wired]> = [
    ['text before, joined with &&', `echo before && ${quoted}`],
    ['text after, joined with a semicolon', `${quoted}; echo after`],
    ['text after, joined with a pipe', `${quoted} | tee /tmp/hook.log`],
    ['an extra word after the entry', `${quoted} --extra`],
    ['a wrapper command before our command', `my-wrapper ${quoted}`],
    ['a wrapper that only names token-goat', 'my-wrapper token-goat hook pre_tool_use'],
    ['an exec form with an added argument', { command: NODE_EXE, args: [SHIM, 'pre_tool_use', ENTRY, '--extra'] }],
    ['a command substitution in the entry', `"${NODE_EXE}" "${SHIM}" pre_tool_use "$(whoami)"`],
    ['an unclosed quote', `"${NODE_EXE}" "${SHIM}" pre_tool_use "${ENTRY}`],
  ]

  it.each(chained)('removes the entry, keeps the newest backup and names it: %s', (_label, wired) => {
    const out = uninstallWith(wired)
    expect(out.settings.hooks).toBeUndefined()
    expect(out.backups.length).toBeGreaterThan(0)
    const newest = out.backups[out.backups.length - 1] as string
    expect(fs.readFileSync(newest, 'utf8')).toContain(typeof wired === 'string' ? JSON.stringify(wired).slice(1, -1) : '--extra')
    expect(out.notices).toHaveLength(1)
    expect(out.notices[0]).toContain(displaySafeText(out.file))
    expect(out.notices[0]).toContain(displaySafeText(newest))
  })

  // FORMAT-DERIVED: src/util.ts::hookCommandFor and hookExecPartsFor (current), the pre-shim `token-goat hook <event>` form and the Python-era forms of commit 5d80d4a6a and its parents; the exec-form entry is the CAPTURE in tests/install.test.ts::capturedStaleShimGroups.
  const plain: Array<[string, Wired]> = [
    ['quoted node, shim and entry', quoted],
    ['unquoted paths', `node ${SHIM} pre_tool_use ${ENTRY}`],
    ['bare node, no entry', `node "${SHIM}" pre_tool_use`],
    ['the older .js shim', `"${NODE_EXE}" "${LEGACY_SHIM}" pre_tool_use "${ENTRY}"`],
    ['a shim under a folder with spaces and parentheses', `"${NODE_EXE}" "${path.join(ROOT, 'Program Files (x86)', 'token-goat-shim.cjs')}" pre_tool_use "${ENTRY}"`],
    ['the exec form', { command: NODE_EXE, args: [SHIM, 'pre_tool_use', ENTRY] }],
    ['the exec form with a bare node and no entry', { command: 'node', args: [SHIM, 'pre_tool_use'] }],
    ['the pre-shim command', 'token-goat hook pre_tool_use'],
    ['the pre-rename command', 'tokenwise hook pre_tool_use'],
    ['the Python-era command', 'pythonw -m token_goat.cli hook pre_tool_use'],
    ['the Python-era wrapper', 'tg-hook.cmd pre_tool_use'],
    ...(['sh', 'powershell', 'cmd'] as const).flatMap((shell): Array<[string, Wired]> => {
      const withBin = nativeHookCommandLine(shell, path.join(ROOT, 'bin', 'tg-hook.exe'), 'claudecode', SHIM, 'pre_tool_use', ENTRY)
      const nodeOnly = nativeHookCommandLine(shell, undefined, 'claudecode', SHIM, 'pre_tool_use', ENTRY)
      return [
        [`the guarded ${shell} command with the native client`, withBin as string],
        [`the guarded ${shell} command with Node alone`, nodeOnly as string],
      ]
    }),
  ]

  it.each(plain)('removes the entry and every backup, silently: %s', (_label, wired) => {
    expect(typeof wired === 'string' ? wired.length : 1).toBeGreaterThan(0)
    const out = uninstallWith(wired)
    expect(out.settings.hooks).toBeUndefined()
    expect(out.backups).toEqual([])
    expect(out.notices).toEqual([])
  })

  it('a user hook beside ours is not a reason to keep anything', () => {
    const file = settingsPath('project')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const hooks = [{ type: 'command', command: quoted }, { type: 'command', command: 'echo mine' }]
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '', hooks: hooks }] } }))
    expect(uninstallHooks('project')).toBe(true)
    const left = JSON.parse(fs.readFileSync(file, 'utf8')) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } }
    expect(left.hooks.PreToolUse[0]?.hooks.map((h) => h.command)).toEqual(['echo mine'])
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.bak.'))).toEqual([])
    expect(stderr.filter((l) => l.includes('uninstall kept'))).toEqual([])
  })
})
