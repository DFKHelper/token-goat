// Provenance: HAND-DERIVED. BMP layout per the Windows BITMAPFILEHEADER/BITMAPINFOHEADER description (masks follow a 40-byte header at file offset 54), and TIFF 6.0 directory layout (2-byte entry count, 12-byte entries, 4-byte next offset); the buffers are built here from those layouts, not captured from a producer.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { diffImages } from '../src/read_commands.js'
import { decodeBmp, MAX_TIFF_ENTRIES_WALKED, probeBufferMeta } from '../src/image_engine.js'

/** A 2x1 32bpp BI_BITFIELDS BMP with a 40-byte header and three masks, B,G,R,X pixel bytes. */
function bitfieldsBmp(masks: [number, number, number]): Buffer {
  const pixelOffset = 14 + 40 + 12
  const buf = Buffer.alloc(pixelOffset + 8)
  buf[0] = 0x42
  buf[1] = 0x4d
  buf.writeUInt32LE(buf.length, 2)
  buf.writeUInt32LE(pixelOffset, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(2, 18)
  buf.writeInt32LE(1, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(32, 28)
  buf.writeUInt32LE(3, 30)
  masks.forEach((mask, i) => buf.writeUInt32LE(mask, 54 + i * 4))
  for (let i = 0; i < 2; i++) Buffer.from([10, 20, 30, 0]).copy(buf, pixelOffset + i * 4)
  return buf
}

describe('32-bit BI_BITFIELDS bitmaps', () => {
  it('decodes the standard BGRA masks', () => {
    const out = decodeBmp(bitfieldsBmp([0x00ff0000, 0x0000ff00, 0x000000ff]))
    expect(Array.from(out.data.subarray(0, 3))).toEqual([30, 20, 10])
  })

  it('refuses masks that put the colours in other bytes, naming the masks', () => {
    expect(() => decodeBmp(bitfieldsBmp([0xff000000, 0x00ff0000, 0x0000ff00]))).toThrow(/Unsupported BMP colour masks/)
  })
})

/** A little-endian TIFF with `pages` directories of one width and one height entry each. */
function multiPageTiff(pages: number): Buffer {
  const dirSize = 2 + 2 * 12 + 4
  const buf = Buffer.alloc(8 + pages * dirSize)
  buf.write('II', 0, 'ascii')
  buf.writeUInt16LE(42, 2)
  buf.writeUInt32LE(8, 4)
  for (let p = 0; p < pages; p++) {
    const at = 8 + p * dirSize
    buf.writeUInt16LE(2, at)
    buf.writeUInt16LE(0x0100, at + 2)
    buf.writeUInt16LE(3, at + 4)
    buf.writeUInt16LE(7, at + 10)
    buf.writeUInt16LE(0x0101, at + 14)
    buf.writeUInt16LE(3, at + 16)
    buf.writeUInt16LE(5, at + 22)
    buf.writeUInt32LE(p + 1 < pages ? at + dirSize : 0, at + 26)
  }
  return buf
}

/** Thousands of distinct directory offsets that all overlap: every offset reads a count of 771 entries, and the next pointer of the directory at offset o names offset o + 4. */
function overlappingTiff(chain: number): Buffer {
  const entries = 0x0303
  const nextAt = (offset: number): number => offset + 2 + entries * 12
  const lastOffset = 8 + 4 * chain
  const buf = Buffer.alloc(nextAt(lastOffset) + 4, 0x03)
  buf.write('II', 0, 'ascii')
  buf.writeUInt16LE(42, 2)
  buf.writeUInt32LE(8, 4)
  for (let k = 0; k < chain; k++) buf.writeUInt32LE(8 + 4 * (k + 1), nextAt(8 + 4 * k))
  return buf
}

describe('TIFF directory walk', () => {
  it('still reports the size and page count of a normal multi-page file, counting its entries', () => {
    const stats = { entriesWalked: 0 }
    const meta = probeBufferMeta(multiPageTiff(3), stats)
    expect(meta).toMatchObject({ width: 7, height: 5, format: 'tiff', pages: 3 })
    expect(stats.entriesWalked).toBe(6)
  })

  it('walks no more than the per-file entry cap through overlapping directories', () => {
    const stats = { entriesWalked: 0 }
    probeBufferMeta(overlappingTiff(2000), stats)
    expect(stats.entriesWalked).toBe(MAX_TIFF_ENTRIES_WALKED)
  })
})

describe('image-diff on a bitmap with other masks', () => {
  it('says it cannot compare instead of reporting the pictures identical', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bmp-masks-'))
    try {
      const file = path.join(dir, 'odd.bmp')
      fs.writeFileSync(file, bitfieldsBmp([0xff000000, 0x00ff0000, 0x0000ff00]))
      await expect(diffImages(file, file)).rejects.toThrow(/Unsupported BMP colour masks/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
