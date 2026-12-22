import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import Database from '../src/sqlite_driver.js'

import { type Sandbox, bashDenyPayload, blockAutostart, cli, cold, exitsWithin, registerHookServerCleanup, relay, sandbox, startServer, statuses, waitForSlots } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

// A resident server holds the stats rows it is sent and writes them off the answer path: on a status or stop, on exit, or once a flush fails and its rows are counted as dropped.
describe('stats rows held by a resident server', () => {
  const hookRows = (sb: Sandbox): number => {
    const db = new Database(path.join(sb.dataDir, 'global.db'), { readonly: true })
    try {
      return (db.prepare("SELECT COUNT(*) AS c FROM stats WHERE kind = 'hook:pre_tool_use'").get() as { c: number }).c
    } finally {
      db.close()
    }
  }

  it('writes the rows it holds when a stop exits the server', async () => {
    const sb = sandbox()
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    blockAutostart(sb, [1, 2])
    const calls = 5
    for (let i = 0; i < calls; i++) expect(relay(sb, 'pre_tool_use', bashDenyPayload(`held-exit-${i}`))).not.toBeNull()
    const stopped = cli(sb, ['hook-server', 'stop'])
    expect(stopped.status, stopped.stderr).toBe(0)
    expect(stopped.stdout).toContain('Stopped 1 hook server')
    expect(await exitsWithin(server.exit, 20_000)).toBe(0)
    expect(hookRows(sb)).toBe(calls)
  })

  it('counts the rows a failed flush drops, and keeps answering the calls that held them', async () => {
    const sb = sandbox()
    const server = startServer(sb, 0)
    await waitForSlots(sb, [0])
    blockAutostart(sb, [1, 2])
    // The status request flushes the first row, which creates global.db so its stats table can be renamed.
    expect(relay(sb, 'pre_tool_use', bashDenyPayload('dropped-setup'))).not.toBeNull()
    expect(statuses(sb).find((s) => s.slot === 0)?.statRowsDropped ?? 0).toBe(0)
    const held = 3
    // A trigger that aborts every insert fails the flush and leaves the schema alone, so the status CLI's schema bootstrap cannot repair it the way it would a renamed table.
    const failing = new Database(path.join(sb.dataDir, 'global.db'))
    try {
      failing.exec("CREATE TRIGGER fail_stats BEFORE INSERT ON stats BEGIN SELECT RAISE(ABORT, 'injected flush failure'); END")
      for (let i = 0; i < held; i++) expect(relay(sb, 'pre_tool_use', bashDenyPayload(`dropped-${i}`))).not.toBeNull()
      // Each deny call holds two rows: its hook:pre_tool_use row (relay.ts) and a session_hint row (hooks_bash.ts), and a failed flush drops every row it held.
      expect(statuses(sb).find((s) => s.slot === 0)?.statRowsDropped).toBe(held * 2)
    } finally {
      failing.exec('DROP TRIGGER fail_stats')
      failing.close()
    }
    expect(hookRows(sb)).toBe(1)
    const stopped = cli(sb, ['hook-server', 'stop'])
    expect(stopped.status, stopped.stderr).toBe(0)
    expect(await exitsWithin(server.exit, 20_000)).toBe(0)
  })

  it('writes the row of a hook run in-process when no resident server answers, at once', () => {
    const sb = sandbox({ serverEnv: 'unset' })
    const res = cold(sb, ['hook', 'pre_tool_use'], { input: bashDenyPayload('one-shot') })
    expect(res.status, res.stderr).toBe(0)
    expect((JSON.parse(res.stdout) as { decision?: string }).decision).toBe('block')
    expect(hookRows(sb)).toBe(1)
  })
})
