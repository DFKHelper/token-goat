// A browser tool result that carries text beside its screenshot is answered by the MCP hook (fence plus preserved blocks), so the screenshot hook never ran for it and the picture reached the model at full size. Driven through relayInProcess, the shipped hook order. FIXTURES: HAND-DERIVED, random-noise JPEGs built here with sharp (noise resists compression, so each is far past the shrink thresholds); the payload shape (content array of a text block and a base64 image block) is FORMAT-DERIVED from tests/hooks_browser_image.test.ts's imageEvent.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/stats.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const original = actual['recordStat'] as (...args: unknown[]) => unknown
  return { ...actual, recordStat: vi.fn(original) }
})

import { relayInProcess } from '../src/relay.js'
import { recordStat } from '../src/stats.js'
import { UNTRUSTED_TOOL_TAG } from '../src/injection_scan.js'

const TOOL = 'mcp__claude-in-chrome__computer'
const PAGE_TEXT = 'Took a screenshot of the current page.'
let imageA: string
let imageB: string
let home: string
let seq = 0
const savedEnv: Record<string, string | undefined> = {}

async function noiseJpeg(): Promise<string> {
  const side = 2000
  const noise = Buffer.allocUnsafe(side * side * 3)
  for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 256)
  return (await sharp(noise, { raw: { width: side, height: side, channels: 3 } }).jpeg({ quality: 100 }).toBuffer()).toString('base64')
}

beforeAll(async () => {
  imageA = await noiseJpeg()
  imageB = await noiseJpeg()
})

beforeEach(() => {
  for (const key of ['TOKEN_GOAT_HARNESS_OVERRIDE', 'TOKEN_GOAT_HOME']) savedEnv[key] = process.env[key]
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  home = mkdtempSync(join(tmpdir(), 'tg-shot-text-'))
  process.env['TOKEN_GOAT_HOME'] = home
  vi.mocked(recordStat).mockClear()
})

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true })
})

function imageBlock(data: string): Record<string, unknown> {
  return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }
}

async function post(sid: string, content: unknown[]): Promise<{ updatedToolOutput?: unknown }> {
  seq += 1
  const wire = await relayInProcess('post_tool_use', {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    cwd: home,
    permission_mode: 'default',
    tool_name: TOOL,
    tool_input: { action: 'screenshot' },
    tool_use_id: `toolu_shot_${seq}`,
    tool_response: { content },
  })
  const parsed = JSON.parse(wire) as { hookSpecificOutput?: { updatedToolOutput?: unknown } }
  return parsed.hookSpecificOutput ?? {}
}

function newSid(): string {
  seq += 1
  return `shot-text-${seq}-${Math.random().toString(36).slice(2, 10)}`
}

function blocksOf(out: { updatedToolOutput?: unknown }): Record<string, unknown>[] {
  expect(Array.isArray(out.updatedToolOutput)).toBe(true)
  return out.updatedToolOutput as Record<string, unknown>[]
}

function imageData(block: Record<string, unknown> | undefined): string {
  const source = block?.['source'] as { data?: unknown } | undefined
  return typeof source?.data === 'string' ? source.data : ''
}

describe('a screenshot that comes with text', () => {
  it('shrinks the picture and keeps the text fenced', async () => {
    const out = await post(newSid(), [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)])
    const blocks = blocksOf(out)
    expect(blocks[0]?.['type']).toBe('text')
    expect(String(blocks[0]?.['text'])).toContain(UNTRUSTED_TOOL_TAG)
    expect(String(blocks[0]?.['text'])).toContain(PAGE_TEXT)
    const image = blocks.find((b) => b['type'] === 'image')
    expect(image).toBeDefined()
    expect(imageData(image).length).toBeGreaterThan(0)
    expect(imageData(image).length).toBeLessThan(imageA.length)
    expect(vi.mocked(recordStat).mock.calls.some((c) => c[0] === 'image_shrink' && Number(c[1]) > 0)).toBe(true)
  })

  it('still shrinks an image that comes with no text, as before', async () => {
    const out = await post(newSid(), [imageBlock(imageA)])
    expect(typeof out.updatedToolOutput).toBe('string')
    expect(String(out.updatedToolOutput)).toContain('token-goat shrank an inline browser screenshot')
  })

  it('says nothing changed for the same screenshot twice in a row', async () => {
    const sid = newSid()
    await post(sid, [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)])
    const blocks = blocksOf(await post(sid, [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)]))
    expect(blocks.some((b) => b['type'] === 'image')).toBe(false)
    expect(blocks.some((b) => String(b['text']).includes('identical to one already shown'))).toBe(true)
  })

  it('compares only with the latest screenshot, so A then B then A is not called unchanged', async () => {
    const sid = newSid()
    await post(sid, [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)])
    await post(sid, [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageB)])
    const blocks = blocksOf(await post(sid, [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)]))
    expect(blocks.some((b) => String(b['text']).includes('identical to one already shown'))).toBe(false)
    const image = blocks.find((b) => b['type'] === 'image')
    expect(imageData(image).length).toBeGreaterThan(0)
    expect(imageData(image).length).toBeLessThan(imageA.length)
  })

  // HAND-DERIVED: the source is a 2000x2000 jpeg built above, so the old size is known without reading the shrinker.
  it('names the old pixel size in a text block beside the smaller picture', async () => {
    const blocks = blocksOf(await post(newSid(), [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)]))
    const note = blocks.find((b) => b['type'] === 'text' && String(b['text']).includes('coordinates'))
    expect(note).toBeDefined()
    expect(String(note?.['text'])).toContain('2000x2000')
    expect(blocks.some((b) => b['type'] === 'image')).toBe(true)
  })

  it('gives the image-only answer the same words about coordinates', async () => {
    const out = await post(newSid(), [imageBlock(imageA)])
    expect(String(out.updatedToolOutput)).toContain('coordinates')
    expect(String(out.updatedToolOutput)).toContain('2000x2000')
  })

  it('adds no such line to a small picture that is sent unchanged', async () => {
    const small = (await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).jpeg().toBuffer()).toString('base64')
    const blocks = blocksOf(await post(newSid(), [{ type: 'text', text: PAGE_TEXT }, imageBlock(small)]).then((o) => ({ updatedToolOutput: o.updatedToolOutput ?? [{ type: 'text', text: PAGE_TEXT }, imageBlock(small)] })))
    expect(blocks.some((b) => String(b['text']).includes('coordinates'))).toBe(false)
  })

  it('books the saving without the line it added', async () => {
    const blocks = blocksOf(await post(newSid(), [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)]))
    const note = String(blocks.find((b) => String(b['text']).includes('coordinates'))?.['text'])
    const shrunk = imageData(blocks.find((b) => b['type'] === 'image'))
    const booked = vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'image_shrink')
    expect(booked?.[1]).toBe(Buffer.from(imageA, 'base64').length - Buffer.from(shrunk, 'base64').length - Buffer.byteLength(note, 'utf-8'))
  })

  it('books nothing saved where the host drops result rewrites', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'vscode'
    const out = await post(newSid(), [{ type: 'text', text: PAGE_TEXT }, imageBlock(imageA)])
    expect(out.updatedToolOutput).toBeUndefined()
    expect(vi.mocked(recordStat).mock.calls.filter((c) => c[0] === 'image_shrink')).toEqual([])
  })
})
