/** The GIF page count the header probe reports must equal what omggif's GifReader said before the probe stopped loading it, on well-formed and on damaged files. PROVENANCE: HAND-DERIVED -- the reference is omggif's own GifReader.numFrames with the old catch-and-count fallback, run over the same bytes; inputs are real encoder output plus seeded byte damage. */
import omggif from 'omggif'
import { describe, expect, it } from 'vitest'

import { encodeGif } from '../src/image_codecs.js'
import { probeBufferMeta } from '../src/image_engine.js'

function referencePages(buf: Buffer): number {
  try {
    return new omggif.GifReader(buf).numFrames()
  } catch {
    let count = 0
    for (let i = 13; i < buf.length - 9; i++) if (buf[i] === 0x2c) count++
    return Math.max(1, count)
  }
}

function base(): Buffer {
  const rgba = new Uint8Array(9 * 6 * 4)
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37) & 0xff
  return encodeGif(9, 6, rgba)
}

describe('probeBufferMeta GIF page count', () => {
  it('matches omggif on a real GIF', () => {
    const gif = base()
    expect(probeBufferMeta(gif)?.pages).toBe(referencePages(gif))
  })

  it('matches omggif on 3000 seeded corruptions and truncations of it', () => {
    const gif = base()
    let seed = 99
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const mismatches: string[] = []
    for (let i = 0; i < 3000; i++) {
      const copy = Buffer.from(gif)
      const flips = 1 + next(4)
      for (let f = 0; f < flips; f++) copy[13 + next(copy.length - 13)] = next(256)
      const sample = next(4) === 0 ? copy.subarray(0, 13 + next(copy.length - 13)) : copy
      const got = probeBufferMeta(sample)?.pages
      const want = referencePages(sample)
      if (got !== want) mismatches.push(`${i}: probe ${String(got)} omggif ${want}`)
    }
    expect(mismatches).toEqual([])
  })
})
