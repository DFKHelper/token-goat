/** post_tool_use handler for browser-automation MCP tools whose results embed an inline base64 screenshot with no destination-file option. `hooks_screenshot.ts::preScreenshotHandler` already covers any MCP tool named `*screenshot` by denying the call and redirecting it to a destination-file variant, whose subsequent Read gets shrunk by `image_shrink.ts`'s existing pipeline. That pattern cannot cover `mcp__claude-in-chrome__computer` or `mcp__claude-in-chrome__browser_batch`: neither tool name matches `*screenshot`, and neither exposes a destination-file parameter to redirect to — a `computer(screenshot)` or a batched screenshot action always returns its image in-band, full resolution, uncompressed. Measured against real session transcripts, these two tools alone accounted for the large majority of all browser-automation payload bytes in a heavy-Playwright/Claude-in-Chrome project. This handler runs after the call, so it cannot prevent the tool from generating the image — but `rewriteOutput`'s `updatedToolOutput` replaces the tool result text the model actually receives (see hook_registry.ts's `serializeOutput` doc comment), so the raw image never reaches context. Each embedded image block is decoded and passed through `image_shrink.ts::shrinkImage` (the same resize/re-encode function `preReadImageHandler` already uses for Read-intercepted images) and replaced with a much smaller re-encoded data URL, following that same handler's `summary\ndataUrl` convention. Text blocks ride along unchanged: `postMcpHandler` answers a result with text before this handler runs, so a repeated `Tab Context:` listing is never shortened (tests/browser_tab_context_dispatch.test.ts traces it). */

import { registerHook, type HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { emitRewrite, getToolName, passOutput } from './hooks_common.js'
import { loadConfig } from './config.js'
import { shrinkImageBlock, type ContentBlock } from './browser_screenshot_shrink.js'
import { BROWSER_TOOL_RE } from './mcp_compress_packs.js'
import { recordStat } from './stats.js'

/** Pulls the MCP content block array out of a raw post_tool_use payload, or null if the shape doesn't match. Two shapes reach here: the wrapped `tool_response.content`, and `tool_response` as the bare block array with no wrapper, which is what several MCP servers send (see `tests/fixtures/mcp_bare_array_payloads.ts`). Reading only the wrapped one skipped image handling entirely for the bare form, since a bare array passes the `typeof` check and then finds no `content`. */
function getResponseContentBlocks(raw: Record<string, unknown>): ContentBlock[] | null {
  const tr = raw['tool_response']
  if (!tr || typeof tr !== 'object') return null
  if (Array.isArray(tr)) return tr as ContentBlock[]
  const content = (tr as Record<string, unknown>)['content']
  return Array.isArray(content) ? (content as ContentBlock[]) : null
}

function blockAsText(block: ContentBlock): string {
  try {
    return JSON.stringify(block)
  } catch {
    return String(block)
  }
}

export async function postBrowserImageHandler(event: HookEvent): Promise<HookOutput> {
  try {
    const toolName = getToolName(event)
    if (!toolName || !BROWSER_TOOL_RE.test(toolName)) return passOutput()
    if (!loadConfig().image_shrink.enabled) return passOutput()

    const blocks = getResponseContentBlocks(event.raw)
    if (blocks === null || blocks.length === 0) return passOutput()

    let anyChanged = false
    const parts: string[] = []
    // Booked only once the rewrite is known to be delivered: a host that drops result rewrites turns the emit into a pass, and the picture reached the model untouched.
    const bookings: (() => void)[] = []
    for (const block of blocks) {
      if (block.type === 'image' && block.source?.type !== 'base64') {
        // A picture given by link or any other source has no data address to rebuild, so it goes out as the block it was.
        parts.push(blockAsText(block))
      } else if (block.type === 'image') {
        const { text, changed, savedBytes, savedTokens } = await shrinkImageBlock(block)
        if (changed) {
          anyChanged = true
          bookings.push(() => recordStat('image_shrink', savedBytes, savedTokens, undefined, toolName))
        }
        parts.push(text)
      } else if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      } else {
        // Any block type this loop doesn't shrink (MCP resource/audio blocks, or a text block with a non-string .text) must still round-trip through rewriteOutput once anyChanged fires elsewhere in the same result, or it silently vanishes from what the model sees.
        parts.push(blockAsText(block))
      }
    }

    if (!anyChanged) return passOutput()
    // No `savings` argument: each shrunk image above already recorded its own, in visual tokens.
    const out = emitRewrite(parts.join('\n'), toolName)
    if (out.hookType === 'rewriteOutput') for (const book of bookings) book()
    return out
  } catch {
    return passOutput()
  }
}

// BROWSER_TOOL_RE is anchored at `^mcp__`, so that prefix is a safe (wider) matcher fragment for installHooks -- the handler's own regex still decides.
registerHook('post_tool_use', postBrowserImageHandler, { toolPattern: '^mcp__' })
