/** Two images shrunk at the same moment while the codec module has not been loaded yet (the hook server's first two requests) must both succeed. PROVENANCE: HAND-DERIVED -- inputs come from the repository's own encoder; the claim under test is that the shared lazy loader hands the same module to both waiters. */
import { describe, expect, it, vi } from 'vitest'

function noise(width: number, height: number, seed0: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  let seed = seed0
  for (let i = 0; i < rgba.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    rgba[i] = i % 4 === 3 ? 255 : seed >> 16
  }
  return rgba
}

describe('first load of the image codecs', () => {
  it('serves two simultaneous shrinks, a JPEG and a GIF', async () => {
    const { encodeGif, encodeJpeg } = await import('../src/image_codecs.js')
    const jpegBytes = encodeJpeg(256, 256, noise(256, 256, 1), 95)
    const gifBytes = encodeGif(256, 256, noise(256, 256, 2))
    vi.resetModules()
    const { shrinkImage } = await import('../src/image_shrink.js')
    const [a, b, c] = await Promise.all([
      shrinkImage(jpegBytes, { sizeThresholdBytes: 0, maxDimension: 32 }),
      shrinkImage(gifBytes, { sizeThresholdBytes: 0, maxDimension: 32 }),
      shrinkImage(jpegBytes, { sizeThresholdBytes: 0, maxDimension: 32 }),
    ])
    expect([a, b, c].map((r) => (r === null ? null : r.width))).toEqual([32, 32, 32])
  })
})
