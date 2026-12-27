import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { nativeBuildAnswer, type BuildAnswer } from '../src/native_build_stamp.js'
import { syncNativeCopy } from '../src/native_hook.js'

// HAND-DERIVED: the answer shape is the one src/native_build_stamp.ts defines; `null` is a client that gave no answer, `{ build: undefined }` one that answered without a build.
let root = ''
let written = ''
let stderr: ReturnType<typeof vi.spyOn>
let src = ''
let dest = ''

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-silent-client-')))
  written = ''
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { written += String(chunk); return true })
  src = path.join(root, 'src.bin')
  dest = path.join(root, 'native', 'dest.bin')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(src, 'packaged')
  fs.writeFileSync(dest, 'installed')
})

afterEach(() => {
  stderr.mockRestore()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a new native client that gives no answer', () => {
  it('is asked once more, and the answer of the second ask is used', () => {
    let asks = 0
    const buildAnswer = (bin: string): BuildAnswer => {
      if (bin === dest) return { build: '2.9.0' }
      asks += 1
      return asks === 1 ? null : { build: '2.10.0' }
    }
    expect(syncNativeCopy(src, dest, { buildAnswer })).toBe(true)
    expect(asks).toBe(2)
    expect(fs.readFileSync(dest, 'utf8')).toBe('packaged')
  })

  it('keeps the working old client and names the unchecked new one and the command, never calling the old one newer', () => {
    let asks = 0
    const buildAnswer = (bin: string): BuildAnswer => {
      if (bin === dest) return { build: '2.9.0' }
      asks += 1
      return null
    }
    expect(syncNativeCopy(src, dest, { buildAnswer })).toBe(true)
    expect(asks).toBe(2)
    expect(fs.readFileSync(dest, 'utf8')).toBe('installed')
    expect(written).toContain('could not be checked')
    expect(written).toContain('`token-goat install`')
    expect(written).not.toContain('newer')
  })

  it('is told apart from a client that answered without a build, which is the older one by its own report', () => {
    const buildAnswer = (bin: string): BuildAnswer => (bin === dest ? { build: '2.9.0' } : { build: undefined })
    expect(syncNativeCopy(src, dest, { buildAnswer })).toBe(true)
    expect(fs.readFileSync(dest, 'utf8')).toBe('installed')
    expect(written).toContain('unstamped')
    expect(written).not.toContain('could not be checked')
  })

  it('is what a file that is not a client, or a missing file, reads as', () => {
    expect(nativeBuildAnswer(src)).toBeNull()
    expect(nativeBuildAnswer(path.join(root, 'gone.exe'))).toBeNull()
  })
})
