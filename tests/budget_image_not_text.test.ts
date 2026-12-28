/** An image is priced as an image and a binary file is skipped by name: estimateBudget and collectFiles read a PNG as UTF-8 text (one PNG showed as 459,521 tokens and its decoded bytes went into a pack). Provenance: HAND-DERIVED. The PNG is built here from the PNG spec's chunk layout (signature, IHDR, IDAT, IEND, CRC-32) with random pixel bytes so it cannot compress; the oracle for its price is the `Visual Tokens` number `image-meta` prints (runImageMeta), not the code under test. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { randomBytes } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdBudget } from '../src/cli_diagnostics.js'
import { collectFiles, estimateBudget } from '../src/pack.js'
import { runImageMeta } from '../src/read_commands.js'

let tempDir: string

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function noisePng(size: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  const rows = Buffer.concat(Array.from({ length: size }, () => Buffer.concat([Buffer.from([0]), randomBytes(size)])))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-budget-image-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('estimateBudget', () => {
  it('prices an image at the Visual Tokens image-meta gives, not as text', async () => {
    fs.writeFileSync(path.join(tempDir, 'shot.png'), noisePng(400))
    const meta = await runImageMeta(path.join(tempDir, 'shot.png'))
    const result = estimateBudget(tempDir, ['shot.png'])
    expect(result.entries.map((e) => [e.rel_path, e.tokens])).toEqual([['shot.png', meta.visualTokens]])
    expect(result.total_tokens).toBe(meta.visualTokens)
  })

  it('skips another binary file and names it as skipped, while a text file is still counted', () => {
    fs.writeFileSync(path.join(tempDir, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), randomBytes(5000)]))
    fs.writeFileSync(path.join(tempDir, 'note.txt'), 'plain words\n')
    const result = estimateBudget(tempDir, ['blob.bin', 'note.txt'])
    expect(result.entries.map((e) => e.rel_path)).toEqual(['note.txt'])
    expect(result.skipped.some((s) => s.startsWith('blob.bin') && s.includes('binary'))).toBe(true)
  })
})

describe('collectFiles', () => {
  it('does not put the bytes of an image into the bundle and names it as skipped', async () => {
    fs.writeFileSync(path.join(tempDir, 'shot.png'), noisePng(400))
    fs.writeFileSync(path.join(tempDir, 'note.txt'), 'plain words\n')
    const meta = await runImageMeta(path.join(tempDir, 'shot.png'))
    const result = collectFiles(tempDir, ['shot.png', 'note.txt'])
    expect(result.files.map((f) => f.rel_path)).toEqual(['note.txt'])
    expect(result.skipped.some((s) => s.startsWith('shot.png') && s.includes(String(meta.visualTokens)))).toBe(true)
  })

  it('skips another binary file by name', () => {
    fs.writeFileSync(path.join(tempDir, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), randomBytes(5000)]))
    const result = collectFiles(tempDir, ['blob.bin'])
    expect(result.files).toEqual([])
    expect(result.skipped.some((s) => s.startsWith('blob.bin') && s.includes('binary'))).toBe(true)
  })
})

describe('budget --json', () => {
  function runJson(context: string | undefined): Record<string, unknown> {
    fs.writeFileSync(path.join(tempDir, 'note.txt'), 'plain words '.repeat(500))
    vi.spyOn(process, 'cwd').mockReturnValue(tempDir)
    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string | Uint8Array) => {
      chunks.push(String(s))
      return true
    }) as typeof process.stdout.write)
    cmdBudget(['note.txt'], { json: true, ...(context !== undefined ? { context } : {}) })
    return JSON.parse(chunks.join('')) as Record<string, unknown>
  }

  it('reports the context window and share the --context option asked for', () => {
    const small = runJson('1')
    const large = runJson('1000')
    expect(small['context_tokens']).toBe(1000)
    expect(large['context_tokens']).toBe(1_000_000)
    expect(small['percent_of_context']).toBe(Math.round(((small['total_tokens'] as number) / 1000) * 100))
    expect(large['percent_of_context']).toBe(Math.round(((large['total_tokens'] as number) / 1_000_000) * 100))
  })
})
