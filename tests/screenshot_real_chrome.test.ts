import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import puppeteer from 'puppeteer-core'
import type { Browser, Page } from 'puppeteer-core'
import { afterEach, describe, expect, it } from 'vitest'

import { resolveBrowserExecutablePath, withdrawUninterceptedEgress } from '../src/screenshot.js'
import { ensureChromeProfileTree } from './helpers/chrome_profile_tree.js'

const chrome = resolveBrowserExecutablePath()

// Chrome on Windows never opens its DevTools port when %USERPROFILE%/AppData/Local is missing, and puppeteer then reports "The browser is already running" (observed with Chrome 159 here: no DevTools port in 30 s without the folder, one at once with it). The suite points the profile variables at an empty sandbox, so a launch borrows the real ones for the moment it starts, as screenshot_redirect_ssrf does, and the child keeps them.
const PROFILE_ENV_KEYS = ['LOCALAPPDATA', 'XDG_DATA_HOME', 'HOME', 'USERPROFILE'] as const

function borrowRealProfileEnv(): Partial<Record<string, string | undefined>> {
  const sandboxed: Partial<Record<string, string | undefined>> = {}
  for (const key of PROFILE_ENV_KEYS) {
    sandboxed[key] = process.env[key]
    const real = process.env[`TG_REAL_${key}`]
    if (real !== undefined) process.env[key] = real
  }
  ensureChromeProfileTree(process.env['USERPROFILE'])
  return sandboxed
}

function restoreSandboxedProfileEnv(sandboxed: Partial<Record<string, string | undefined>>): void {
  for (const key of PROFILE_ENV_KEYS) {
    const saved = sandboxed[key]
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
}

// CAPTURE: real Chrome (puppeteer-core, headless) driven against a loopback server on a random port; the init script is the one takeScreenshot sends under screenshot.block_private_targets.
describe.skipIf(chrome === null)('withdrawn sockets in a real Chrome page', () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close().catch(() => undefined)
  })

  async function serve(page: (port: number) => string): Promise<{ port: number; upgrades: () => number }> {
    let upgrades = 0
    const sockets = new Set<Socket>()
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html')
      res.end(page((server.address() as AddressInfo).port))
    })
    server.on('upgrade', (_req, socket) => {
      upgrades++
      socket.destroy()
    })
    server.on('connection', (s) => {
      sockets.add(s)
      s.on('close', () => sockets.delete(s))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of sockets) s.destroy()
          server.close(() => resolve())
        }),
    )
    return { port: (server.address() as AddressInfo).port, upgrades: () => upgrades }
  }

  async function openPage(url: string): Promise<Page> {
    // Observed here: the first Chrome start under the isolated TEMP never answers its DevTools socket, and a fresh profile on the next start does; each failed attempt is ended and its profile removed.
    let profile = ''
    let browser: Browser | undefined
    for (let attempt = 0; browser === undefined; attempt++) {
      profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-real-chrome-'))
      const sandboxed = borrowRealProfileEnv()
      try {
        browser = await puppeteer.launch({ headless: true, executablePath: chrome!, args: ['--no-sandbox', '--no-first-run', '--no-default-browser-check'], userDataDir: profile, timeout: 10_000 })
      } catch (err) {
        try {
          fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
        } catch {
          // The dead Chrome may still hold the profile for a moment; the run's TEMP directory is removed at the end.
        }
        if (attempt >= 2) throw err
      } finally {
        restoreSandboxedProfileEnv(sandboxed)
      }
    }
    const started = browser
    closers.push(async () => {
      await started.close()
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    })
    const page = await browser.newPage()
    await page.evaluateOnNewDocument(withdrawUninterceptedEgress)
    await page.goto(url, { waitUntil: 'load' })
    return page
  }

  it('lets a script that opens a socket at start go on and draw its text', async () => {
    const { port, upgrades } = await serve(
      (p) => `<!doctype html><body><script>const s = new WebSocket('ws://127.0.0.1:${p}/'); s.onclose = () => { document.body.textContent = 'drawn' }; document.title = 'started'</script></body>`,
    )
    const page = await openPage(`http://127.0.0.1:${port}/`)
    await page.waitForFunction(() => document.body.textContent === 'drawn')
    expect(await page.title()).toBe('started')
    expect(upgrades()).toBe(0)
  }, 60_000)

  it('keeps a Blob worker from reaching a loopback server', async () => {
    const { port, upgrades } = await serve(
      (p) =>
        `<!doctype html><body><script>const url = URL.createObjectURL(new Blob(["new WebSocket('ws://127.0.0.1:${p}/')"], { type: 'text/javascript' })); const w = new Worker(url); w.onerror = () => { document.body.textContent = 'worker refused' }</script></body>`,
    )
    const page = await openPage(`http://127.0.0.1:${port}/`)
    await page.waitForFunction(() => document.body.textContent === 'worker refused')
    expect(upgrades()).toBe(0)
  }, 60_000)
})
