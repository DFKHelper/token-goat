/** The stats batch on the status surface: a status request writes the rows a resident hook server holds (src/hook_server.ts, the status branch), and the count of rows a failed flush dropped is shown by `hook-server status` (src/cli_hook_server.ts) and by `doctor` (src/cli_doctor.ts). The flush cases run the built bundle's server through the real client; the rendering cases call the two renderers directly. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { checkHookServer } from '../src/cli_doctor.js'
import { formatHookServerStatus } from '../src/cli_hook_server.js'
import { dataDirForHome } from '../src/constants.js'
import { touchMarker, type ServerStatus } from '../src/hook_ipc.js'
import Database from '../src/sqlite_driver.js'
import { BUNDLE } from './helpers/bundle.js'
import { removeTree } from './helpers/remove_tree.js'

// HAND-DERIVED: the ServerStatus fields src/hook_ipc.ts declares, with values chosen so each rendered line is easy to read.
function status(over: Partial<ServerStatus> = {}): ServerStatus {
  return { pid: 4242, slot: 0, version: '9.9.9', startedAt: 1_000, lastUsedAt: 2_000, served: 17, errors: 0, ...over }
}

describe('dropped stats rows on the status surfaces', () => {
  it('leaves a healthy server status line unchanged', () => {
    const line = formatHookServerStatus(status(), 61_000)
    expect(line).not.toContain('dropped')
    expect(formatHookServerStatus(status({ statRowsDropped: 0 }), 61_000)).toBe(line)
  })

  it('names the dropped count in the status line once a flush has dropped rows', () => {
    expect(formatHookServerStatus(status({ statRowsDropped: 6 }), 61_000)).toContain(', 6 stats rows dropped')
  })

  it('names the dropped count in the doctor line of a running server', () => {
    const r = checkHookServer({ enabled: true, statuses: [status({ statRowsDropped: 6 })] })
    expect(r).toEqual({ name: 'Hook server', status: 'ok', message: '1 running (slot 0, pid 4242, 17 served, 6 stats rows dropped)' })
  })

  it('leaves the doctor line unchanged when no row was dropped', () => {
    const r = checkHookServer({ enabled: true, statuses: [status({ statRowsDropped: 0 })] })
    expect(r.message).toBe('1 running (slot 0, pid 4242, 17 served)')
  })
})

interface Sandbox {
  base: string
  dataDir: string
  proj: string
  env: Record<string, string>
  children: ChildProcess[]
}

const sandboxes: Sandbox[] = []
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// A private data directory, token-goat home and project directory, with the server turned on. realpath expands a Windows 8.3 temp path so the data directory the server derives matches the one this test reads.
function sandbox(): Sandbox {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stsf-')))
  const dataDir = dataDirForHome(base)
  const envRoot = process.platform === 'win32' ? path.dirname(path.dirname(dataDir)) : path.dirname(dataDir)
  const proj = path.join(base, 'proj')
  fs.mkdirSync(proj, { recursive: true })
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  Object.assign(env, {
    HOME: base,
    USERPROFILE: base,
    LOCALAPPDATA: envRoot,
    XDG_DATA_HOME: envRoot,
    APPDATA: base,
    XDG_CONFIG_HOME: base,
    TOKEN_GOAT_HOME: path.join(base, 'tg-home'),
    TOKEN_GOAT_HOOK_SERVER: '1',
  })
  const sb: Sandbox = { base, dataDir, proj, env, children: [] }
  sandboxes.push(sb)
  return sb
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop() as Sandbox
    spawnSync(process.execPath, [BUNDLE, 'hook-server', 'stop'], { cwd: sb.proj, env: sb.env, timeout: 30_000 })
    for (const child of sb.children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve))
        child.kill()
        await exited
      }
    }
    removeTree(sb.base)
  }
})

function cli(sb: Sandbox, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BUNDLE, ...args], { cwd: sb.proj, env: sb.env, encoding: 'utf8', timeout: 30_000 })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

function statuses(sb: Sandbox): ServerStatus[] {
  const res = cli(sb, ['hook-server', 'status', '--json'])
  expect(res.status, res.stderr).toBe(0)
  return JSON.parse(res.stdout) as ServerStatus[]
}

function startServer(sb: Sandbox): void {
  const child = spawn(process.execPath, [BUNDLE, 'hook-server', 'run', '--slot', '0'], { cwd: sb.base, env: sb.env, stdio: ['ignore', 'pipe', 'pipe'] })
  sb.children.push(child)
  child.stdout?.resume()
  child.stderr?.resume()
}

// A status that exits 1 with `conclusive: false` is a server still starting (a key file not yet complete), so it is "not yet", and any other failure stays strict.
function answeringSlotZero(sb: Sandbox): boolean {
  const res = cli(sb, ['hook-server', 'status', '--json'])
  if (res.status === 1 && (JSON.parse(res.stdout || '{}') as { conclusive?: unknown }).conclusive === false) return false
  return statuses(sb).some((s) => s.slot === 0)
}

// Polls until the server on slot 0 answers a status request. The deadline only bounds the wait; the test asserts nothing about elapsed time.
async function waitForServer(sb: Sandbox): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!answeringSlotZero(sb)) {
    if (Date.now() > deadline) throw new Error('the hook server on slot 0 never answered a status request')
    await sleep(100)
  }
}

// Marks slots 1 and 2 as just spawned, so the client's autostart rate limit keeps the relay on slot 0.
function blockAutostart(sb: Sandbox): void {
  for (const slot of [1, 2]) touchMarker(`spawn-${slot}`, 'blocked by test', sb.dataDir)
}

// Relays one hook call through the real client module, the way a shim does, and returns what the server answered (null when nothing was dispatched).
function relayDeny(sb: Sandbox, sessionId: string): string | null {
  const driver = path.join(sb.base, 'relay-driver.mjs')
  fs.writeFileSync(
    driver,
    `import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [clientPath, event] = process.argv.slice(2)
const { relayViaServer } = await import(pathToFileURL(clientPath).href)
const out = await relayViaServer(event, readFileSync(0, 'utf8'))
process.stdout.write(JSON.stringify({ out: out ?? null }))
`,
  )
  const client = path.join(path.dirname(BUNDLE), 'token-goat-hook-client.mjs')
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'find . -name "*.ts" | xargs grep -l TokenGoat' }, session_id: sessionId })
  const res = spawnSync(process.execPath, [driver, client, 'pre_tool_use'], { cwd: sb.proj, env: sb.env, input: payload, encoding: 'utf8', timeout: 30_000 })
  expect(res.status, res.stderr).toBe(0)
  return (JSON.parse(res.stdout ?? '') as { out: string | null }).out
}

// Counts the server's stats rows that match a SQL condition, every row by default.
function statRows(sb: Sandbox, where = '1 = 1'): number {
  const file = path.join(sb.dataDir, 'global.db')
  if (!fs.existsSync(file)) return 0
  const db = new Database(file, { readonly: true })
  try {
    return (db.prepare(`SELECT COUNT(*) AS c FROM stats WHERE ${where}`).get() as { c: number }).c
  } finally {
    db.close()
  }
}

// The rows of the relayed hook call that the server's stats table holds: one pre_tool_use row per deny.
function hookRows(sb: Sandbox): number {
  return statRows(sb, "kind = 'hook:pre_tool_use'")
}

describe('a status request flushes the rows the server holds', () => {
  it('writes the one held row when a status request arrives', async () => {
    const sb = sandbox()
    startServer(sb)
    await waitForServer(sb)
    blockAutostart(sb)
    expect(relayDeny(sb, 'status-flush-one')).not.toBeNull()
    // The row is held until a quiet period, a status request, or the row threshold; the status request is what writes it here.
    statuses(sb)
    expect(hookRows(sb)).toBe(1)
  })

  it('writes nothing on a second status request once the held row is flushed, and reports no drop', async () => {
    const sb = sandbox()
    startServer(sb)
    await waitForServer(sb)
    blockAutostart(sb)
    expect(relayDeny(sb, 'status-flush-none')).not.toBeNull()
    statuses(sb)
    expect(hookRows(sb)).toBe(1)
    const again = statuses(sb)
    expect(hookRows(sb)).toBe(1)
    expect(again.find((s) => s.slot === 0)?.statRowsDropped ?? 0).toBe(0)
  })

  it('counts the rows a failed flush drops, and the next status reply reports the count', async () => {
    const sb = sandbox()
    startServer(sb)
    await waitForServer(sb)
    blockAutostart(sb)
    // The first flush creates global.db and its stats table, so the refusing trigger below has a table to attach to.
    const rowsBeforeSeed = statRows(sb)
    expect(relayDeny(sb, 'status-flush-seed')).not.toBeNull()
    statuses(sb)
    expect(hookRows(sb)).toBe(1)
    // The seed relay's flushed rows are what one relay writes; the refused flush below holds the same relay's rows.
    const rowsPerRelay = statRows(sb) - rowsBeforeSeed
    expect(rowsPerRelay).toBeGreaterThan(0)
    // A trigger that refuses every stats insert makes the next flush's write fail through the real SQLite path.
    const db = new Database(path.join(sb.dataDir, 'global.db'))
    try {
      db.exec("CREATE TRIGGER refuse_stats BEFORE INSERT ON stats BEGIN SELECT RAISE(ABORT, 'refused by test'); END")
    } finally {
      db.close()
    }
    expect(relayDeny(sb, 'status-flush-drop')).not.toBeNull()
    expect(statuses(sb).find((s) => s.slot === 0)?.statRowsDropped).toBe(rowsPerRelay)
    expect(hookRows(sb)).toBe(1)
  })
})
