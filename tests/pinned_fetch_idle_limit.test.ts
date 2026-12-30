/** A download that receives no byte for the idle limit is ended, and one that keeps moving is not (src/pinned_fetch.ts::idleGuard, downloadPinned). PROVENANCE: HAND-DERIVED. The stall is a scripted local 127.0.0.1 server that answers nothing or half a body and then holds the socket; the guard's arithmetic is driven with fake timers, so no row waits on the clock. */
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { allowNetworkInDescribe } from './helpers/network_opt_out.js'
import { downloadPinned, idleGuard, setPinnedIdleLimitForTesting, setPinnedRetryDelayForTesting } from '../src/pinned_fetch.js'

describe('idleGuard', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('aborts after the limit with no byte, and not before', () => {
    const guard = idleGuard(60_000)
    vi.advanceTimersByTime(59_999)
    expect(guard.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(guard.signal.aborted).toBe(true)
    expect(String((guard.signal.reason as Error).message)).toContain('no data received for 60 s')
  })

  it('is restarted by each byte, so a slow download that keeps moving is never cut', () => {
    const guard = idleGuard(60_000)
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(59_000)
      guard.touch()
    }
    expect(guard.signal.aborted).toBe(false)
    vi.advanceTimersByTime(60_000)
    expect(guard.signal.aborted).toBe(true)
  })

  it('leaves no timer behind once cleared', () => {
    const guard = idleGuard(60_000)
    guard.touch()
    guard.clear()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(120_000)
    expect(guard.signal.aborted).toBe(false)
  })
})

describe('downloadPinned against a server that goes quiet', () => {
  allowNetworkInDescribe()
  let tmp = ''
  const held: http.Server[] = []

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-idle-'))
    setPinnedRetryDelayForTesting(0)
    setPinnedIdleLimitForTesting(50)
  })
  afterEach(async () => {
    setPinnedIdleLimitForTesting(null)
    setPinnedRetryDelayForTesting(null)
    for (const server of held.splice(0)) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  })

  async function serve(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler)
    held.push(server)
    const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
    return `http://127.0.0.1:${port}/f.bin`
  }

  const PINNED = { name: 'f.bin', sha256: '0'.repeat(64), bytes: 100 }

  it('ends a request that is never answered', async () => {
    const url = await serve(() => undefined)
    await expect(downloadPinned(url, PINNED, path.join(tmp, 'f.bin'))).rejects.toThrow(/no data received/)
  })

  it('ends a body that stops partway, and leaves no scratch file', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': 100 })
      res.write(Buffer.alloc(10))
    })
    await expect(downloadPinned(url, PINNED, path.join(tmp, 'f.bin'))).rejects.toThrow(/broke off after .*no data received/)
    expect(fs.readdirSync(tmp).filter((n) => n.endsWith('.partial'))).toEqual([])
  })
})
