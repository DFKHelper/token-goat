/** yaml-query prints a number as the file wrote it (0644, 0o644, 1e3, 1.10); `--json` keeps a number literal JSON can hold and gives a string for one it cannot. Provenance: HAND-DERIVED from the YAML text written in the fixture. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { run } from '../src/cli.js'

const FIXTURE = 'mode: 0644\no: 0o644\ne: 1e3\nv: 1.10\ny: yes\nd: 2001-01-01\nn: 42\nbig: 12345678901234567890\n'

describe('yaml-query prints scalars as written', () => {
  let root: string
  let file: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-yaml-written-'))
    file = join(root, 'a.yaml')
    writeFileSync(file, FIXTURE)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  async function query(path: string, json = false): Promise<string> {
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })
    await run(['node', 'token-goat', 'yaml-query', file, path, ...(json ? ['--json'] : [])])
    vi.restoreAllMocks()
    return out.join('').trim()
  }

  it.each([
    ['mode', '0644'],
    ['o', '0o644'],
    ['e', '1e3'],
    ['v', '1.10'],
    ['y', '"yes"'],
    ['d', '"2001-01-01"'],
    ['n', '42'],
    ['big', '12345678901234567890'],
  ])('plain output of %s is the written text', async (path, written) => {
    expect(await query(path)).toBe(written)
  })

  it('--json gives a string for a number JSON has no literal for, and the same number for one it has', async () => {
    expect(await query('mode', true)).toBe('"0644"')
    expect(await query('o', true)).toBe('"0o644"')
    expect(await query('e', true)).toBe('1000')
    expect(await query('v', true)).toBe('1.1')
    expect(await query('n', true)).toBe('42')
  })
})
