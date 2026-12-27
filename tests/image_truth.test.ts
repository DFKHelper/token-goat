/** decodePng honours tRNS for grey and RGB and refuses short data; image-diff says when it compared only the first frame of an animation. HAND-DERIVED: every pixel value and frame count is chosen in this file, and the tRNS layouts (2-byte grey key, three 2-byte RGB keys, big-endian) are the PNG specification's chunk layout as the brief states it, not read off the decoder. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'

import { afterAll, describe, expect, it } from 'vitest'

import { decodePng } from '../src/image_engine.js'
import { shrinkImage } from '../src/image_shrink.js'
import { cmdImageDiff } from '../src/cli_cmd_formats.js'
import { diffImages } from '../src/read_commands.js'

const CRC_TABLE: number[] = []
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}

function crc32(b: Buffer): number {
  let c = 0xffffffff
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typed))
  return Buffer.concat([len, typed, crc])
}

/** An 8-bit PNG whose rows are all filter 0; `samples` is one array of sample bytes per row. */
function png(width: number, colorType: number, rows: number[][], trns?: number[]): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(rows.length, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  const raw = Buffer.concat(rows.map((r) => Buffer.from([0, ...r])))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(trns !== undefined ? [chunk('tRNS', Buffer.from(trns))] : []),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** A GIF with a 2x2 canvas and `frames` one-pixel frames. */
function gif(frames: number): Buffer {
  const parts: Buffer[] = [Buffer.from('GIF89a', 'ascii')]
  const lsd = Buffer.alloc(7)
  lsd.writeUInt16LE(2, 0)
  lsd.writeUInt16LE(2, 2)
  lsd[4] = 0x80
  parts.push(lsd, Buffer.from([0, 0, 0, 255, 255, 255]))
  for (let i = 0; i < frames; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]))
    const id = Buffer.alloc(10)
    id[0] = 0x2c
    id.writeUInt16LE(1, 5)
    id.writeUInt16LE(1, 7)
    parts.push(id, Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]))
  }
  parts.push(Buffer.from([0x3b]))
  return Buffer.concat(parts)
}

describe('decodePng transparency key', () => {
  it('colour type 2: a pixel equal to the key is transparent, others stay opaque', () => {
    const img = decodePng(png(2, 2, [[10, 20, 30, 1, 2, 3]], [0, 10, 0, 20, 0, 30]))
    expect([...img.data]).toEqual([10, 20, 30, 0, 1, 2, 3, 255])
  })

  it('colour type 0: a grey pixel equal to the key is transparent', () => {
    const img = decodePng(png(2, 0, [[7, 9]], [0, 7]))
    expect([img.data[3], img.data[7]]).toEqual([0, 255])
  })

  it('at depth 8 only the low byte of the key is compared', () => {
    const rgb = decodePng(png(1, 2, [[10, 20, 30]], [0x01, 10, 0x02, 20, 0x03, 30]))
    expect(rgb.data[3]).toBe(0)
    const grey = decodePng(png(1, 0, [[7]], [0x05, 7]))
    expect(grey.data[3]).toBe(0)
  })

  it('a pixel that matches in two channels only stays opaque', () => {
    const img = decodePng(png(1, 2, [[10, 20, 31]], [0, 10, 0, 20, 0, 30]))
    expect(img.data[3]).toBe(255)
  })
})

describe('decodePng short data', () => {
  it('throws when the zlib stream is complete but holds fewer bytes than the header needs', () => {
    expect(() => decodePng(png(2, 6, [[1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4]]))).toThrow(/inflated length|expected/i)
  })

  it('shrinkImage leaves a short PNG alone (null), it does not throw', async () => {
    const short = png(8, 6, [Array.from({ length: 32 }, () => 9), [1, 2, 3, 4]])
    await expect(shrinkImage(short, { sizeThresholdBytes: 0 })).resolves.toBeNull()
  })
})

describe('image-diff on an animated GIF', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-image-truth-'))
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fileA = path.join(dir, 'a.gif')
  const fileB = path.join(dir, 'b.gif')
  const still = path.join(dir, 'c.gif')
  fs.writeFileSync(fileA, gif(3))
  fs.writeFileSync(fileB, gif(2))
  fs.writeFileSync(still, gif(1))

  async function text(a: string, b: string, json = false): Promise<string> {
    let output = ''
    const orig = process.stdout.write
    process.stdout.write = ((c: unknown) => { output += String(c); return true }) as typeof process.stdout.write
    try {
      await cmdImageDiff(a, b, json ? { json: true } : {})
    } finally {
      process.stdout.write = orig
    }
    return output
  }

  it('the text form says only the first frame was compared and gives both counts', async () => {
    expect(await text(fileA, fileB)).toContain('IDENTICAL (first frame only; a has 3 frames, b has 2)')
  })

  it('the JSON keeps identical for the first frame and adds comparedFrames and both counts', async () => {
    const parsed = JSON.parse(await text(fileA, fileB, true)) as Record<string, unknown>
    expect(parsed['identical']).toBe(true)
    expect(parsed['comparedFrames']).toBe(1)
    expect([parsed['framesA'], parsed['framesB']]).toEqual([3, 2])
  })

  it('one animated side is enough, and the library result carries the same fields', async () => {
    const result = await diffImages(still, fileA)
    expect([result.comparedFrames, result.framesA, result.framesB]).toEqual([1, 1, 3])
  })

  it('two single-frame images keep the old wording and fields', async () => {
    expect(await text(still, still)).toContain('Status: IDENTICAL\n')
    const parsed = JSON.parse(await text(still, still, true)) as Record<string, unknown>
    expect('comparedFrames' in parsed).toBe(false)
  })
})
