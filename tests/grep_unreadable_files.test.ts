/** A file grep could not read is named as unread, never reported as a file with no match. */
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runGrep } from '../src/read_commands.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// Provenance: HAND-DERIVED. The reader is stood in for by a throwing fs.readFileSync on one name, the error a file locked by another Windows program raises (EBUSY); no file permission is touched.
let dir: string
let out: string[]
let err: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-grep-unreadable-'))
  out = []
  err = []
  outSpy = spyOnWrite(process.stdout, out)
  errSpy = spyOnWrite(process.stderr, err)
  const real = fs.readFileSync
  vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof p === 'string' && path.basename(p).startsWith('locked')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    return (real as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof fs.readFileSync)
  syncBuiltinESMExports()
})

afterEach(() => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  outSpy.mockRestore()
  errSpy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

function write(name: string, body: string): string {
  const p = path.join(dir, name)
  fs.writeFileSync(p, body)
  return p
}

describe('grep over a file it could not read', () => {
  it('a named unreadable file gives the could-not-read error, not No matches', () => {
    const locked = write('locked.txt', 'needle\n')
    expect(runGrep({ pattern: 'needle', path: locked })).toBe(1)
    const text = err.join('')
    expect(text).toContain('Could not read')
    expect(text).not.toContain('No matches')
  })

  it('a folder with one unreadable file and no hit names one skipped file', () => {
    write('locked.txt', 'needle\n')
    write('plain.txt', 'nothing here\n')
    expect(runGrep({ pattern: 'needle', path: dir })).toBe(1)
    expect(err.join('')).toContain('1 file skipped: could not be read')
  })

  it('a folder with one unreadable file and a hit in another still prints the hit and names the skip', () => {
    write('locked.txt', 'needle\n')
    write('plain.txt', 'a needle here\n')
    expect(runGrep({ pattern: 'needle', path: dir })).toBe(0)
    expect(out.join('')).toContain('a needle here')
    expect(err.join('')).toContain('1 file skipped: could not be read')
  })

  it('--json carries the count of unreadable files', () => {
    write('locked.txt', 'needle\n')
    write('plain.txt', 'a needle here\n')
    expect(runGrep({ pattern: 'needle', path: dir, json: true })).toBe(0)
    const doc = JSON.parse(out.join('')) as { totalCount: number; unreadableSkipped?: number }
    expect(doc.totalCount).toBe(1)
    expect(doc.unreadableSkipped).toBe(1)
  })

  it('a readable file without a hit still says no matches and names no skipped file', () => {
    const plain = write('plain.txt', 'nothing here\n')
    expect(runGrep({ pattern: 'needle', path: plain })).toBe(1)
    const text = err.join('')
    expect(text).toContain('No matches')
    expect(text).not.toContain('could not be read')
    expect(text).not.toContain('Could not read')
  })

  it('a folder of readable files names no skipped file and its JSON has no count', () => {
    write('plain.txt', 'a needle here\n')
    expect(runGrep({ pattern: 'needle', path: dir, json: true })).toBe(0)
    expect(err.join('')).not.toContain('skipped')
    expect(JSON.parse(out.join('')) as Record<string, unknown>).not.toHaveProperty('unreadableSkipped')
  })
})
