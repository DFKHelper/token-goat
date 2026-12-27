/** A config.toml re-saved with CRLF line endings after install keeps its comments through an upgrade and an uninstall. */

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

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-crlf-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
})

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

// HAND-DERIVED: a config typed out with comments; the CRLF form is the same text an editor saves on Windows, made by replacing every LF with CR LF.
const COMMENTED = '# my codex settings\nmodel = "o3"  # inline note\n\n# sandbox choice\n[sandbox]\nmode = "workspace-write"\n'

function installedAsCrlf(original: string): string {
  const p = codexConfigPath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, original)
  installCodex()
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/\r?\n/g, '\r\n'))
  return p
}

describe('a CRLF-saved config.toml with the managed block', () => {
  it('keeps the user comments through uninstall and leaves no lone CR', () => {
    const p = installedAsCrlf(COMMENTED)
    uninstallCodex()
    const after = fs.readFileSync(p, 'utf8')
    expect(after).toContain('# my codex settings')
    expect(after).toContain('# inline note')
    expect(after).toContain('# sandbox choice')
    expect(after).not.toContain('token-goat codex hooks')
    expect(after.replace(/\r\n/g, '')).not.toContain('\r')
  })

  it('keeps the user comments through an upgrade (install again)', () => {
    const p = installedAsCrlf(COMMENTED)
    installCodex()
    const after = fs.readFileSync(p, 'utf8')
    expect(after).toContain('# my codex settings')
    expect(after).toContain('# inline note')
    expect(after).toContain('# sandbox choice')
    expect(after.split('token-goat codex hooks (managed block').length).toBe(2)
  })

  it('keeps the comments of a file with no final newline saved as CRLF', () => {
    const p = installedAsCrlf(COMMENTED.trimEnd())
    uninstallCodex()
    const after = fs.readFileSync(p, 'utf8')
    expect(after).toContain('# sandbox choice')
    expect(after).not.toContain('token-goat codex hooks')
  })
})
