import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

const _testConfigPath = tempConfigPath('tg-hooks-browser-image-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

import { postBrowserImageHandler } from '../src/hooks_browser_image.js'
import { clearModuleCaches } from '../src/reset.js'
import { defaultConfig, invalidateConfigCache, loadConfig, saveConfig } from '../src/config.js'
import { lastTabContextMatches, markCompacted } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { savedTokensFromBytes, summarize } from '../src/stats.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { bareArrayImagePayload } from './fixtures/mcp_bare_array_payloads.js'
import type { HookEvent } from '../src/hook_registry.js'

// Random noise resists compression, guaranteeing a >512KB encoded size at 3000x3000 so the shrink path (downscale to 1568) has real bytes to save — same construction as tests/image_shrink.test.ts's largeJpeg fixture.
let largeJpegB64: string
let smallPngB64: string
let flatScreenshotB64: string
let flatScreenshotBytes: number

beforeAll(async () => {
  const side = 3000
  const noise = Buffer.allocUnsafe(side * side * 3)
  for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 256)
  const largeJpeg = await sharp(noise, { raw: { width: side, height: side, channels: 3 } })
    .jpeg({ quality: 100 })
    .toBuffer()
  largeJpegB64 = largeJpeg.toString('base64')

  const smallPng = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer()
  smallPngB64 = smallPng.toString('base64')

  // What a real screenshot actually looks like: flat colour, so it compresses to a few kilobytes on the wire, while still decoding to 1920 on its longest edge -- well past the 1568 vision optimum the model is billed against. Small in bytes and oversized in pixels at the same time.
  const flatScreenshot = await sharp({
    create: { width: 1920, height: 1080, channels: 3, background: { r: 250, g: 250, b: 250 } },
  })
    .png()
    .toBuffer()
  flatScreenshotB64 = flatScreenshot.toString('base64')
  flatScreenshotBytes = flatScreenshot.length
})

// Rows below save a config (vision_tier, image_shrink.enabled=false) to this file and nothing else removes it, so under a shuffled order every later row started from the earlier row's saved settings. Each row owns its starting state: no file means the defaults.
function resetRowState(): void {
  fs.rmSync(_testConfigPath, { force: true })
  invalidateConfigCache()
  clearModuleCaches()
}

beforeEach(() => {
  resetRowState()
})

afterEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
})

afterAll(() => {
  invalidateConfigCache()
})

function imageEvent(dataB64: string, toolName = 'mcp__claude-in-chrome__computer', extraBlocks: unknown[] = [], sessionId = 'test'): HookEvent {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName,
    toolInput: {},
    sessionId,
    raw: {
      tool_response: {
        content: [
          { type: 'text', text: 'Took a screenshot of the current page.' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: dataB64 } },
          ...extraBlocks,
        ],
      },
    },
  })
}

describe('postBrowserImageHandler', () => {
  it('starts a row from the default config after an earlier row saved a disabling one (order-independent: the saving and the reset happen inside this row)', () => {
    const disabled = defaultConfig()
    disabled.image_shrink.enabled = false
    saveConfig(disabled)
    invalidateConfigCache()
    expect(loadConfig().image_shrink.enabled).toBe(false)

    resetRowState()

    expect(loadConfig().image_shrink.enabled).toBe(defaultConfig().image_shrink.enabled)
  })

  it('shrinks an oversized inline screenshot and rewrites the output with a smaller data URL', async () => {
    const result = await postBrowserImageHandler(imageEvent(largeJpegB64))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType === 'rewriteOutput') {
      expect(result.updatedOutput).toContain('token-goat shrank an inline browser screenshot')
      expect(result.updatedOutput).toContain('data:image/')
      const dataUrlMatch = /data:image\/\w+;base64,([A-Za-z0-9+/=]+)/.exec(result.updatedOutput)
      expect(dataUrlMatch).not.toBeNull()
      expect(dataUrlMatch![1]!.length).toBeLessThan(largeJpegB64.length)
    }
  })

  it('shrinks a screenshot delivered as a bare block array, with no content wrapper around it', async () => {
    // A bare `tool_response` array is a shape real MCP servers send (see tests/fixtures/mcp_bare_array_payloads.ts for the captured one). It passes a `typeof tr === 'object'` check and then has no `.content`, so reading only the wrapped shape returned null here and skipped image handling for the whole result without erroring.
    const raw = bareArrayImagePayload('mcp__claude-in-chrome__computer', largeJpegB64)
    const event = makeHookEvent({ eventName: 'post_tool_use', toolName: 'mcp__claude-in-chrome__computer', toolInput: {}, sessionId: 'test', raw })
    const result = await postBrowserImageHandler(event)
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType === 'rewriteOutput') {
      expect(result.updatedOutput).toContain('token-goat shrank an inline browser screenshot')
      expect(result.updatedOutput).toContain('Took a screenshot of the current page')
      const dataUrlMatch = /data:image\/\w+;base64,([A-Za-z0-9+/=]+)/.exec(result.updatedOutput)
      expect(dataUrlMatch).not.toBeNull()
      expect(dataUrlMatch![1]!.length).toBeLessThan(largeJpegB64.length)
    }
  })

  it('replaces a screenshot it has already shown this session instead of sending the same pixels twice', async () => {
    // The second screenshot of an unchanged page is the one case where no image beats a smaller image: the notice answers the question the screenshot was taken to ask, in a hundred bytes.
    const first = await postBrowserImageHandler(imageEvent(largeJpegB64))
    expect(first.hookType).toBe('rewriteOutput')
    if (first.hookType === 'rewriteOutput') {
      expect(first.updatedOutput).toContain('data:image/')
      expect(first.updatedOutput).not.toContain('identical to one already shown')
    }

    const second = await postBrowserImageHandler(imageEvent(largeJpegB64))
    expect(second.hookType).toBe('rewriteOutput')
    if (second.hookType === 'rewriteOutput') {
      expect(second.updatedOutput).toContain('identical to one already shown')
      expect(second.updatedOutput).not.toContain('data:image/')
    }
  })

  it('shows a screenshot again after a compaction has dropped the earlier one from context, once the state is saved and read back', async () => {
    const sid = 'sid-screenshot-compacted'
    await postBrowserImageHandler(imageEvent(largeJpegB64, 'mcp__claude-in-chrome__computer', [], sid))
    saveSessionState(sid)
    markCompacted(Date.now() + 1000)
    saveSessionState(sid)
    clearModuleCaches()
    loadSessionState(sid)
    const again = await postBrowserImageHandler(imageEvent(largeJpegB64, 'mcp__claude-in-chrome__computer', [], sid))
    expect(again.hookType).toBe('rewriteOutput')
    if (again.hookType === 'rewriteOutput') {
      expect(again.updatedOutput).not.toContain('identical to one already shown')
      expect(again.updatedOutput).toContain('data:image/')
    }
  })

  // Provenance for the token figures below: HAND-DERIVED from Anthropic's published patch rule, computed here rather than read out of visionTokens. The fixture is 3000x3000. On the standard tier the API caps it at the largest square whose grid fits 1568 tokens, 39x39 = 1521, so 1521 is what withholding it saves before the replacement notice is paid for. tests/vision_tokens.test.ts pins the same arithmetic against the published table.
  it('credits a withheld repeat screenshot with the whole billed cost of the image, less the notice standing in for it', async () => {
    await postBrowserImageHandler(imageEvent(largeJpegB64))

    const before = summarize(30).by_kind['image_shrink']?.tokens_saved ?? 0
    const second = await postBrowserImageHandler(imageEvent(largeJpegB64))
    expect(second.hookType).toBe('rewriteOutput')
    if (second.hookType !== 'rewriteOutput') return
    const delta = (summarize(30).by_kind['image_shrink']?.tokens_saved ?? 0) - before

    // The replacement notice is 121 bytes, which this repository's text-token approximation prices at round(121 / 4) = 30. Pixels go out and text comes back on this branch, so the two sides are priced by their own rules rather than one rule applied to both.
    expect(second.updatedOutput).toContain('not re-sent')
    expect(delta).toBe(1521 - 30)

    // A guard against silently returning to a bytes-shaped figure: this fixture is megabytes of incompressible noise, so bytes/4 books over a million tokens for the same event.
    expect(delta).toBeLessThan(2000)
  })

  it('prices a resized browser screenshot in visual tokens on the tier that would have paid for it', async () => {
    saveConfig({ ...defaultConfig(), image_shrink: { ...defaultConfig().image_shrink, vision_tier: 'high' } })
    invalidateConfigCache()

    const before = summarize(30).by_kind['image_shrink']?.tokens_saved ?? 0
    const out = await postBrowserImageHandler(imageEvent(largeJpegB64))
    expect(out.hookType).toBe('rewriteOutput')
    const delta = (summarize(30).by_kind['image_shrink']?.tokens_saved ?? 0) - before

    // 3000x3000 is capped at 69x69 = 4761 on the high-resolution tier; the 1568x1568 resize fits that tier untouched at 56x56 = 3136. The sentence that names the old size is added text, so its own cost comes off the saving.
    const note = out.hookType === 'rewriteOutput' ? /The screenshot was [^\n]*refer to the original \d+x\d+ size\./.exec(out.updatedOutput)?.[0] : undefined
    expect(note).toBeDefined()
    expect(delta).toBe(4761 - 3136 - savedTokensFromBytes(Buffer.byteLength(note ?? '', 'utf-8')))
  })

  it('still sends a genuinely different screenshot after one it has already shown', async () => {
    // The failure this rules out is a dedup keyed on something every screenshot shares -- it would pass the test above and silently blind the model to every page it visited afterwards.
    await postBrowserImageHandler(imageEvent(largeJpegB64))

    const other = await postBrowserImageHandler(imageEvent(flatScreenshotB64))
    expect(other.hookType).toBe('rewriteOutput')
    if (other.hookType === 'rewriteOutput') {
      expect(other.updatedOutput).toContain('data:image/')
      expect(other.updatedOutput).not.toContain('identical to one already shown')
    }
  })

  it('passes through a tool result with no image blocks', async () => {
    const event = makeHookEvent({
      eventName: 'post_tool_use',
      toolName: 'mcp__claude-in-chrome__computer',
      toolInput: {},
      sessionId: 'test',
      raw: { tool_response: { content: [{ type: 'text', text: 'no images here' }] } },
    })
    const result = await postBrowserImageHandler(event)
    expect(result.hookType).toBe('pass')
  })

  it('leaves a below-threshold image untouched (no rewrite fires for that reason alone)', async () => {
    const result = await postBrowserImageHandler(imageEvent(smallPngB64))
    expect(result.hookType).toBe('pass')
  })

  it('shrinks a screenshot that is small in bytes but oversized in pixels, which the byte threshold alone would skip', async () => {
    // The regression this pins: shrinkImageBlock used to call shrinkImage with no options, so the 512 KB byte gate decided on its own and a 1920px screenshot at a few KB went through at full size. Vision bills pixels, not bytes, so that is the whole cost of the image left unpaid for. The file-Read path had a dimension probe for exactly this and the browser path did not.
    expect(flatScreenshotBytes).toBeLessThan(512 * 1024)

    const result = await postBrowserImageHandler(imageEvent(flatScreenshotB64))

    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType === 'rewriteOutput') {
      expect(result.updatedOutput).toContain('token-goat shrank an inline browser screenshot')
      const dataUrlMatch = /data:image\/\w+;base64,([A-Za-z0-9+/=]+)/.exec(result.updatedOutput)
      expect(dataUrlMatch).not.toBeNull()
      expect(dataUrlMatch![1]!.length).toBeLessThan(flatScreenshotB64.length)
    }
  })

  it('preserves an unrecognized content-block type (e.g. an MCP resource block) instead of silently dropping it when an image in the same result triggers a rewrite (regression: the loop only pushed image/text blocks to parts, so any other block type vanished from updatedOutput once anyChanged fired)', async () => {
    const resourceBlock = { type: 'resource', resource: { uri: 'file:///tmp/report.pdf', mimeType: 'application/pdf' } }
    const result = await postBrowserImageHandler(imageEvent(largeJpegB64, 'mcp__claude-in-chrome__computer', [resourceBlock]))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType === 'rewriteOutput') {
      expect(result.updatedOutput).toContain('file:///tmp/report.pdf')
    }
  })

  // FORMAT-DERIVED: the Anthropic Messages API image block source is either {type:'base64',media_type,data} or {type:'url',url} (docs.anthropic.com, Vision, "Image" content block); only the base64 form carries a data address.
  it('keeps a picture block given by link as it was when another block of the same answer changed', async () => {
    const linkBlock = { type: 'image', source: { type: 'url', url: 'https://example.invalid/shot.png' } }
    const result = await postBrowserImageHandler(imageEvent(largeJpegB64, 'mcp__claude-in-chrome__computer', [linkBlock]))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType === 'rewriteOutput') {
      expect(result.updatedOutput).toContain('https://example.invalid/shot.png')
      expect(result.updatedOutput).not.toContain('base64,\n')
      expect(result.updatedOutput).not.toMatch(/base64,$/)
    }
  })

  it('ignores a non-browser MCP tool name', async () => {
    const result = await postBrowserImageHandler(imageEvent(largeJpegB64, 'mcp__plugin_github_github__search_issues'))
    expect(result.hookType).toBe('pass')
  })

  it('ignores non-MCP tool calls', async () => {
    const event = makeHookEvent({
      eventName: 'post_tool_use',
      toolName: 'Read',
      toolInput: {},
      raw: { tool_response: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: largeJpegB64 } }] } },
    })
    const result = await postBrowserImageHandler(event)
    expect(result.hookType).toBe('pass')
  })

  describe('Tab Context dedup', () => {
    // Big enough (comfortably over the default min_net_savings_bytes=100 floor once the ~34-byte placeholder notice is subtracted) so the dedup rewrite clears the shared net-benefit gate (tool_filters/base.ts::isRewriteWorthwhile). The above-floor (rewritten) side is the identical-repeat test below, and the below-floor (untouched) side has its own small-list test further down.
    const tabContextText =
      '\n\nTab Context:\n- Available tabs:\n' +
      Array.from({ length: 6 }, (_, i) => `  • tabId ${i + 1}: "Tab number ${i + 1}" (https://example.com/page-${i + 1})`).join('\n')

    it('passes a first-seen Tab Context block through verbatim and records it', async () => {
      const result = await postBrowserImageHandler(imageEvent(largeJpegB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }]))
      expect(result.hookType).toBe('rewriteOutput')
      if (result.hookType === 'rewriteOutput') {
        expect(result.updatedOutput).toContain('Tab Context:')
      }
      expect(lastTabContextMatches(tabContextText)).toBe(true)
    })

    it('shortens an identical Tab Context repeat to a placeholder', async () => {
      await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }]))
      const result = await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }]))
      expect(result.hookType).toBe('rewriteOutput')
      if (result.hookType === 'rewriteOutput') {
        expect(result.updatedOutput).not.toContain('Available tabs')
        expect(result.updatedOutput).toContain('(tabs unchanged since last check)')
      }
    })

    it('sends a Tab Context block again after a compaction has dropped the earlier one from context, once the state is saved and read back', async () => {
      const sid = 'sid-tab-context-compacted'
      await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }], sid))
      saveSessionState(sid)
      markCompacted(Date.now() + 1000)
      saveSessionState(sid)
      clearModuleCaches()
      loadSessionState(sid)
      const again = await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }], sid))
      expect(again.hookType).toBe('pass')
    })

    it('updates the cache for a changed Tab Context without forcing a rewrite it does not need', async () => {
      await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }]))
      const changed = '\n\nTab Context:\n- Available tabs:\n  • tabId 2: "Other Tab" (https://example.com/)'
      const result = await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: changed }]))
      // Below-threshold image + a non-repeat Tab Context (first-seen-or-changed passes through verbatim, which is a no-op) means nothing actually needs rewriting this call.
      expect(result.hookType).toBe('pass')
      expect(lastTabContextMatches(changed)).toBe(true)
    })

    it('leaves a below-floor repeated Tab Context untouched -- the placeholder would not clear the net-savings floor', async () => {
      // A tiny one-tab list: shrinking it to the ~34-byte placeholder saves too few bytes to clear the default min_net_savings_bytes=100 floor.
      const tinyTabContext = '\n\nTab Context:\n- Available tabs:\n  • tabId 1: "New Tab" (chrome://newtab/)'
      await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tinyTabContext }]))
      const result = await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tinyTabContext }]))
      expect(result.hookType).toBe('pass')
    })

    // Proves the shared net-benefit gate (tool_filters/base.ts::isRewriteWorthwhile, resolveMinNetSavingsBytes) is actually wired into this path: cranking the same config key/env var bash_runner already used (TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES) to an impossible floor flips an otherwise-rewritable repeat back to a pass-through.
    it('leaves an otherwise-shortenable repeated Tab Context untouched when TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES is set impossibly high', async () => {
      const prevFloor = process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
      process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = '10000000'
      try {
        await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }]))
        const result = await postBrowserImageHandler(imageEvent(smallPngB64, 'mcp__claude-in-chrome__computer', [{ type: 'text', text: tabContextText }]))
        expect(result.hookType).toBe('pass')
      } finally {
        if (prevFloor === undefined) delete process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
        else process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = prevFloor
      }
    })
  })

  it('image_shrink.enabled=false disables the whole hook', async () => {
    const cfg = defaultConfig()
    cfg.image_shrink.enabled = false
    saveConfig(cfg)
    invalidateConfigCache()

    const result = await postBrowserImageHandler(imageEvent(largeJpegB64))
    expect(result.hookType).toBe('pass')
  })
})
