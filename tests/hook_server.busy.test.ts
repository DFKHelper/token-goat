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

  // CI's request loop started after dispatch, so slow CLI execution could consume its full retry window before the reply began. Pause the reader after reply bytes arrive, then try the next call once.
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
    let markStalled: () => void = () => undefined
    const stalled = new Promise<void>((resolve) => (markStalled = resolve))
    const slow = rawRequest(
      distEndpoint(sb, 0),
      readServerKey(sb.dataDir) as Buffer,
      // 05fc89fc0 caps a printed value at the overflow guard; the guard is off here so the whole 4 MB still has to leave the server.
      { kind: 'cli', argv: ['json-query', 'big.json', 'big'], env: { ...sb.env, TOKEN_GOAT_OVERFLOW_GUARD: 'false' }, cwd: sb.proj },
      { stallAfterBytes: 64 * 1024, onStalled: markStalled },
    )
    await slow.dispatched
    await stalled
    const driver = path.join(sb.base, 'until-served.mjs')
    fs.writeFileSync(
      driver,
      [
        "import { pathToFileURL } from 'node:url'",
        'const [clientPath, input] = process.argv.slice(2)',
        'const { callServer } = await import(pathToFileURL(clientPath).href)',
        'const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined))',
        // The higher handshake allowance isolates response-drain behavior from handshake latency tuning.
        "const reply = await callServer({ kind: 'hook', event: 'pre_tool_use', input, elapsedMs: performance.now(), env, cwd: process.cwd() }, { handshakeMs: 10000 })",
        "process.stderr.write(JSON.stringify({ served: reply !== undefined }) + '\\n')",
        'process.stdout.write(String(reply !== undefined))',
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
    // The answer drained whole once its caller read it: every key is there. A text result over 30,000 bytes opens with one `[token-goat: N lines, M bytes]` line (withLargeResultHeader); the JSON after it parses only if the answer arrived whole.
    const stdout = 'stdout' in reply ? reply.stdout : ''
    const body = stdout.slice(stdout.indexOf('\n') + 1)
    expect(stdout.startsWith('[token-goat: ')).toBe(true)
    expect(Object.keys(JSON.parse(body) as object).length).toBe(keys)
    await expectServedBySlot(sb, { 0: 2 })
  })
})
