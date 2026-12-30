/** The two npm image codecs (jpeg-js, omggif) behind one module, so the hook bundle can load them with a dynamic import only when an image is decoded or encoded. Nothing on the hook start-up path may import this file statically; `tests/guards/dist_chunks_deduped.test.ts` fails when the codecs land in the hook eager set. */

import jpeg from "jpeg-js"
import omggif from "omggif"

import {
  type AnimatedGifFrame,
  assertDecodableSize,
  type DecodedAnimatedGif,
  type DecodedImage,
  MAX_DECODED_BYTES,
  quantizeRgbaToIndexed,
} from "./image_engine.js"

/** Clear one frame rectangle of an RGBA canvas back to fully transparent (GIF disposal 2). */
function clearCanvasRect(canvas: Buffer, canvasWidth: number, rect: { x: number; y: number; width: number; height: number }): void {
  for (let row = 0; row < rect.height; row++) {
    const start = ((rect.y + row) * canvasWidth + rect.x) * 4
    canvas.fill(0, start, start + rect.width * 4)
  }
}

/** Decode a GIF's frames. `maxFrames` stops after that many. A caller that wants a still out of an animation should pass 1 rather than take `frames[0]` from a full decode, which pays for every frame to use one. */
export function decodeGif(buf: Buffer, opts?: { maxFrames?: number }): DecodedAnimatedGif {
  const reader = new omggif.GifReader(buf)
  const width = reader.width
  const height = reader.height
  const wanted = Math.min(reader.numFrames(), opts?.maxFrames ?? Number.POSITIVE_INFINITY)

  // Every frame is a full canvas and every one is kept, so the cost is the canvas times the frame count, not the canvas. Frames are cheap to declare -- an empty 1x1 sub-frame is about 23 bytes -- so the ratio between the file and what it costs to decode is effectively unbounded. This is the one check that has to happen before the loop rather than inside it: catching it on frame 400 means 399 canvases have already been allocated.
  //
  // The ceiling doubles as a time budget, which is why raising it would not simply buy more capability. Measured end to end through the pre-read hook, a 1600x1600 frame costs about 87 ms to decode, resize and quantize; 256 MB of canvas is 26 such frames, or roughly 2.3 seconds, which is already as long as a hook standing between an agent and its Read ought to take. A larger ceiling would mostly convert an out-of-memory into a wait.
  //
  // Compositing adds one persistent canvas below, and one more saved copy while a disposal-3 frame is in flight, so peak memory is `wanted + 2` canvases rather than `wanted`. Two canvases do not move a ceiling expressed in tens of them, which is why the count passed here is still `wanted`.
  assertDecodableSize("GIF", width, height, 4, wanted)

  const frames: AnimatedGifFrame[] = []

  // One persistent canvas that every frame composites onto, plus at most one saved copy for disposal 3. `decodeAndBlitFrameRGBA` paints only the frame's own sub-rectangle and skips its transparent pixels, so a fresh zeroed canvas per frame leaves everything outside that rectangle black -- correct only for the full-canvas opaque frames that every fixture happened to use. Compositing is what the format means by a frame.
  const canvas = Buffer.alloc(width * height * 4)
  let previous: { x: number; y: number; width: number; height: number; disposal: number } | null = null
  let restore: Buffer | null = null

  for (let i = 0; i < wanted; i++) {
    if (previous?.disposal === 2) {
      clearCanvasRect(canvas, width, previous)
    } else if (previous?.disposal === 3 && restore) {
      restore.copy(canvas)
    }

    const frameInfo = reader.frameInfo(i)
    restore = frameInfo.disposal === 3 ? Buffer.from(canvas) : null
    reader.decodeAndBlitFrameRGBA(i, canvas)
    previous = { x: frameInfo.x, y: frameInfo.y, width: frameInfo.width, height: frameInfo.height, disposal: frameInfo.disposal }

    frames.push({
      width,
      height,
      x: frameInfo.x,
      y: frameInfo.y,
      delay: frameInfo.delay,
      disposal: frameInfo.disposal,
      // A copy: pushing the canvas itself would alias every frame to the last one composited.
      data: Buffer.from(canvas),
    })
  }

  return { width, height, frames }
}

export function encodeGif(width: number, height: number, rgba: Uint8Array): Buffer {
  const buf = Buffer.alloc(width * height * 5 + 1024)
  const gifWriter = new omggif.GifWriter(buf, width, height, { loop: 0 })
  const { indexedPixels, palette } = quantizeRgbaToIndexed(rgba, width, height)
  gifWriter.addFrame(0, 0, width, height, indexedPixels, { palette })
  return buf.subarray(0, gifWriter.end())
}

/** The component count of a JPEG's frame header and the transform byte of its Adobe APP14 segment, read from the segments before the picture data and never past the end of the buffer, so a cut or hostile file gives undefined rather than a throw. */
export function readJpegColorHeader(buf: Buffer): { components?: number; adobeTransform?: number } {
  const out: { components?: number; adobeTransform?: number } = {}
  let i = 2
  while (i + 3 < buf.length && buf[0] === 0xff && buf[1] === 0xd8) {
    if (buf[i] !== 0xff) break
    const marker = buf[i + 1]!
    if (marker === 0xff) {
      i += 1
      continue
    }
    // Start of scan or end of image: the picture data follows, and text in it is not a marker.
    if (marker === 0xda || marker === 0xd9) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2
      continue
    }
    const length = buf.readUInt16BE(i + 2)
    if (length < 2) break
    const body = i + 4
    const end = i + 2 + length
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame && body + 6 <= buf.length) out.components = buf.readUInt8(body + 5)
    if (marker === 0xee && length >= 14 && body + 12 <= buf.length && buf.toString('latin1', body, body + 5) === 'Adobe') out.adobeTransform = buf.readUInt8(body + 11)
    i = end
  }
  return out
}

/** Decode a JPEG to RGBA. This is the one decoder here that cannot call {@link assertDecodableSize} first -- jpeg-js reads the frame header itself and allocates before returning anything this file could measure -- so the bound is handed to the library instead of checked around it, and without these options a JPEG decode is bounded only by whatever jpeg-js happens to default to. The resolution limit is {@link MAX_DECODED_BYTES} in this file's own unit, 67.1MP at 4 bytes a pixel, which is tighter than jpeg-js's 100MP default and is the same ceiling every other decoder here is held to. The memory limit is deliberately not derived from that ceiling: jpeg-js counts its own coefficient buffers, not the RGBA output, and measured on this machine a 20.3MP photo needs about 281MB through its accounting -- roughly 14 bytes a pixel, so a figure computed at 4 would refuse a routine camera photo, and one computed at 14 would come to ~925MB and be looser than the library's own default. 512MB is that default, passed explicitly so the number is one this file states rather than one a future jpeg-js release picks; at ~14 bytes a pixel it is the limit that actually binds first, well before the resolution one. */
export function decodeJpeg(buf: Buffer): DecodedImage {
  const header = readJpegColorHeader(buf)
  const decoded = jpeg.decode(buf, {
    useTArray: true,
    // jpeg-js treats every three-component file as YCbCr unless told otherwise; an Adobe transform byte of 0 on three components means the samples are RGB already.
    ...(header.components === 3 && header.adobeTransform === 0 ? { colorTransform: false } : {}),
    maxResolutionInMP: MAX_DECODED_BYTES / 4 / 1_000_000,
    maxMemoryUsageInMB: 512,
  })
  return {
    width: decoded.width,
    height: decoded.height,
    data: Buffer.from(decoded.data),
  }
}

export function encodeJpeg(width: number, height: number, rgba: Uint8Array, quality: number = 80): Buffer {
  const encoded = jpeg.encode({
    data: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength),
    width,
    height,
  }, quality)
  return encoded.data
}
