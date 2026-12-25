import type * as fsTypes from 'node:fs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Only the read of the one target path fails, with the error a real unreadable file raises; every other read goes to the real fs.
const UNREADABLE = vi.hoisted(() => ({ target: '' }))
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof fsTypes>()
  const readFileSync = (...args: unknown[]): unknown => {
    if (typeof args[0] === 'string' && args[0] === UNREADABLE.target) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${args[0]}'`), { code: 'EACCES' })
    }
    return (original.readFileSync as (...a: unknown[]) => unknown)(...args)
  }
  return { ...original, readFileSync: readFileSync as typeof original.readFileSync }
})

import { writeIfDifferent } from '../src/util_config.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-if-different-'))
})

afterEach(() => {
  UNREADABLE.target = ''
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('writeIfDifferent only treats a missing file as absent', () => {
  it('writes a generated file that does not exist yet', () => {
    const target = path.join(TMP, 'shim.js')
    expect(writeIfDifferent(target, 'generated\n')).toBe(true)
    expect(fs.readFileSync(target, 'utf8')).toBe('generated\n')
  })

  it('refuses to overwrite an existing generated file it cannot read, and leaves it as it was', () => {
    // HAND-DERIVED: the existing file is ours from an earlier run; the read of it is made to fail with EACCES.
    const target = path.join(TMP, 'shim.js')
    fs.writeFileSync(target, 'earlier generated\n')
    UNREADABLE.target = target

    expect(() => writeIfDifferent(target, 'new generated\n')).toThrow(/is unreadable as text, so it was left as it is/)
    UNREADABLE.target = ''
    expect(fs.readFileSync(target, 'utf8')).toBe('earlier generated\n')
  })
})
