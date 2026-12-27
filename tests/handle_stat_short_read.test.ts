/** readRegularFileBounded must survive a readSync that returns fewer bytes than asked. HAND-DERIVED: the short reads are injected, not captured from a host. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const shortRead = vi.hoisted(() => ({ chunk: 0, stopAfter: -1, served: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const readSync = ((fd: number, buf: Buffer, off: number, len: number, pos: number) => {
    if (shortRead.chunk === 0) return actual.readSync(fd, buf, off, len, pos)
    if (shortRead.stopAfter >= 0 && shortRead.served >= shortRead.stopAfter) return 0
    const want = Math.min(len, shortRead.chunk)
    const n = actual.readSync(fd, buf, off, want, pos)
    shortRead.served += n
    return n
  }) as typeof actual.readSync
  return { ...actual, readSync, default: { ...actual, readSync } }
})

import { readRegularFileBounded } from '../src/handle_stat.js'

const dirs: string[] = []
function fileWith(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-short-read-'))
  dirs.push(dir)
  const file = path.join(dir, 'a.txt')
  fs.writeFileSync(file, text)
  return file
}

afterEach(() => {
  shortRead.chunk = 0
  shortRead.stopAfter = -1
  shortRead.served = 0
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('readRegularFileBounded with short reads', () => {
  it('returns the whole file when each readSync yields a few bytes', () => {
    shortRead.chunk = 3
    expect(readRegularFileBounded(fileWith('0123456789abcdef'), 1024)).toBe('0123456789abcdef')
  })

  it('returns undefined when the file ends before the stat size is reached', () => {
    shortRead.chunk = 4
    shortRead.stopAfter = 8
    expect(readRegularFileBounded(fileWith('0123456789abcdef'), 1024)).toBeUndefined()
  })
})
