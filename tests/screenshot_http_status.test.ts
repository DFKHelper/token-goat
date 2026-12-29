import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearModuleCaches } from '../src/reset.js'
import { runScreenshot } from '../src/read_commands.js'
import { takeScreenshot } from '../src/screenshot.js'
import { allowNetworkInDescribe } from './helpers/network_opt_out.js'

// Provenance: HAND-DERIVED. puppeteer-core's Page.goto resolves to an HTTPResponse whose status() is the main document's HTTP status, or null for a page with no network response (a file: page); the fake below returns exactly that shape.
const nav = vi.hoisted(() => ({ response: null as unknown }))

vi.mock('puppeteer-core', () => ({
  launch: vi.fn(async () => ({
    newPage: vi.fn(async () => ({
      setViewport: vi.fn(async () => {}),
      setRequestInterception: vi.fn(async () => {}),
      on: vi.fn(() => {}),
      goto: vi.fn(async () => nav.response),
      screenshot: vi.fn(async () => Buffer.from('fake-png-bytes')),
    })),
    close: vi.fn(async () => {}),
  })),
}))

vi.mock('../src/image_shrink.js', () => ({ shrinkImage: vi.fn() }))

const dirs: string[] = []
afterEach(() => {
  clearModuleCaches()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function dest(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shot-status-'))
  dirs.push(d)
  return path.join(d, 'out.png')
}

describe('screenshot reports the page HTTP status', () => {
  // Browser is the stub above and every host is a literal public address, so nothing leaves the machine; offline mode would refuse before the stub.
  allowNetworkInDescribe()
  const opts = { executablePath: process.execPath }

  it('keeps the picture and names a 404 in the answer', async () => {
    nav.response = { status: () => 404 }
    const target = dest()
    const text = await runScreenshot('https://93.184.216.34/missing', target, opts)
    expect(fs.existsSync(target)).toBe(true)
    expect(text).toContain('Saved screenshot to')
    expect(text).toContain('HTTP 404')
  })

  it('carries the status on the result', async () => {
    nav.response = { status: () => 503 }
    const result = await takeScreenshot('https://93.184.216.34/down', dest(), opts)
    expect(result.status).toBe(503)
  })

  it('says nothing extra for a 200', async () => {
    nav.response = { status: () => 200 }
    const text = await runScreenshot('https://93.184.216.34/', dest(), opts)
    expect(text).not.toContain('HTTP')
    const result = await takeScreenshot('https://93.184.216.34/', dest(), opts)
    expect(result.status).toBeUndefined()
  })

  it('says nothing extra for a page with no network response', async () => {
    nav.response = null
    const text = await runScreenshot('https://93.184.216.34/', dest(), opts)
    expect(text).not.toContain('HTTP')
  })
})
