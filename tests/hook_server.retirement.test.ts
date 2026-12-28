import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { ensureInstallId } from '../src/resident_process.js'
import { configStamp, markerAgeMs, markerPath, nonce, PROTOCOL_VERSION, readFrames, readMarker, readServerKey, writeFrame } from '../src/hook_ipc.js'

import { type Env, bashDenyPayload, blockAutostart, cli, cold, distEndpoint, exitsWithin, expectSameRun, expectServedBySlot, expectServedTotal, inDataDir, occupy, pidAlive, rawRequest, registerHookServerCleanup, relay, sandbox, sandboxOnDistCopy, startServer, statuses, until, waitForSlots, writeConfig } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

describe('retirement', () => {
  it('retires over the RSS ceiling while a request is still in flight', async () => {
    const sb = sandbox()
    const rssMarker = path.join(sb.base, 'rss-high')
    const preload = path.join(sb.base, 'rss-preload.cjs')
    const preloadArg = preload.split(path.sep).join('/')
    fs.writeFileSync(
      preload,
      `const fs = require('node:fs')\nconst original = process.memoryUsage.bind(process)\nprocess.memoryUsage = () => fs.existsSync(${JSON.stringify(rssMarker)}) ? { ...original(), rss: 1073741825 } : original()\n`,
    )
    const nodeOptions = [process.env['NODE_OPTIONS'], `--require="${preloadArg}"`]
      .filter((value): value is string => Boolean(value))
      .join(' ')
    const server = startServer(sb, 0, { NODE_OPTIONS: nodeOptions })
    const [slot] = await waitForSlots(sb, [0])
    expect(slot?.pid).toBe(server.child.pid)
    const spawn = markerPath('spawn-0', sb.dataDir)
    fs.writeFileSync(spawn, 'test marker')
    const held = occupy(sb, readServerKey(sb.dataDir) as Buffer)
    await held.running()

    fs.writeFileSync(rssMarker, 'over ceiling')
    await until('RSS retirement to clear the spawn marker during the held request', () =>
      fs.existsSync(spawn) ? undefined : true,
    )
    held.release()
    const reply = await held.reply
    expect('status' in reply ? reply.status : reply).toBe(0)
    expect(await exitsWithin(server.exit, 5000)).toBe(0)
  })

  it('retires on its next contact once a bundle entry file is replaced, and the next call starts a fresh server', async () => {
    const { sb, copy } = sandboxOnDistCopy()
    const server = startServer(sb, 0)
    const [first] = await waitForSlots(sb, [0])
    expect(first?.pid).toBe(server.child.pid)
    fs.appendFileSync(path.join(copy, 'token-goat-hook-client.mjs'), '\n// replaced by a newer build\n')

    expect(statuses(sb)).toEqual([])
    expect(await exitsWithin(server.exit, 5000)).toBe(0)

    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(true)
    const [fresh] = await waitForSlots(sb, [0])
    expect(fresh?.pid).not.toBe(first?.pid)
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    await expectServedTotal(sb, 1)
  })

  it('starts the new build on the next call even when the retired server was itself started moments before', async () => {
    const { sb, copy } = sandboxOnDistCopy()
    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    // The first call starts slot 0 and records when, which is what throttles the next start.
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    const [first] = await waitForSlots(sb, [0])
    expect(markerAgeMs('spawn-0', sb.dataDir)).toBeLessThan(30_000)
    fs.appendFileSync(path.join(copy, 'token-goat-hook-client.mjs'), '\n// replaced by a newer build\n')
    expect(statuses(sb)).toEqual([])
    await until('the retired server to exit', () => (first !== undefined && !pidAlive(first.pid) ? true : undefined))

    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    const [fresh] = await waitForSlots(sb, [0])
    expect(fresh?.pid).not.toBe(first?.pid)
  })

  it('exits at once under TOKEN_GOAT_HOOK_SERVER=0, recording the config it read, and clients stop starting one until the config changes', async () => {
    const sb = sandbox()
    const run = cli(sb, ['hook-server', 'run', '--slot', '0'], { env: { TOKEN_GOAT_HOOK_SERVER: '0' } })
    expect(run.status).toBe(0)
    const stamp = inDataDir(sb, () => configStamp())
    expect(stamp).toBe('absent')
    expect(readMarker('disabled', sb.dataDir)).toBe(stamp)

    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(false)

    writeConfig(sb, '[hooks]\nserver = true\n', new Date('2026-02-01T00:00:00Z'))
    expect(inDataDir(sb, () => configStamp())).not.toBe(stamp)
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(true)
    await waitForSlots(sb, [0])
  })

  it('exits at once when hooks.server = false, and a config edit re-enables autostart', async () => {
    const sb = sandbox({ serverEnv: 'unset' })
    writeConfig(sb, '[hooks]\nserver = false\n', new Date('2026-02-01T00:00:00Z'))
    const run = cli(sb, ['hook-server', 'run', '--slot', '0'])
    expect(run.status).toBe(0)
    const stamp = inDataDir(sb, () => configStamp())
    expect(stamp).not.toBe('absent')
    expect(readMarker('disabled', sb.dataDir)).toBe(stamp)

    expect(relay(sb, 'pre_tool_use', bashDenyPayload('hs-disabled-1'))).toBeNull()
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(false)

    writeConfig(sb, '[hooks]\nserver = true\n', new Date('2026-02-01T00:00:10Z'))
    expect(relay(sb, 'pre_tool_use', bashDenyPayload('hs-disabled-2'))).toBeNull()
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(true)
    await waitForSlots(sb, [0])
  })

  it('retires a running server on its next contact once the config turns it off', async () => {
    const sb = sandbox({ serverEnv: 'unset' })
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    writeConfig(sb, '[hooks]\nserver = false\n', new Date('2026-03-01T00:00:00Z'))

    const expected = cold(sb, ['section', 'notes.md::Alpha'])
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    expect(await exitsWithin(server.exit, 5000)).toBe(0)
    expect(readMarker('disabled', sb.dataDir)).toBe(inDataDir(sb, () => configStamp()))
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), expected)
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(false)
  })

  // HAND-DERIVED: a request runs under its caller's environment (swapEnv), and a contact arriving meanwhile used to be judged under that environment too. A caller with TOKEN_GOAT_HOOK_SERVER unset (which hook_client.ts serverEnabled treats as on) made a server started with it set read hooks.server = false instead, and retire.
  it("judges a contact that arrives mid-request by the server's own environment, not the environment of the request in flight", async () => {
    const sb = sandbox()
    writeConfig(sb, '[hooks]\nserver = false\n', new Date('2026-03-01T00:00:00Z'))
    blockAutostart(sb, [1, 2])
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    const callerEnv: Env = { ...sb.env }
    delete callerEnv['TOKEN_GOAT_HOOK_SERVER']
    // `compress` runs a child that holds the server inside the request, under callerEnv, while the next contact arrives; the child's own marker says it is running.
    const held = occupy(sb, readServerKey(sb.dataDir) as Buffer, 3000, callerEnv)
    await held.dispatched
    await held.running()
    expect(cli(sb, ['hook-server', 'status']).stdout).toContain('slot 0: pid')
    const reply = await held.reply
    expect('status' in reply ? reply.status : reply).toBe(0)
    expect(readMarker('disabled', sb.dataDir)).toBeUndefined()
    expect(await exitsWithin(server.exit, 500)).toBe('still running')
    // The contact goes straight to slot 0. Routed through the client, a slot 0 still in its handshake past HEDGE_MS (src/hook_client.ts) can lose to the hedge's absent answer and run cold: same output, no served count. That routing is tested in tests/hook_client_hedge.test.ts; this row asserts the server's judgment on a contact sent to it directly.
    const contact = await rawRequest(distEndpoint(sb, 0), readServerKey(sb.dataDir) as Buffer, { kind: 'cli', argv: ['section', 'notes.md::Alpha'], env: callerEnv, cwd: sb.proj }).reply
    expect(contact).toMatchObject({ ok: true, stdout: cold(sb, ['section', 'notes.md::Alpha']).stdout })
    await expectServedBySlot(sb, { 0: 2 })
    expectSameRun(cli(sb, ['section', 'notes.md::Alpha']), cold(sb, ['section', 'notes.md::Alpha']))
  })

  it('records why a start failed in the failed marker, and clears it once a server is listening', async () => {
    const sb = sandbox()
    const bad = cli(sb, ['hook-server', 'run', '--slot', '9'])
    expect(bad.status).not.toBe(0)
    expect(bad.stderr).toContain('--slot must be an integer from 0 to 2')
    expect(readMarker('failed', sb.dataDir)).toBe('slot 9: --slot must be an integer from 0 to 2')

    startServer(sb, 0)
    await waitForSlots(sb, [0])
    expect(readMarker('failed', sb.dataDir)).toBeUndefined()
  })

  // A caller that has its challenge but not yet its answer counts its request as handed over the moment it sends it, and a request handed over and never answered fails open to `{}`: the hook's own output is lost rather than run twice. So a server that stops must tell such a caller it is retiring, which the caller reads as "run it yourself", instead of exiting under it. HAND-DERIVED interleaving: a caller that holds its challenge while another asks the server to stop, the order an idle timeout or a `hook-server stop` meets a call in progress.
  it('tells a caller waiting between its challenge and its request that it is retiring, rather than exiting under it', async () => {
    const sb = sandbox()
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    const key = readServerKey(sb.dataDir) as Buffer
    const endpoint = distEndpoint(sb, 0)
    const held = net.connect(endpoint)
    const frames: Array<Record<string, unknown>> = []
    let challenged: () => void = () => undefined
    const gotChallenge = new Promise<void>((resolve) => (challenged = resolve))
    const closed = new Promise<void>((resolve) => held.once('close', () => resolve()))
    held.on('error', () => undefined)
    held.on('connect', () => writeFrame(held, { t: 'hello', v: PROTOCOL_VERSION, nc: nonce() }))
    readFrames(
      held,
      (msg) => {
        frames.push(msg)
        if (msg['t'] === 'challenge') challenged()
      },
      () => undefined,
    )
    await gotChallenge

    const stopped = rawRequest(endpoint, key, { kind: 'stop' })
    expect((await stopped.reply).ok).toBe(true)
    await closed

    expect(frames.map((f) => f['t'])).toEqual(['challenge', 'stale'])
    expect(await exitsWithin(server.exit, 5000)).toBe(0)
  })

  // HAND-DERIVED: two servers started past the same dead socket file each remove it and listen, so the first is left listening on a file the second replaced, reachable by nobody, and a Unix socket is unlinked by whichever server closes it: the orphan's eventual close took the live server's socket with it.
  it.skipIf(process.platform === 'win32')('exits on its own once another server has replaced its socket file, and leaves that file in place', async () => {
    const sb = sandbox()
    blockAutostart(sb, [0, 1])
    const orphan = startServer(sb, 0)
    await waitForSlots(sb, [0])
    const endpoint = distEndpoint(sb, 0)
    fs.rmSync(endpoint)
    const other = net.createServer()
    await new Promise<void>((resolve) => other.listen(endpoint, resolve))
    try {
      expect(await exitsWithin(orphan.exit, 8000)).toBe(0)
      expect(fs.existsSync(endpoint)).toBe(true)
    } finally {
      other.close()
    }
  })

  it('uninstall --purge stops every running server before deleting the data directory', async () => {
    const sb = sandbox()
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    // A purge keeps a named data folder with no install-id or global.db; a real one has the id its servers were started with.
    expect(ensureInstallId(sb.dataDir).status).toBe('ok')
    const purge = cli(sb, ['uninstall', '--purge'])
    expect(purge.status, purge.stderr).toBe(0)
    expect(purge.stdout).toContain('Purged')
    expect(fs.existsSync(sb.dataDir)).toBe(false)
    // Without the stop the server outlives the purge by up to KEY_CHECK_MS (2s), waiting to notice its key file is gone.
    expect(await exitsWithin(server.exit, 5000)).toBe(0)
  })
})
