/** Image slicing, difference calculation, and compact visual layout inspection. Zero external dependencies: pure TypeScript/JS using the internal decoders in `image_engine.ts` and `image_shrink.ts`. */

import * as fs from 'node:fs'
import { isImagePath } from './asset_extensions.js'
import { couldNotReadError } from './could_not_read.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { displaySafePath } from './paths.js'
import {
  applyExifOrientation,
  encodePng,
  flattenRgbaOverWhite,
} from './image_engine.js'
import {
  canShrinkFormat,
  IMAGE_MAX_INPUT_BYTES,
  probeImageMeta,
  readImageBounded,
  requireImageCodecs,
  SINGLE_FRAME_DECODERS,
} from './image_shrink.js'

export interface ImageSliceOptions {
  /** X offset in pixels (0-based) */
  readonly x?: number
  /** Y offset in pixels (0-based) */
  readonly y?: number
  /** Width in pixels */
  readonly width?: number
  /** Height in pixels */
  readonly height?: number
  /** Output format: png or jpeg (default: png) */
  readonly format?: 'png' | 'jpeg'
  /** Quality when encoding jpeg (1-100, default: 85) */
  readonly quality?: number
}

export interface ImageSliceResult {
  readonly originalWidth: number
  readonly originalHeight: number
  readonly cropX: number
  readonly cropY: number
  readonly cropWidth: number
  readonly cropHeight: number
  readonly format: 'png' | 'jpeg'
  readonly data: Buffer
  readonly bytes: number
}

export interface ImageDiffResult {
  readonly width: number
  readonly height: number
  readonly totalPixels: number
  readonly differentPixels: number
  readonly diffPercentage: number
  readonly identical: boolean
  readonly boundingBox: {
    readonly minX: number
    readonly minY: number
    readonly maxX: number
    readonly maxY: number
    readonly width: number
    readonly height: number
  } | null
  /** Set only when either file has more than one frame: the diff compared the first frame of each. */
  readonly comparedFrames?: 1
  readonly framesA?: number
  readonly framesB?: number
}

async function decodeImageRgba(data: Buffer, format: string | null, orientation?: number): Promise<{ width: number; height: number; data: Uint8Array }> {
  const decode = SINGLE_FRAME_DECODERS.get(format ?? '')
  if (!decode) {
    throw new Error(`Unsupported image format for decoding: ${format ?? 'unknown'}`)
  }
  const decoded = await decode(data)
  if (!decoded) {
    throw new Error(`Failed to decode image format: ${format ?? 'unknown'}`)
  }

  return applyExifOrientation(decoded.data, decoded.width, decoded.height, orientation)
}

/** Reads an image up to IMAGE_MAX_INPUT_BYTES; a bigger file is refused by name, size and limit, the same unusable-input error the other refusals throw. */
export function readBoundedImage(filePath: string): Buffer {
  const bytes = readImageBounded(filePath)
  if (bytes !== null) return bytes
  // Stat without throwing: the file may be gone since readImageBounded looked, and then the size is left out.
  const size = fs.statSync(filePath, { throwIfNoEntry: false })?.size
  const sized = size === undefined ? ' is' : ` is ${size} bytes,`
  throw new Error(`${displaySafePath(filePath)}${sized} over the ${IMAGE_MAX_INPUT_BYTES}-byte limit`)
}

/** Crop/slice an image to a specific bounding sub-rectangle without full image token overhead. */
export async function sliceImage(filePath: string, opts: ImageSliceOptions = {}): Promise<ImageSliceResult> {
  if (!fs.existsSync(filePath)) {
    throw couldNotReadError(filePath)
  }
  if (!isImagePath(filePath)) {
    throw new Error(`Not an image file: ${displaySafePath(filePath)}`)
  }

  const rawBytes = readBoundedImage(filePath)
  const probe = await probeImageMeta(rawBytes)
  if (!probe || probe.width <= 0 || probe.height <= 0) {
    throw new Error(`${displaySafePath(filePath)} is not a readable image`)
  }

  if (!canShrinkFormat(probe.format)) {
    throw new Error(`Cannot slice image format ${echoedValue(probe.format ?? 'unknown')}: decoder unavailable`)
  }

  const decoded = await decodeImageRgba(rawBytes, probe.format, probe.orientation)

  const origW = decoded.width
  const origH = decoded.height

  const cropX = Math.max(0, Math.min(origW - 1, Math.floor(opts.x ?? 0)))
  const cropY = Math.max(0, Math.min(origH - 1, Math.floor(opts.y ?? 0)))
  let cropW = opts.width !== undefined ? Math.floor(opts.width) : origW - cropX
  let cropH = opts.height !== undefined ? Math.floor(opts.height) : origH - cropY

  if (cropW <= 0) cropW = 1
  if (cropH <= 0) cropH = 1

  if (cropX + cropW > origW) cropW = origW - cropX
  if (cropY + cropH > origH) cropH = origH - cropY

  const targetFormat = opts.format ?? 'png'
  const croppedRgba = Buffer.alloc(cropW * cropH * 4)

  for (let dy = 0; dy < cropH; dy++) {
    const srcY = cropY + dy
    const srcRowOffset = (srcY * origW + cropX) * 4
    const dstRowOffset = dy * cropW * 4
    Buffer.from(decoded.data.buffer, decoded.data.byteOffset + srcRowOffset, cropW * 4).copy(
      croppedRgba,
      dstRowOffset,
    )
  }

  const outData = targetFormat === 'jpeg'
    ? (await requireImageCodecs()).encodeJpeg(cropW, cropH, flattenRgbaOverWhite(croppedRgba), opts.quality ?? 85)
    : encodePng(cropW, cropH, croppedRgba)

  return {
    originalWidth: origW,
    originalHeight: origH,
    cropX,
    cropY,
    cropWidth: cropW,
    cropHeight: cropH,
    format: targetFormat,
    data: outData,
    bytes: outData.length,
  }
}

/** Compute pixel difference and spatial change bounding box between two images. */
export async function diffImages(
  fileA: string,
  fileB: string,
  opts: { tolerance?: number } = {},
): Promise<ImageDiffResult> {
  if (!fs.existsSync(fileA)) throw couldNotReadError(fileA)
  if (!fs.existsSync(fileB)) throw couldNotReadError(fileB)
  if (!isImagePath(fileA)) throw new Error(`Not an image file: ${displaySafePath(fileA)}`)
  if (!isImagePath(fileB)) throw new Error(`Not an image file: ${displaySafePath(fileB)}`)

  const bytesA = readBoundedImage(fileA)
  const bytesB = readBoundedImage(fileB)

  const probeA = await probeImageMeta(bytesA)
  const probeB = await probeImageMeta(bytesB)

  if (!probeA || probeA.width <= 0 || probeA.height <= 0) throw new Error(`${displaySafePath(fileA)} is not a readable image`)
  if (!probeB || probeB.width <= 0 || probeB.height <= 0) throw new Error(`${displaySafePath(fileB)} is not a readable image`)

  const decodedA = await decodeImageRgba(bytesA, probeA.format, probeA.orientation)
  const decodedB = await decodeImageRgba(bytesB, probeB.format, probeB.orientation)

  if (decodedA.width !== decodedB.width || decodedA.height !== decodedB.height) {
    throw new Error(
      `Image dimensions do not match for diff: ${decodedA.width}x${decodedA.height} vs ${decodedB.width}x${decodedB.height}`,
    )
  }

  const width = decodedA.width
  const height = decodedA.height
  const totalPixels = width * height
  const tolerance = opts.tolerance ?? 0 // 0-255 per channel difference threshold

  let diffPixels = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1

  const dataA = decodedA.data
  const dataB = decodedB.data

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      const dr = Math.abs((dataA[idx] ?? 0) - (dataB[idx] ?? 0))
      const dg = Math.abs((dataA[idx + 1] ?? 0) - (dataB[idx + 1] ?? 0))
      const db = Math.abs((dataA[idx + 2] ?? 0) - (dataB[idx + 2] ?? 0))
      const da = Math.abs((dataA[idx + 3] ?? 255) - (dataB[idx + 3] ?? 255))

      if (dr > tolerance || dg > tolerance || db > tolerance || da > tolerance) {
        diffPixels++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  const diffPercentage = totalPixels > 0 ? Number(((diffPixels / totalPixels) * 100).toFixed(2)) : 0
  const identical = diffPixels === 0

  const framesA = probeA.pages ?? 1
  const framesB = probeB.pages ?? 1
  const animated = framesA > 1 || framesB > 1
  return {
    ...(animated ? { comparedFrames: 1 as const, framesA, framesB } : {}),
    width,
    height,
    totalPixels,
    differentPixels: diffPixels,
    diffPercentage,
    identical,
    boundingBox: identical
      ? null
      : {
          minX,
          minY,
          maxX,
          maxY,
          width: maxX - minX + 1,
          height: maxY - minY + 1,
        },
  }
}
