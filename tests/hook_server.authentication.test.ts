import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { mac, nonce, PROTOCOL_VERSION, readFrames, ensureServerKey, writeFrame } from '../src/hook_ipc.js'

import { bashDenyPayload, blockAutostart, cli, cliAsync, cold, distEndpoint, exitsWithin, expectSameRun, registerHookServerCleanup, relay, relayAsync, sandbox, servedBySlot, startServer, statuses, waitForSlots } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

describe('authentication', () => {
  it('never hands a request to a listener that cannot prove it holds the key, and the call still answers locally', async () => {
    const sb = sandbox()
    ensureServerKey(sb.dataDir)
    blockAutostart(sb, [1, 2])
    const frames: Array<Record<string, unknown>> = []
    const raw: Buffer[] = []
    // A squatter bound to slot 0's predictable name: it answers the hello with a challenge MACed under a key it made up, which is the best a process without the key file can do.
    const wrongKey = crypto.randomBytes(32)
    const squatter = net.createServer((socket) => {
      socket.on('data', (d: Buffer) => raw.push(d))
      socket.on('error', () => undefined)
      readFrames(
        socket,
        (msg) => {
          frames.push(msg)
          if (msg['t'] === 'hello') {
            const ns = nonce()
            writeFrame(socket, { t: 'challenge', v: PROTOCOL_VERSION, ns, mac: mac(wrongKey, 'S', String(msg['nc']), ns) })
          }
        },
        () => undefined,
      )
    })
    await new Promise<void>((resolve, reject) => {
      squatter.once('error', reject)
      squatter.listen(distEndpoint(sb, 0), () => resolve())
    })
    sb.cleanup.push(() => squatter.close())

    // Async spawns: the squatter lives in this process, and a blocking spawn would leave it unable to answer the client at all.
    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    expectSameRun(await cliAsync(sb, ['section', 'notes.md::Alpha']), expected)
    expect(await relayAsync(sb, 'pre_tool_use', bashDenyPayload('hs-squatter'))).toBeNull()

    // The client did reach the squatter (so the endpoint really is slot 0's), sent only its hellos, and nothing identifying the request.
    expect(frames.map((f) => f['t'])).toEqual(['hello', 'hello'])
    const seen = Buffer.concat(raw).toString('utf8')
    expect(seen).not.toContain('notes.md')
    expect(seen).not.toContain('xargs')
    expect(seen).not.toContain('"req"')
    // Closed here as well as in cleanup, for the reason the byte-long MAC test below gives: afterEach's blocking `hook-server stop` cannot be answered by a listener in this process and would wait out its 30s spawn timeout.
    await new Promise<void>((resolve) => squatter.close(() => resolve()))
  })

  it('refuses a server whose key no longer matches the key file, then serves again once the file is restored', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    blockAutostart(sb, [1, 2])
    const keyPath = path.join(sb.dataDir, 'hook-server.key')
    const original = fs.readFileSync(keyPath)
    fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o600 })

    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    expect(statuses(sb)).toEqual([])

    fs.writeFileSync(keyPath, original, { mode: 0o600 })
    expect(servedBySlot(sb)).toEqual({ 0: 0 })
  })

  it('dispatches nothing once the key file is gone, and the server exits on its own soon after', async () => {
    const sb = sandbox()
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    blockAutostart(sb, [0, 1, 2])
    fs.rmSync(path.join(sb.dataDir, 'hook-server.key'))

    expect(statuses(sb)).toEqual([])
    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    expect(relay(sb, 'pre_tool_use', bashDenyPayload('hs-nokey'))).toBeNull()
    // KEY_CHECK_MS in src/hook_server.ts is 2s; 8s leaves room for a loaded machine without letting a server that never checks pass.
    expect(await exitsWithin(server.exit, 8000)).toBe(0)
  })

  // HAND-DERIVED: 'é' is one UTF-16 code unit and two UTF-8 bytes, so this is as many characters as a hex HMAC-SHA256 digest and one byte longer, which is what a peer without the key can send in place of a MAC.
  const byteLongMac = `é${'0'.repeat(63)}`

  it('hangs up on a request whose MAC is as long as the real one in characters but not in bytes, and keeps serving', async () => {
    const sb = sandbox()
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    blockAutostart(sb, [0, 1, 2])
    const frames: Array<Record<string, unknown>> = []
    await new Promise<void>((resolve) => {
      const socket = net.connect(distEndpoint(sb, 0))
      socket.on('error', () => undefined)
      socket.on('close', () => resolve())
      socket.on('connect', () => writeFrame(socket, { t: 'hello', v: PROTOCOL_VERSION, nc: nonce() }))
      readFrames(
        socket,
        (msg) => {
          frames.push(msg)
          if (msg['t'] === 'challenge') writeFrame(socket, { t: 'req', mac: byteLongMac, body: JSON.stringify({ kind: 'status' }) })
        },
        () => undefined,
      )
    })
    expect(frames.map((f) => f['t'])).toEqual(['challenge'])
    expect(await exitsWithin(server.exit, 2000), server.stderr()).toBe('still running')
    expect(servedBySlot(sb)).toEqual({ 0: 0 })
  })

  it('refuses a listener whose challenge MAC is as long as the real one in characters but not in bytes, and the call still answers locally', async () => {
    const sb = sandbox()
    ensureServerKey(sb.dataDir)
    blockAutostart(sb, [1, 2])
    const frames: Array<Record<string, unknown>> = []
    const squatter = net.createServer((socket) => {
      socket.on('error', () => undefined)
      readFrames(
        socket,
        (msg) => {
          frames.push(msg)
          if (msg['t'] === 'hello') writeFrame(socket, { t: 'challenge', v: PROTOCOL_VERSION, ns: nonce(), mac: byteLongMac })
        },
        () => undefined,
      )
    })
    await new Promise<void>((resolve, reject) => {
      squatter.once('error', reject)
      squatter.listen(distEndpoint(sb, 0), () => resolve())
    })
    sb.cleanup.push(() => squatter.close())

    // Async spawns, as in the squatter test above: the listener lives in this process.
    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    expectSameRun(await cliAsync(sb, ['section', 'notes.md::Alpha']), expected)
    expect(await relayAsync(sb, 'pre_tool_use', bashDenyPayload('hs-byte-long-mac'))).toBeNull()
    // Both calls reached the squatter, so the endpoint really is slot 0's and each one met the byte-long MAC, and neither sent a request after it.
    expect(frames.map((f) => f['t'])).toEqual(['hello', 'hello'])
    // Closed here as well as in cleanup: the `hook-server stop` in afterEach is a blocking spawn, and a listener in this process still bound to slot 0 could not answer it, holding the stop to its 30s spawn timeout.
    await new Promise<void>((resolve) => squatter.close(() => resolve()))
  })
})
