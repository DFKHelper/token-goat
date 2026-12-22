import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { markerPath, readServerKey } from '../src/hook_ipc.js'
import Database from '../src/sqlite_driver.js'

import { blockAutostart, cli, cold, distEndpoint, exitsWithin, expectSameRun, expectServedBySlot, occupy, rawRequest, registerHookServerCleanup, runNodeAsync, sandbox, servedBySlot, startServer, waitForSlots } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

describe('busy servers', () => {
  it('sends a second concurrent call to the next slot while slot 0 is busy, and both answer correctly', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    startServer(sb, 1)
    await waitForSlots(sb, [0, 1])
    const expected = cold(sb, ['section', 'notes.md::Beta'])
    const held = occupy(sb, readServerKey(sb.dataDir) as Buffer)
    await held.dispatched
    await held.running()
    expectSameRun(cli(sb, ['section', 'notes.md::Beta']), expected)
    held.release()
    const reply = await held.reply
    expect(reply.ok).toBe(true)
    expect('status' in reply ? reply.status : undefined).toBe(0)
    // Slot 0 served only the request holding it, and the concurrent call was served once somewhere else; a third slot may have been started beside them (hedging on a loaded machine) but serves nothing.
    const served = servedBySlot(sb)
    expect(served[0]).toBe(1)
    expect(Object.values(served).reduce((sum, n) => sum + n, 0)).toBe(2)
  })

  it('falls back to a local run when every running slot is busy, and starts the next slot for later calls', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const expected = cold(sb, ['section', 'notes.md::Beta'])
    const held = occupy(sb, readServerKey(sb.dataDir) as Buffer)
    await held.dispatched
    await held.running()
    expectSameRun(cli(sb, ['section', 'notes.md::Beta']), expected)
    expect(fs.existsSync(markerPath('spawn-1', sb.dataDir))).toBe(true)
    held.release()
    expect((await held.reply).ok).toBe(true)
    // Slot 0 served only the request holding it: the concurrent call ran locally rather than queueing behind it.
    const list = await waitForSlots(sb, [0, 1])
    expect(list.map((s) => [s.slot, s.served])).toEqual([
      [0, 1],
      [1, 0],
    ])
  })

  // HAND-DERIVED: a server mid-request used to answer every handshake with `busy`, which `hook-server status` and `stop` read as no server at all.
  it('lists and stops a server that is in the middle of a request, which still gets its answer', async () => {
    const sb = sandbox()
    blockAutostart(sb, [1])
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    const held = occupy(sb, readServerKey(sb.dataDir) as Buffer, 3000)
    await held.dispatched
    await held.running()
    const status = cli(sb, ['hook-server', 'status'])
    expect(status.stdout).toContain('slot 0: pid')
    const stop = cli(sb, ['hook-server', 'stop'])
    expect(stop.stdout.trim()).toBe('Stopped 1 hook server.')
    const reply = await held.reply
    expect('status' in reply ? reply.status : reply).toBe(0)
    expect(await exitsWithin(server.exit, 5000)).toBe(0)
  })

  it('writes each call stats row after answering it, without losing a row or turning away the next back-to-back call', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    blockAutostart(sb, [1, 2])
    const calls = 25
    const driver = path.join(sb.base, 'back-to-back.mjs')
    fs.writeFileSync(
      driver,
      [
        "import { pathToFileURL } from 'node:url'",
        'const [clientPath, input, calls] = process.argv.slice(2)',
        'const { callServer } = await import(pathToFileURL(clientPath).href)',
        // FORMAT-DERIVED from src/hook_client.ts relayViaServer, which builds this request with the same fields. The handshake allowance is raised from its 150ms default because that default is how long a caller will wait on a slow machine before running locally, a tuning choice this test is not about: with it out of the way, a call turned away here was told busy, which is the defect.
        'const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined))',
        'let served = 0',
        'const turnedAway = []',
        'for (let i = 0; i < Number(calls); i++) {',
        "  const reply = await callServer({ kind: 'hook', event: 'pre_tool_use', input, elapsedMs: performance.now(), env, cwd: process.cwd() }, { handshakeMs: 10000 })",
        '  if (reply !== undefined) served++',
        '  else turnedAway.push(i)',
        '}',
        "if (turnedAway.length > 0) process.stderr.write('turned away: calls ' + turnedAway.join(', '))",
        'process.stdout.write(String(served))',
        '',
      ].join('\n'),
    )
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 'back-to-back' })
    const run = await runNodeAsync(sb, [driver, path.join(path.dirname(sb.bundle), 'token-goat-hook-client.mjs'), input, String(calls)], {})
    expect(run.status, run.stderr).toBe(0)
    // Every call reached slot 0. One told it was busy would have gone to slot 1, found nothing there, and run locally.
    expect(run.stdout, run.stderr).toBe(String(calls))
    await expectServedBySlot(sb, { 0: calls })
    // The server answers before it writes the row, so a row missing here is one that was deferred and never written.
    const db = new Database(path.join(sb.dataDir, 'global.db'), { readonly: true })
    try {
      expect((db.prepare("SELECT COUNT(*) AS c FROM stats WHERE kind = 'hook:pre_tool_use'").get() as { c: number }).c).toBe(calls)
    } finally {
      db.close()
    }
  })

  // CI caught the back-to-back test above turning away 3 to 5 of 25 calls on Windows: the server stayed busy until its answer had drained, and a caller that had already read it could reconnect first. A caller that stops reading stretches that window without limit, so it makes the case deterministic.
  it('serves the next call while an earlier caller is still reading its answer', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    blockAutostart(sb, [1, 2])
    // HAND-DERIVED size: 50,000 keys of about 70 bytes each print as roughly 4 MB, far past what a socket or pipe buffers, so the answer cannot finish leaving the server while its caller is not reading. json-query prints a subtree whole, where section and read cap what they print.
    const keys = 50_000
    const big: Record<string, string> = {}
    for (let i = 0; i < keys; i++) big[`k${i}`] = `${'v'.repeat(60)}${i}`
    fs.writeFileSync(path.join(sb.proj, 'big.json'), JSON.stringify({ big }))
    const slow = rawRequest(distEndpoint(sb, 0), readServerKey(sb.dataDir) as Buffer, { kind: 'cli', argv: ['json-query', 'big.json', 'big'], env: sb.env, cwd: sb.proj }, { stall: true })
    await slow.dispatched
    const driver = path.join(sb.base, 'until-served.mjs')
    fs.writeFileSync(
      driver,
      [
        "import { pathToFileURL } from 'node:url'",
        'const [clientPath, input] = process.argv.slice(2)',
        'const { callServer } = await import(pathToFileURL(clientPath).href)',
        'const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined))',
        // The slow request's command takes a moment to run, and the slot is rightly busy until it has, so the call is retried until it is served or the deadline passes. Matching the sibling test above, handshakeMs is raised past its 150ms fallback default so a loaded CI runner does not fail a test that is about whether a stalled reader blocks the next caller, not handshake latency tuning.
        'const started = Date.now()',
        'const deadline = started + 25000',
        'const tally = {}',
        'let served = false',
        'let firstServedMs = null',
        'while (!served && Date.now() < deadline) {',
        "  const reply = await callServer({ kind: 'hook', event: 'pre_tool_use', input, elapsedMs: performance.now(), env, cwd: process.cwd() }, { handshakeMs: 10000 })",
        "  const kind = reply === undefined ? 'undefined' : typeof reply === 'string' ? reply : 'served'",
        '  tally[kind] = (tally[kind] ?? 0) + 1',
        '  served = reply !== undefined',
        '  if (served) firstServedMs = Date.now() - started',
        '  if (!served) await new Promise((r) => setTimeout(r, 200))',
        '}',
        // Diagnostic for the next CI run: how the window was spent (attempts by outcome, and when the first served answer arrived), so a miss names whether the slot stayed busy or never answered.
        "process.stderr.write(JSON.stringify({ served, firstServedMs, elapsedMs: Date.now() - started, tally }) + '\\n')",
        'process.stdout.write(String(served))',
        '',
      ].join('\n'),
    )
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 'slow-reader' })
    const run = await runNodeAsync(sb, [driver, path.join(path.dirname(sb.bundle), 'token-goat-hook-client.mjs'), input], {})
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout, run.stderr).toBe('true')
    slow.resume()
    const reply = await slow.reply
    expect(reply.ok).toBe(true)
    // The answer drained whole once its caller read it: every key is there.
    expect('stdout' in reply ? Object.keys(JSON.parse(reply.stdout) as object).length : undefined).toBe(keys)
    await expectServedBySlot(sb, { 0: 2 })
  })
})
