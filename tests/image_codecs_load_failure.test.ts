/** A broken or partial install: the JPEG and GIF codec module cannot be loaded on demand. Image work must then fail the way an undecodable image does (the original goes through untouched, no crash, at most one stderr line), never throw out of the shrink path. PROVENANCE: HAND-DERIVED -- the mocked module factory throws, which is how vitest makes a dynamic import reject; the byte inputs are produced by the real encoder via importActual. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as ImageCodecs from '../src/image_codecs.js'

vi.mock('../src/image_codecs.js', () => {
  throw new Error('codec chunk missing')
})

import { decoderRefusal, shrinkImage } from '../src/image_shrink.js'
import { probeBufferMeta } from '../src/image_engine.js'

async function realCodecs(): Promise<typeof ImageCodecs> {
  return vi.importActual<typeof ImageCodecs>('../src/image_codecs.js')
}

function noise(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  let seed = 12345
  for (let i = 0; i < rgba.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    rgba[i] = i % 4 === 3 ? 255 : seed >> 16
  }
  return rgba
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('image codecs that fail to load', () => {
  it('passes a JPEG through untouched with one stderr line for any number of calls', async () => {
    const codecs = await realCodecs()
    const jpegBytes = codecs.encodeJpeg(128, 128, noise(128, 128), 90)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const first = await shrinkImage(jpegBytes, { sizeThresholdBytes: 0, maxDimension: 32 })
    const second = await shrinkImage(jpegBytes, { sizeThresholdBytes: 0, maxDimension: 32 })
    const lines = stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('image codecs could not be loaded'))
    expect({ first, second, lines: lines.length }).toEqual({ first: null, second: null, lines: 1 })
  })

  it('passes a GIF through untouched', async () => {
    const codecs = await realCodecs()
    const gifBytes = codecs.encodeGif(64, 64, noise(64, 64))
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await shrinkImage(gifBytes, { sizeThresholdBytes: 0, maxDimension: 16 })).toBeNull()
  })

  it('still reads a GIF header and its frame count without the codecs', async () => {
    const codecs = await realCodecs()
    const gifBytes = codecs.encodeGif(7, 5, noise(7, 5))
    expect(probeBufferMeta(gifBytes)).toEqual({ width: 7, height: 5, format: 'gif', pages: 1 })
  })

  it('reports the refusal text of the failed load instead of throwing', async () => {
    const codecs = await realCodecs()
    const jpegBytes = codecs.encodeJpeg(16, 16, noise(16, 16), 80)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await decoderRefusal(jpegBytes, 'jpeg')).toBe('image codecs are unavailable')
  })

  it('still shrinks a PNG, which needs no npm codec to decode, but passes it through when the JPEG encode cannot load', async () => {
    const { encodePng } = await import('../src/image_engine.js')
    const pngBytes = encodePng(64, 64, noise(64, 64))
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await shrinkImage(Buffer.from(pngBytes), { sizeThresholdBytes: 0, maxDimension: 16 })).toBeNull()
  })
})
