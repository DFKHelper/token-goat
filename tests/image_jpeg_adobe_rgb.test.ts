import { describe, it, expect } from 'vitest'
import { decodeJpeg, encodeJpeg, readJpegColorHeader } from '../src/image_codecs.js'

// PROVENANCE: FORMAT-DERIVED. No JPEG tool (cjpeg, ImageMagick) is installed here, so the files are built in the test. A solid 16x16 picture is encoded by this repo's jpeg-js encoder, which stores YCbCr; the pixel is chosen so its YCbCr triple is (120, 110, 140), and the Adobe APP14 segment is then inserted after SOI as the Adobe DCT filter note describes it (partners.adobe.com/public/developer/en/ps/sdk/5116.DCT_Filter.pdf: 'Adobe', version, flags0, flags1, transform byte, where 0 is no transform and 1 is YCbCr). Read as RGB the file's samples are (120, 110, 140); read as YCbCr the same samples are the pixel (137, 118, 88).
const PIXEL = { r: 137, g: 118, b: 88 }
const AS_RGB = { r: 120, g: 110, b: 140 }

function solid(): Buffer {
  const rgba = Buffer.alloc(16 * 16 * 4)
  for (let i = 0; i < 16 * 16; i++) rgba.set([PIXEL.r, PIXEL.g, PIXEL.b, 255], i * 4)
  return encodeJpeg(16, 16, rgba, 100)
}

function adobeSegment(transform: number): Buffer {
  return Buffer.from([0xff, 0xee, 0x00, 0x0e, 0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, transform])
}

function comSegment(text: Buffer): Buffer {
  const len = Buffer.alloc(2)
  len.writeUInt16BE(text.length + 2)
  return Buffer.concat([Buffer.from([0xff, 0xfe]), len, text])
}

/** Insert a segment right after SOI. */
function withSegment(jpeg: Buffer, segment: Buffer): Buffer {
  return Buffer.concat([jpeg.subarray(0, 2), segment, jpeg.subarray(2)])
}

function centre(jpeg: Buffer): { r: number; g: number; b: number } {
  const d = decodeJpeg(jpeg)
  const at = (8 * d.width + 8) * 4
  return { r: d.data[at]!, g: d.data[at + 1]!, b: d.data[at + 2]! }
}

function expectNear(got: { r: number; g: number; b: number }, want: { r: number; g: number; b: number }): void {
  for (const k of ['r', 'g', 'b'] as const) expect(Math.abs(got[k] - want[k]), `${k} of ${JSON.stringify(got)} vs ${JSON.stringify(want)}`).toBeLessThanOrEqual(6)
}

describe('decodeJpeg and the Adobe transform byte', () => {
  it('keeps the colours of a three-component file marked transform 0 (RGB)', () => {
    expectNear(centre(withSegment(solid(), adobeSegment(0))), AS_RGB)
  })

  it('reads a transform 1 file as YCbCr, as before', () => {
    expectNear(centre(withSegment(solid(), adobeSegment(1))), PIXEL)
  })

  it('reads an ordinary file with no Adobe marker as YCbCr, as before', () => {
    expectNear(centre(solid()), PIXEL)
  })

  it('is not moved by Adobe text in a comment, which is not the marker', () => {
    const text = Buffer.concat([Buffer.from('Adobe'), Buffer.from([0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00])])
    expectNear(centre(withSegment(solid(), comSegment(text))), PIXEL)
  })

  it('reads the marker and component count, and nothing for a file with neither', () => {
    expect(readJpegColorHeader(withSegment(solid(), adobeSegment(0)))).toEqual({ components: 3, adobeTransform: 0 })
    expect(readJpegColorHeader(solid())).toEqual({ components: 3 })
    expect(readJpegColorHeader(Buffer.from('not a jpeg'))).toEqual({})
  })

  it('stays inside the bytes of a file cut at every length, and of a segment that claims more than the file holds', () => {
    const file = withSegment(solid(), adobeSegment(0))
    for (let n = 0; n <= file.length; n++) expect(() => readJpegColorHeader(file.subarray(0, n))).not.toThrow()
    const lying = Buffer.from([0xff, 0xd8, 0xff, 0xee, 0xff, 0xff, 0x41, 0x64, 0x6f, 0x62, 0x65])
    expect(readJpegColorHeader(lying)).toEqual({})
  })

  it('does not read an Adobe-looking segment at the start of the picture data', () => {
    const file = solid()
    const sos = file.indexOf(Buffer.from([0xff, 0xda]))
    const afterHeader = sos + 2 + file.readUInt16BE(sos + 2)
    const planted = Buffer.concat([file.subarray(0, afterHeader), adobeSegment(0), file.subarray(afterHeader)])
    expect(readJpegColorHeader(planted)).toEqual({ components: 3 })
  })

  it('is not moved by an Adobe segment placed after the picture data starts', () => {
    const file = solid()
    // Appended after EOI: past the start of the scan, so it is not part of the header.
    expectNear(centre(Buffer.concat([file, adobeSegment(0)])), PIXEL)
  })
})
