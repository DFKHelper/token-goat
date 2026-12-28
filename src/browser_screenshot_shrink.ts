/** The screenshot shrink shared by the two hooks that can see a browser screenshot: hooks_browser_image.ts (a result that is only images) and hooks_mcp.ts (a result with text beside its image, which that handler answers first). Kept out of hooks_browser_image.ts because that module registers a post_tool_use handler on import, and hooks_mcp.ts importing it would register the screenshot hook ahead of the MCP hook and flip the order they run in. */

import { createHash } from 'node:crypto'
import type { HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { getToolName } from './hooks_common.js'
import { loadConfig } from './config.js'
import { isLatestSeenImage, recordSeenImage } from './session.js'
import { recordStat, savedTokensFromBytes } from './stats.js'
import { isRewriteWorthwhile, resolveMinNetSavingsBytes } from './tool_filters/index.js'

/** The browser-automation MCP tool names (`claude-in-chrome`, `chrome-devtools-mcp`, `@playwright/mcp`) this module and hooks_browser_image.ts act on; mcp_compress_packs.ts re-exports it for its browser pack. Defined here so the hook entry reads it without loading the packs. */
export const BROWSER_TOOL_RE = /^mcp__.*(?:chrome-devtools|claude-in-chrome|playwright).*__/i

export interface ContentBlock {
  readonly type?: unknown
  readonly text?: unknown
  readonly source?: { readonly type?: unknown; readonly media_type?: unknown; readonly data?: unknown }
}

/** Replaces a screenshot the model has already been shown, rather than sending the same pixels twice. */
const SCREENSHOT_REPEAT_NOTICE =
  '[token-goat: screenshot identical to one already shown this session; not re-sent. Nothing on the page has changed since.]'

/** Fingerprint of a screenshot's decoded bytes. Taken on the bytes as they arrived, before any shrink, so two identical arrivals match no matter what the re-encode would have done to either of them -- and a repeat costs one hash instead of a second decode and encode. */
function screenshotFingerprint(data: string): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 32)
}

export interface ShrunkImage {
  readonly text: string
  readonly changed: boolean
  readonly savedBytes: number
  readonly savedTokens: number
  /** What stands in for the image where a result keeps its blocks: a smaller image block, or a text block holding the repeat notice. Absent when nothing changed. */
  readonly block?: Record<string, unknown>
  /** A text block to place right after {@link ShrunkImage.block} when it is a smaller image, giving the old and the new pixel size. Absent for a repeat notice and when nothing changed. */
  readonly noteBlock?: Record<string, unknown>
}

export async function shrinkImageBlock(block: ContentBlock): Promise<ShrunkImage> {
  const source = block.source
  const mediaType = typeof source?.media_type === 'string' ? source.media_type : 'image/png'
  const data = typeof source?.data === 'string' ? source.data : ''
  const originalDataUrl = `data:${mediaType};base64,${data}`
  if (source?.type !== 'base64' || data === '') return { text: originalDataUrl, changed: false, savedBytes: 0, savedTokens: 0 }

  let buffer: Buffer
  try {
    buffer = Buffer.from(data, 'base64')
  } catch {
    return { text: originalDataUrl, changed: false, savedBytes: 0, savedTokens: 0 }
  }

  // A screenshot the model has already been shown is the one case where the cheapest thing to send is no image at all. "Identical to the last one" is not a lossy summary of those pixels -- it is strictly more informative than the pixels, because it answers the question the second screenshot was taken to ask. Same shape as dedupTabContext below, on the block beside this one. Decoded once here rather than inside each branch below: the repeat-screenshot notice and the resize both price their saving from the original's dimensions, and this is a header-only read. Loaded here, after the early returns, so a call with no base64 image never loads the image engine.
  const { formatShrinkSummary, imageQualifiesForShrink, probeImageMeta, shrinkCoordinateNote, shrinkImage, visionTokens, visionTokensSaved } = await import('./image_shrink.js')
  const meta = await probeImageMeta(buffer)
  const tier = loadConfig().image_shrink.vision_tier

  const fingerprint = screenshotFingerprint(data)
  const alreadyShown = isLatestSeenImage(fingerprint)
  recordSeenImage(fingerprint)
  if (alreadyShown) {
    const worthwhile = isRewriteWorthwhile({
      originalBytes: originalDataUrl.length,
      rewrittenBytes: 0,
      noticeBytes: Buffer.byteLength(SCREENSHOT_REPEAT_NOTICE, 'utf-8'),
      minNetSavingsBytes: resolveMinNetSavingsBytes(),
    })
    if (worthwhile) {
      return {
        text: SCREENSHOT_REPEAT_NOTICE,
        changed: true,
        block: { type: 'text', text: SCREENSHOT_REPEAT_NOTICE },
        // Decoded image bytes, not base64 characters. Both branches of this function file under the same `image_shrink` kind, and the shrink branch below credits `result.originalBytes - result.shrunkBytes` -- decoded bytes, the convention documented at image_shrink.ts's own recordStat call. Base64 inflates by 4/3, so crediting `originalDataUrl.length` here booked roughly 33% more for a repeat screenshot than an identical shrink of the same image, and the ledger summed the two units into one row. The gate above deliberately still measures the data URL: it decides whether the rewrite pays off on the wire, where base64 characters are what is actually sent.
        savedBytes: buffer.length - Buffer.byteLength(SCREENSHOT_REPEAT_NOTICE, 'utf-8'),
        // The whole image is withheld here rather than resized, so the visual tokens saved are its entire billed cost less the notice standing in for it. Billed cost, not raw patch count: an oversized screenshot would have been capped by the API's own downscale, so pricing the untouched dimensions would credit a bill that was never going to be sent.
        savedTokens: Math.max(0, visionTokens(meta?.width ?? 0, meta?.height ?? 0, tier) - savedTokensFromBytes(Buffer.byteLength(SCREENSHOT_REPEAT_NOTICE, 'utf-8'))),
      }
    }
  }

  // sizeThresholdBytes: 0 because imageQualifiesForShrink has already applied the byte test, and applying it a second time inside shrinkImage would throw away every screenshot that qualified on dimensions instead -- which is most of them, since a screenshot is flat colour and compresses far below the byte threshold while still decoding well past the vision optimum.
  const result = (await imageQualifiesForShrink(buffer)) ? await shrinkImage(buffer, { sizeThresholdBytes: 0 }) : null
  if (result === null) return { text: originalDataUrl, changed: false, savedBytes: 0, savedTokens: 0 }

  const note = shrinkCoordinateNote(result)
  const noteBytes = Buffer.byteLength(note, 'utf-8')
  const saved = result.originalBytes - result.shrunkBytes - noteBytes
  const { summary, dataUrl } = formatShrinkSummary(result, 'an inline browser screenshot', { coordinateNote: true })
  // A browser tool_result image is the one case the API does NOT downscale: it rejects an oversized one with a validation error instead. So where the original is past the tier limits, the true counterfactual is a failed request rather than a bigger bill, and that is not a token quantity at all. Pricing it at the capped cost is the conservative reading: it under-credits a resize that actually rescued the call, and never over-credits one that did not.
  const savedTokens = Math.max(0, visionTokensSaved(result.originalWidth, result.originalHeight, result.width, result.height, tier) - savedTokensFromBytes(noteBytes))
  const shrunkBlock = { type: 'image', source: { type: 'base64', media_type: `image/${result.format}`, data: result.data.toString('base64') } }
  return { text: `${summary}\n${dataUrl}`, changed: true, savedBytes: saved, savedTokens, block: shrunkBlock, noteBlock: { type: 'text', text: note } }
}

/** Shrinks the screenshots inside an answer that already keeps its blocks (hooks_mcp.ts's fenced text plus the image blocks it preserved), so a result that comes with text no longer ships its picture at full size. Runs on the finished answer: the text stays exactly as the MCP hook fenced it, and a host that dropped the rewrite (a pass here) has nothing to shrink and books nothing. A repeat of the latest screenshot becomes a text block holding the notice. */
export async function shrinkPreservedScreenshots(event: HookEvent, output: HookOutput): Promise<HookOutput> {
  if (output.hookType !== 'rewriteOutput' || output.updatedBlocks === undefined) return output
  try {
    const toolName = getToolName(event)
    if (!toolName || !BROWSER_TOOL_RE.test(toolName)) return output
    if (!loadConfig().image_shrink.enabled) return output
    let anyChanged = false
    const blocks: Record<string, unknown>[] = []
    const bookings: (() => void)[] = []
    for (const block of output.updatedBlocks) {
      if (block['type'] !== 'image') {
        blocks.push(block)
        continue
      }
      const { changed, savedBytes, savedTokens, block: replacement, noteBlock } = await shrinkImageBlock(block as ContentBlock)
      if (!changed || replacement === undefined) {
        blocks.push(block)
        continue
      }
      anyChanged = true
      blocks.push(replacement)
      if (noteBlock !== undefined) blocks.push(noteBlock)
      bookings.push(() => recordStat('image_shrink', savedBytes, savedTokens, undefined, toolName))
    }
    if (!anyChanged) return output
    for (const book of bookings) book()
    return { ...output, updatedBlocks: blocks }
  } catch {
    return output
  }
}

