/** `token-goat hook <event>` called directly (Gemini, Qwen, Antigravity, Hermes, and any bare-command bridge) asks the resident hook server first, as a shim does, and answers locally when none answers: the same bytes either way. */
import { spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { mac, markerPath, PROTOCOL_VERSION, readFrames, serverKeyPath, writeFrame } from '../src/hook_ipc.js'

import { type Run, type Sandbox, cold, distEndpoint, expectSameRun, expectServedTotal, registerHookServerCleanup, runNodeAsync, sandbox, sandboxOnDistCopy, sleep, startServer, statuses, waitForSlots } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

// HAND-DERIVED: preBashHandler (src/hooks_bash.ts) denies `find | xargs grep -l` with no index or config behind it, so a call that ran the hook prints a deny and one that was never run prints `{}`; the Claude Code shape is tests/helpers/hook_server_sandbox.ts bashDenyPayload, the Gemini and Qwen shape is tests/hooks_cli.test.ts (tool_name run_shell_command), and Copilot CLI's is tests/hook_server.shim.test.ts (toolName bash, toolArgs).
const FIND_XARGS = 'find . -name "*.ts" | xargs grep -l TokenGoat'
const claudeShape = (session: string, _cwd: string): string => JSON.stringify({ tool_name: 'Bash', tool_input: { command: FIND_XARGS }, session_id: session })
const geminiShape = (session: string, _cwd: string): string => JSON.stringify({ tool_name: 'run_shell_command', tool_input: { command: FIND_XARGS }, session_id: session })
const copilotShape = (session: string, cwd: string): string => JSON.stringify({ sessionId: session, workingDirectory: cwd, toolName: 'bash', toolArgs: { command: FIND_XARGS } })

interface Host {
  name: string
  flags: string[]
  payload: (session: string, cwd: string) => string
  /** Whether the local run of this shape prints a deny. Copilot CLI names its event `preToolUse` on the wire (its shim passes that), so the internal event name used here prints the no-op `{}` for its shape: that row proves the served bytes equal the local ones, not that a deny survives. */
  denies: boolean
}

const HOSTS: Host[] = [
  { name: 'Claude Code', flags: [], payload: claudeShape, denies: true },
  { name: 'Copilot CLI', flags: ['--harness', 'copilot_cli'], payload: copilotShape, denies: false },
  { name: 'Gemini', flags: ['--harness', 'gemini'], payload: geminiShape, denies: true },
  { name: 'Qwen', flags: ['--harness', 'qwen'], payload: geminiShape, denies: true },
  { name: 'Antigravity', flags: ['--harness', 'antigravity'], payload: claudeShape, denies: false },
  { name: 'Hermes', flags: ['--harness', 'hermes'], payload: claudeShape, denies: false },
]

const EVENT = 'pre_tool_use'

/** The direct command with the payload on stdin, written in `pieces` writes with a pause between them. */
function direct(sb: Sandbox, host: Host, input: string, env: Record<string, string> = {}, pieces = 1): Promise<Run> {
  if (pieces === 1) return runNodeAsync(sb, [sb.bundle, 'hook', EVENT, ...host.flags], { input, env })
  const start = performance.now()
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [sb.bundle, 'hook', EVENT, ...host.flags], { cwd: sb.proj, env: { ...sb.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    sb.children.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr, ms: performance.now() - start }))
    child.stdin.on('error', () => undefined)
    const cut = Math.floor(input.length / 2)
    child.stdin.write(input.slice(0, cut))
    void sleep(150).then(() => child.stdin.end(input.slice(cut)))
  })
}

/** The direct command with its stdin held by the test: bytes go in with `write`, and the sender's end stays open until `end`. `env` carries the direct reader's idle window, which a row passes in rather than waiting out the five seconds a real hook gives a silent sender. */
function directHeld(sb: Sandbox, host: Host, env: Record<string, string>): { run: Promise<Run>; write: (text: string) => void; end: () => void } {
  const start = performance.now()
  const child = spawn(process.execPath, [sb.bundle, 'hook', EVENT, ...host.flags], { cwd: sb.proj, env: { ...sb.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  sb.children.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
  child.stdin.on('error', () => undefined)
  const run = new Promise<Run>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr, ms: performance.now() - start }))
  })
  return { run, write: (text) => void child.stdin.write(text), end: () => child.stdin.end() }
}

/** What the same call prints with the server switched off, the answer every path must reproduce. It runs under another session id than the call it is compared with: a second refusal of one call in one session prints a shorter repeat text, so one session id would make the two differ. */
function coldRun(sb: Sandbox, host: Host, session: string): Run {
  return cold(sb, ['hook', EVENT, ...host.flags], { input: host.payload(`${session}-cold`, sb.proj) })
}

/** A server on slot 0 that takes the hello, proves the key, takes the request and drops the connection without answering, or with `replyBody` answers it with that body. */
async function startDyingServer(sb: Sandbox, replyBody?: string): Promise<{ requests: () => number }> {
  const key = crypto.randomBytes(32)
  fs.mkdirSync(sb.dataDir, { recursive: true })
  fs.writeFileSync(serverKeyPath(sb.dataDir), key, { mode: 0o600 })
  let requests = 0
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined)
    let nc = ''
    let ns = ''
    readFrames(
      socket,
      (msg) => {
        if (msg['t'] === 'hello') {
          nc = String(msg['nc'])
          ns = crypto.randomBytes(16).toString('hex')
          writeFrame(socket, { t: 'challenge', v: PROTOCOL_VERSION, ns, mac: mac(key, 'S', nc, ns) })
        } else if (msg['t'] === 'req') {
          requests++
          if (replyBody === undefined) socket.destroy()
          else writeFrame(socket, { t: 'res', mac: mac(key, 'R', nc, ns, replyBody), body: replyBody })
        }
      },
      () => socket.destroy(),
    )
  })
  const endpoint = distEndpoint(sb, 0)
  if (process.platform !== 'win32') fs.rmSync(endpoint, { force: true })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, resolve)
  })
  // Run before the sandbox's blocking status and stop calls, which would wait on this in-process server while this process cannot answer; with the key file gone they find no server to ask.
  sb.releases.push(() => {
    server.close()
    fs.rmSync(serverKeyPath(sb.dataDir), { force: true })
  })
  return { requests: () => requests }
}

describe.each(HOSTS)('token-goat hook called directly by $name', (host) => {
  it('is answered by the running server with the bytes a local run prints', async () => {
    const sb = sandbox()
    const expected = coldRun(sb, host, 'direct-cold')
    if (host.denies) expect(expected.stdout).toContain('xargs grep -l')
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const run = await direct(sb, host, host.payload('direct-cold', sb.proj))
    expectSameRun(run, expected)
    await expectServedTotal(sb, 1)
  })

  it('is answered by the running server when its payload arrives in two pieces', async () => {
    const sb = sandbox()
    const expected = coldRun(sb, host, 'direct-pieces')
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const run = await direct(sb, host, host.payload('direct-pieces', sb.proj), {}, 2)
    expectSameRun(run, expected)
    await expectServedTotal(sb, 1)
  })

  // The next three rows run for the Claude Code and Copilot CLI payload shapes only; the shape plays no part in the reading they cover, and a held stdin costs a child its idle window.
  const shapeRows = it.runIf(HOSTS.indexOf(host) < 2)

  // HAND-DERIVED: a sender that keeps its end open is how a host that holds its pipe, or a starved process that has not yet seen the pipe's end, looks to the reader; the expected bytes are the local run of the same payload with the server switched off.
  shapeRows('exits by itself after answering a whole payload whose sender keeps its end open', async () => {
    const sb = sandbox()
    const expected = coldRun(sb, host, 'direct-open')
    const held = directHeld(sb, host, { TG_DIRECT_STDIN_IDLE_MS: '200' })
    try {
      held.write(host.payload('direct-open', sb.proj))
      // Resolves on the child's own exit event, with the sender's end still open.
      expectSameRun(await held.run, expected)
    } finally {
      held.end()
    }
  })

  shapeRows('hands the local hook the whole payload when the first half was read before the hand-over', async () => {
    const sb = sandbox()
    const expected = coldRun(sb, host, 'direct-half')
    if (host.denies) expect(expected.stdout).toContain('xargs grep -l')
    // A one-millisecond idle window makes the direct reader give up between the two pieces that `direct` writes; the answer must be the local hook's own either way.
    const run = await direct(sb, host, host.payload('direct-half', sb.proj), { TG_DIRECT_STDIN_IDLE_MS: '1' }, 2)
    expectSameRun(run, expected)
  })

  // HAND-DERIVED: a reply body of the JSON `null` parses in hook_client.ts, and runDirectHook then reads `.ok` of it, which throws after stdin was read to its end.
  shapeRows('runs the hook locally on the whole payload when the answer throws after stdin was read', async () => {
    const sb = sandbox()
    const expected = coldRun(sb, host, 'direct-throw')
    if (host.denies) expect(expected.stdout).toContain('xargs grep -l')
    const odd = await startDyingServer(sb, 'null')
    const run = await direct(sb, host, host.payload('direct-throw', sb.proj))
    expect(odd.requests()).toBe(1)
    expectSameRun(run, expected)
  })

  it('answers locally and starts no server when none runs', async () => {
    const sb = sandbox()
    const expected = coldRun(sb, host, 'direct-none')
    const run = await direct(sb, host, host.payload('direct-none', sb.proj))
    expectSameRun(run, expected)
    expect(statuses(sb)).toEqual([])
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(false)
  })

  it('prints the host no-op, not a second local run, when the server drops the request without answering', async () => {
    const sb = sandbox()
    const dying = await startDyingServer(sb)
    const run = await direct(sb, host, host.payload('direct-dies', sb.proj))
    expect(dying.requests()).toBe(1)
    expect({ status: run.status, stdout: run.stdout }).toEqual({ status: 0, stdout: '{}' })
  })

  it('runs the hook locally, and never on the server, when its payload does not parse', async () => {
    const sb = sandbox()
    const garbage = '{"tool_name": "Bash", "tool_input": '
    const expected = cold(sb, ['hook', EVENT, ...host.flags], { input: garbage })
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const run = await direct(sb, host, garbage)
    expectSameRun(run, expected)
    expect(statuses(sb).reduce((n, s) => n + s.served, 0)).toBe(0)
  })

  it('answers locally when the server runs another build', async () => {
    const { sb, copy } = sandboxOnDistCopy()
    const expected = coldRun(sb, host, 'direct-other')
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    fs.appendFileSync(path.join(copy, 'token-goat-hook-client.mjs'), '\n// replaced by a newer build\n')
    const run = await direct(sb, host, host.payload('direct-other', sb.proj))
    expectSameRun(run, expected)
    expect(statuses(sb)).toEqual([])
  })
})

describe('token-goat hook called directly with the server switched off', () => {
  it('does not ask a running server', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const host = HOSTS[0] as Host
    const run = await direct(sb, host, host.payload('direct-off', sb.proj), { TOKEN_GOAT_HOOK_SERVER: '0' })
    expect(run.stdout).toContain('xargs grep -l')
    expect(statuses(sb).reduce((n, s) => n + s.served, 0)).toBe(0)
  })
})
