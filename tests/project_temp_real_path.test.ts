import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { isUnderSystemTemp } from '../src/project.js'

// HAND-DERIVED: the folders are made here, a real one and a link to it, and the temp variables the platform's os.tmpdir() reads point at the link; no wire format is involved.
const TEMP_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'] as const

describe('isUnderSystemTemp knows the temp folder by its real path', () => {
  let holder = ''
  let real = ''
  let link = ''
  let outside = ''
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const name of TEMP_VARIABLES) saved[name] = process.env[name]
    holder = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-temp-real-'))
    real = path.join(fs.realpathSync.native(holder), 'real')
    link = path.join(holder, 'link')
    outside = path.join(path.parse(holder).root, 'tg-not-a-temp-project')
    fs.mkdirSync(path.join(real, 'sub'), { recursive: true })
    fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    for (const name of TEMP_VARIABLES) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    try {
      fs.unlinkSync(link)
    } catch {
      // already gone
    }
    fs.rmSync(holder, { recursive: true, force: true })
  })

  const linkTempTo = (target: string): void => {
    for (const name of TEMP_VARIABLES) process.env[name] = target
  }

  it('says a folder given by its real path under a linked temp is temporary', () => {
    linkTempTo(link)
    expect(isUnderSystemTemp(path.join(real, 'sub', 'file.ts'))).toBe(true)
    expect(isUnderSystemTemp(real)).toBe(true)
  })

  it('still says a folder given by the linked spelling is temporary', () => {
    linkTempTo(link)
    expect(isUnderSystemTemp(path.join(link, 'sub', 'file.ts'))).toBe(true)
  })

  it('says a project outside the temp folder is not temporary, with the temp folder linked and unlinked', () => {
    linkTempTo(link)
    expect(isUnderSystemTemp(path.join(outside, 'file.ts'))).toBe(false)
    linkTempTo(real)
    expect(isUnderSystemTemp(path.join(outside, 'file.ts'))).toBe(false)
  })

  it('says a sibling that only shares the real temp folder as a string prefix is not temporary', () => {
    linkTempTo(link)
    expect(isUnderSystemTemp(`${real}-other/file.ts`)).toBe(false)
  })

  it('keeps the spelled answer when the real path of the temp folder cannot be read', () => {
    linkTempTo(link)
    vi.spyOn(fs.realpathSync, 'native').mockImplementation((() => {
      throw new Error('EACCES')
    }) as unknown as typeof fs.realpathSync.native)
    expect(isUnderSystemTemp(path.join(real, 'sub', 'file.ts'))).toBe(false)
    expect(isUnderSystemTemp(path.join(link, 'sub', 'file.ts'))).toBe(true)
  })

  it('makes no file access for a path that already matches as spelled, and reads the temp folder once for the rest', () => {
    linkTempTo(link)
    const reads = vi.spyOn(fs.realpathSync, 'native')
    for (let i = 0; i < 5; i++) expect(isUnderSystemTemp(path.join(link, 'sub', `f${i}.ts`))).toBe(true)
    expect(reads).toHaveBeenCalledTimes(0)
    for (let i = 0; i < 5; i++) expect(isUnderSystemTemp(path.join(outside, `f${i}.ts`))).toBe(false)
    for (let i = 0; i < 5; i++) expect(isUnderSystemTemp(path.join(real, 'sub', `f${i}.ts`))).toBe(true)
    expect(reads.mock.calls.length).toBeLessThanOrEqual(1)
  })
})
