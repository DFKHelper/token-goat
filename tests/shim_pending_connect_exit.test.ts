/** The shim exits after answering when a hedged route left a named-pipe connect pending (Windows), and not otherwise; a Copilot SessionStart probe answers its safe object even when the release exits at once. Provenance: the shim rows' fake sibling client and hook module are HAND-DERIVED from the exports src/hook_client.ts defines (relayViaServer, hasLeftPendingConnect) and from bridge_stat_after_answer.test.ts. The hook-client rows drive the real src/hook_client.ts over real named pipes: a child process holds all four instances of slot 0's pipe, so the next connect stays pending (measured on Node v26.13.1: the process stayed alive about 30 s after destroy); the other slots are HAND-DERIVED fakes that speak the hook_ipc handshake as hook_client_hedge.test.ts does. The Copilot row runs the generated COPILOT_CLI_HOOK_SCRIPT. Outcomes are asserted by exit status, stdout, a flag, or a settled promise, never by elapsed time. */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { tmpdir } from 'node:os'

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { PROTOCOL_VERSION, endpointFor, ensureServerKey, mac, nonce, readFrames, writeFrame } from '../src/hook_ipc.js'
import type { ServerReply } from '../src/hook_ipc.js'
import type * as HookClient from '../src/hook_client.js'
import { cleanupTrees, treeFixture } from './helpers/copilot_session_start_tree.js'

const tempDirs: string[] = []

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

/** A sibling client whose route answers `reply`; with `pending`, a ref'd timer stands in for the cancelled socket that keeps the loop open. */
function fakeClient(reply: string | undefined, pending: boolean): string {
  return `${pending ? 'const hold = setInterval(() => {}, 1000)\n' : ''}exports.relayViaServer = async () => ${JSON.stringify(reply)}
exports.hasLeftPendingConnect = () => ${pending}
`
}

/** The in-process fallback: its bookkeeping is deferred through `afterReply`, as relay.ts defers it. */
function fakeHookModule(logPath: string): string {
  return `import fs from 'node:fs'
export function relayInProcess(event, payload, harnessWaitMs, opts) {
  const book = () => { fs.appendFileSync(${JSON.stringify(logPath)}, 'stat\\n') }
  if (opts && opts.afterReply) opts.afterReply(book)
  else book()
  return '{}'
}
`
}

/** Preloaded before the shim so every non-empty stdout write appends `answer` to the same log, in call order; the shim's empty flush write before its exit is not an answer. */
function stdoutLogger(logPath: string): string {
  return `const fs = require('node:fs')
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...rest) => {
  if (String(chunk) !== '') fs.appendFileSync(${JSON.stringify(logPath)}, 'answer\\n')
  return write(chunk, ...rest)
}
`
}

interface ShimRun {
  status: number | null
  stdout: string
  order: string[]
}

/** Run one real generated shim in a fresh directory holding its sibling client and hook module; the exit status comes from the child's own exit event. */
function runShim(script: string, event: string, input: string, siblings: (logPath: string) => Record<string, string>): ShimRun {
  const cwd = fs.mkdtempSync(path.join(tmpdir(), 'tg-pending-connect-'))
  tempDirs.push(cwd)
  const logPath = path.join(cwd, 'order.log')
  const entryPath = path.join(cwd, 'fake-entry.js')
  const preloadPath = path.join(cwd, 'log-stdout.cjs')
  const shimPath = path.join(cwd, 'shim.js')
  fs.writeFileSync(entryPath, '', 'utf8')
  fs.writeFileSync(preloadPath, stdoutLogger(logPath), 'utf8')
  fs.writeFileSync(shimPath, script, 'utf8')
  for (const [name, body] of Object.entries(siblings(logPath))) fs.writeFileSync(path.join(cwd, name), body, 'utf8')
  // The failure deadline: a shim that never exits is killed here and its status is null.
  const child = spawnSync(process.execPath, ['--require', preloadPath, shimPath, event, entryPath], { cwd, input, encoding: 'utf8', timeout: 30000 })
  const order = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line !== '') : []
  return { status: child.status, stdout: child.stdout, order }
}

const PRE_TOOL_USE = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'pending-connect-claude', tool_name: 'Read', tool_input: { file_path: 'x.txt' } })
const ANSWER = '{"served":true}'

describe('shim exits after answering when a hedged connect was left pending', () => {
  it('served by the route while a pending connect is held: the shim answers and its process exits', () => {
    const run = runShim(CLAUDECODE_HOOK_SCRIPT, 'pre_tool_use', PRE_TOOL_USE, () => ({
      'token-goat-hook-client.cjs': fakeClient(ANSWER, true),
    }))
    expect(run.status).toBe(0)
    expect(run.stdout).toBe(ANSWER)
  })

  it('pending connect, answered in process: the answer is written before the stat and the process exits', () => {
    const run = runShim(CLAUDECODE_HOOK_SCRIPT, 'pre_tool_use', PRE_TOOL_USE, (logPath) => ({
      'token-goat-hook-client.cjs': fakeClient(undefined, true),
      'token-goat-hook.mjs': fakeHookModule(logPath),
    }))
    expect(run.status).toBe(0)
    expect(run.order).toEqual(['answer', 'stat'])
  })

})

// The blocking server: listens on the pipe named by argv[2], reports ready, then holds its event loop so no accept is serviced.
const HOLD_SCRIPT = `const net = require('node:net')
const server = net.createServer((s) => s.on('error', () => {}))
server.listen(process.argv[2], () => {
  process.send('ready')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)
})
`

interface Holder { child: ChildProcess; sockets: net.Socket[] }
interface Slot { server: net.Server; sockets: net.Socket[] }
const holders: Holder[] = []
const slots: Slot[] = []
const REPLY: ServerReply = { ok: true, stdout: 'served\n', status: 0 }
const REQUEST = { kind: 'hook' as const, event: 'pre_tool_use', input: '{}', elapsedMs: 0, env: {}, cwd: process.cwd() }
// Longer than any row runs: with it, the handshake timer (or the hedge) cannot be what a row sees.
const NEVER_MS = 600_000

// Each row loads a fresh hook client, so the module-level flag starts clear in every row. isolate-home sets TOKEN_GOAT_HOOK_SERVER=0 for the run; these rows need the server path on, as hook_client_hedge.test.ts does.
async function freshClient(): Promise<typeof HookClient> {
  vi.stubEnv('TOKEN_GOAT_HOOK_SERVER', '1')
  vi.resetModules()
  return import('../src/hook_client.js')
}

/** Holds slot 0's pipe: a child listens on it and four connections fill its instances, so the client's next connect stays pending. */
async function holdPipeInstances(endpoint: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'tg-pending-hold-'))
  tempDirs.push(dir)
  const script = path.join(dir, 'hold.cjs')
  fs.writeFileSync(script, HOLD_SCRIPT, 'utf8')
  const child = spawn(process.execPath, [script, endpoint], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
  const holder: Holder = { child, sockets: [] }
  holders.push(holder)
  await new Promise<void>((resolve, reject) => {
    child.once('message', () => resolve())
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`holder exited ${code}`)))
  })
  await Promise.all(Array.from({ length: 4 }, () => new Promise<void>((resolve, reject) => {
    const socket = net.connect(endpoint)
    holder.sockets.push(socket)
    socket.once('connect', () => resolve())
    socket.once('error', reject)
  })))
}

/** Listens on slot's pipe: `answer` completes the handshake and serves REPLY; `silent` accepts and never replies. Every slot is listened on, so no slot is ever absent and autostart never runs. */
async function serveSlot(slot: number, behavior: 'answer' | 'silent', key: Buffer): Promise<void> {
  const entry: Slot = { server: net.createServer(), sockets: [] }
  slots.push(entry)
  entry.server.on('connection', (socket: net.Socket) => {
    entry.sockets.push(socket)
    socket.on('error', () => undefined)
    let nc = ''
    let ns = ''
    readFrames(
      socket,
      (msg) => {
        if (msg['t'] === 'hello') {
          if (behavior === 'silent') return
          nc = String(msg['nc'])
          ns = nonce()
          writeFrame(socket, { t: 'challenge', v: PROTOCOL_VERSION, ns, mac: mac(key, 'S', nc, ns) })
          return
        }
        if (msg['t'] !== 'req') return
        const body = JSON.stringify(REPLY)
        writeFrame(socket, { t: 'res', mac: mac(key, 'R', nc, ns, body), body })
      },
      () => socket.destroy(),
    )
  })
  await new Promise<void>((resolve) => entry.server.listen(endpointFor(slot), resolve))
}

// Every row ends with its pipes released: a holder's exit and a slot's close are awaited, so the next row can listen on the same names.
async function stopHolder(holder: Holder): Promise<void> {
  for (const socket of holder.sockets) socket.destroy()
  if (holder.child.pid !== undefined) spawnSync('taskkill', ['/T', '/F', '/PID', String(holder.child.pid)], { stdio: 'ignore' })
  holder.child.kill()
  if (holder.child.exitCode === null && holder.child.signalCode === null) await new Promise((resolve) => holder.child.once('exit', resolve))
}

async function closeSlot(slot: Slot): Promise<void> {
  for (const socket of slot.sockets) socket.destroy()
  await new Promise<void>((resolve) => slot.server.close(() => resolve()))
}

afterEach(async () => {
  for (const holder of holders.splice(0)) await stopHolder(holder)
  for (const slot of slots.splice(0)) await closeSlot(slot)
  vi.unstubAllEnvs()
  cleanupTrees()
})

const winIt = it.skipIf(process.platform !== 'win32')

describe('hook client flags a named-pipe connect it abandons before completion (Windows)', () => {
  winIt('a served call leaves no pending connect: the flag stays clear', async () => {
    const client = await freshClient()
    const key = ensureServerKey()
    await serveSlot(0, 'answer', key)
    await serveSlot(1, 'silent', key)
    await serveSlot(2, 'silent', key)
    expect(await client.callServer(REQUEST, { autostart: false, handshakeMs: NEVER_MS, hedgeMs: NEVER_MS })).toEqual(REPLY)
    expect(client.hasLeftPendingConnect()).toBe(false)
  })

  winIt('the handshake timer abandons a pending connect: the flag is set and the call settles with no reply', async () => {
    const client = await freshClient()
    const key = ensureServerKey()
    await holdPipeInstances(endpointFor(0))
    await serveSlot(1, 'silent', key)
    await serveSlot(2, 'silent', key)
    expect(await client.relayViaServer('pre_tool_use', '{}')).toBeUndefined()
    expect(client.hasLeftPendingConnect()).toBe(true)
  })

  winIt('another slot answering cancels the pending connect: the flag is set', async () => {
    const client = await freshClient()
    const key = ensureServerKey()
    await holdPipeInstances(endpointFor(0))
    await serveSlot(1, 'answer', key)
    await serveSlot(2, 'silent', key)
    expect(await client.callServer(REQUEST, { autostart: false, handshakeMs: NEVER_MS })).toEqual(REPLY)
    expect(client.hasLeftPendingConnect()).toBe(true)
  })
})

describe('generated Copilot shim answers a SessionStart probe before its release', () => {
  it('answers {} when the release exits right after main settles', () => {
    const fixture = treeFixture()
    const source = fs.readFileSync(fixture.shim, 'utf8')
    const release = 'if (shimAbandoned || shimPendingConnect) process.stdout.write'
    expect(source).toContain(release)
    fs.writeFileSync(fixture.shim, source.replace(release, 'if (true) process.stdout.write'), 'utf8')
    const run = spawnSync(process.execPath, [fixture.shim, 'sessionStart'], {
      cwd: fixture.project,
      input: JSON.stringify({ sessionId: 's1', cwd: fixture.project }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: { ...fixture.env, TOKEN_GOAT_HOOK_PROBE: '1' },
    })
    expect(run.stdout).toBe('{}')
  })
})
