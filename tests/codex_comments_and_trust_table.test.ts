/** A Codex config keeps its comments and the `[projects."..."]` trust table Codex writes inside our managed block, and uninstall keeps the backups that hold the only copy of comments the file lost. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { codexConfigPath, installCodex, uninstallCodex } from '../src/bridges/codex_install.js'
import { createdBackupsFor, recordCreatedBackup } from '../src/bridges/created_configs.js'
import { installKimi, kimiConfigPath, uninstallKimi } from '../src/bridges/kimi_install.js'
import { finishHookUninstall } from '../src/install.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

let TMP: string
let unpin: (() => void) | undefined
let stderr: { mock: { calls: unknown[][] }; mockRestore: () => void }

function written(): string {
  return stderr.mock.calls.map((call) => String(call[0])).join('')
}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-keep-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  unpin = pinInstalledEntry(path.join(TMP, 'entryAAA'))
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  stderr.mockRestore()
  unpin?.()
  fs.rmSync(TMP, { recursive: true, force: true })
})

// HAND-DERIVED: a config typed out with comments. The trust table is the `[projects."<path>"]` table with `trust_level` that Codex writes for a folder the user trusts (the finding in report_401_P21.md, bug 3); it is placed before our end marker, where that finding says Codex writes it.
const USER_TEXT = '# my codex settings\nmodel = "o3"  # inline note\n\n# sandbox choice\n[sandbox]\nmode = "workspace-write"\n'
const TRUST_TABLE = '[projects."/home/dev/proj"]\ntrust_level = "trusted"\n'
const END_MARK = '# <<< token-goat codex hooks <<<'

function installedWithTrustTable(): string {
  const p = codexConfigPath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, USER_TEXT)
  installCodex()
  const text = fs.readFileSync(p, 'utf8')
  expect(text).toContain(END_MARK)
  fs.writeFileSync(p, text.replace(END_MARK, TRUST_TABLE + END_MARK))
  return p
}

describe('the trust table Codex writes inside the managed block', () => {
  it('survives an uninstall byte for byte with every comment', () => {
    const p = installedWithTrustTable()
    uninstallCodex()
    expect(fs.readFileSync(p, 'utf8')).toBe(USER_TEXT + TRUST_TABLE)
  })

  it('survives a reinstall with a changed command, and the new command replaces the old one', () => {
    const p = installedWithTrustTable()
    unpin?.()
    unpin = pinInstalledEntry(path.join(TMP, 'entryBBB'))
    installCodex()
    const after = fs.readFileSync(p, 'utf8')
    expect(after.startsWith(USER_TEXT)).toBe(true)
    expect(after).toContain(TRUST_TABLE)
    expect(after).toContain('entryBBB')
    expect(after).not.toContain('entryAAA')
  })
})

describe('uninstall keeps the backup that holds the only copy of a comment', () => {
  it('Codex: an earlier run lost a comment, so the backups stay and their paths are printed', () => {
    const p = codexConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, USER_TEXT)
    installCodex()
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('# sandbox choice\n', ''))
    const backups = createdBackupsFor(p)
    expect(backups.length).toBeGreaterThan(0)
    uninstallCodex()
    const kept = createdBackupsFor(p)
    expect(kept.length).toBeGreaterThanOrEqual(backups.length)
    for (const b of kept) expect(fs.existsSync(b)).toBe(true)
    expect(written()).toContain(path.basename(kept[0]!))
  })

  it('Codex: nothing is missing, so the backups are removed', () => {
    const p = codexConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, USER_TEXT)
    installCodex()
    expect(createdBackupsFor(p).length).toBeGreaterThan(0)
    uninstallCodex()
    expect(createdBackupsFor(p)).toEqual([])
  })

  it('Kimi: an earlier run lost a comment, so the backups stay and their paths are printed', () => {
    const p = kimiConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, '# my kimi note\ndefault_model = "k2"\n')
    installKimi()
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('# my kimi note\n', ''))
    const backups = createdBackupsFor(p)
    expect(backups.length).toBeGreaterThan(0)
    uninstallKimi()
    const kept = createdBackupsFor(p)
    expect(kept.length).toBeGreaterThanOrEqual(backups.length)
    for (const b of kept) expect(fs.existsSync(b)).toBe(true)
    expect(written()).toContain(path.basename(kept[0]!))
  })

  it('finishHookUninstall: the oldest backup holds a // comment the file lacks, so the backups stay; with nothing missing they go', () => {
    const p = path.join(TMP, 'settings.json')
    const backup = `${p}.bak.2026-01-01T00-00-00-000Z`
    fs.writeFileSync(backup, '{\n  // keep me\n  "a": 1\n}\n')
    recordCreatedBackup(backup)
    fs.writeFileSync(p, '{\n  "a": 1\n}\n')
    finishHookUninstall(p, {}, false)
    expect(fs.existsSync(backup)).toBe(true)
    expect(written()).toContain(path.basename(backup))

    fs.writeFileSync(p, '{\n  // keep me\n  "a": 1\n}\n')
    finishHookUninstall(p, {}, false)
    expect(fs.existsSync(backup)).toBe(false)
  })
})
