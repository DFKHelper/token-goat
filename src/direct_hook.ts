/** A direct `token-goat hook <event> [--harness <name>]` call answered by a running hook server, as the shims do. Loaded by main.ts only for such a call, so every other command starts without it. */

import { PassThrough } from 'node:stream'

import { KNOWN_HARNESS_NAMES } from './bridges/registry.js'
import { ENV_KEYS } from './constants.js'
import { callServer } from './hook_client.js'
import { envSnapshot } from './hook_ipc.js'
import { armHookWatchdog, writeHookStdout } from './hook_watchdog.js'
import { HOOK_EVENTS } from './types.js'

/** The idle window of the read below, as in stdin_json.ts's DEFAULT_STDIN_TIMEOUT_MS; before the first byte it is four times as wide, as there. */
const STDIN_IDLE_MS = 5000

/** The most bytes read, as in stdin_json.ts's MAX_STDIN_BYTES. */
const STDIN_MAX_BYTES = 64 * 1024 * 1024

/** All of stdin, or what arrived before it went idle, failed or passed the byte cap. Not stdin_json.ts's readStdinJson: that module shares a chunk with others the hook set needs, and reaching it from here would split the chunk and grow the set. */
function readAllStdin(): Promise<{ bytes: Buffer; complete: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (complete: boolean): void => {
      clearTimeout(timer)
      process.stdin.off('data', onData)
      process.stdin.off('end', onEnd)
      process.stdin.off('error', onFail)
      resolve({ bytes: Buffer.concat(chunks), complete })
    }
    const arm = (ms: number): void => {
      clearTimeout(timer)
      timer = setTimeout(() => finish(false), ms)
    }
    const onData = (chunk: Buffer): void => {
      total += chunk.length
      chunks.push(chunk)
      if (total > STDIN_MAX_BYTES) finish(false)
      else arm(STDIN_IDLE_MS)
    }
    const onEnd = (): void => finish(true)
    const onFail = (): void => finish(false)
    arm(STDIN_IDLE_MS * 4)
    process.stdin.on('data', onData)
    process.stdin.on('end', onEnd)
    process.stdin.on('error', onFail)
  })
}

/** Whether `text` is JSON. */
function parses(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Stand a stream holding `bytes` in for the stdin that was already read, so the local hook reads the same payload. */
function replayStdin(bytes: Buffer): void {
  const replay = new PassThrough()
  replay.end(bytes)
  Object.defineProperty(process, 'stdin', { value: replay, configurable: true })
}

/** Ask a running server to run `call`; never starts one. Returns `true` once the answer is written, `false` to run the hook locally. Stdin is read only for a call this will answer or run itself, and on `false` the bytes it read are replayed on stdin, so a payload that does not parse, or that did not arrive whole, reaches the local hook as it would have without this. A server that took the request and lost it answers `{}`, and the hook is not run a second time. */
export async function runDirectHook(call: { event: string; harness?: string }): Promise<boolean> {
  try {
    if (!(HOOK_EVENTS as readonly string[]).includes(call.event)) return false
    if (call.harness !== undefined) {
      if (!KNOWN_HARNESS_NAMES.has(call.harness)) return false
      process.env[ENV_KEYS.HARNESS_OVERRIDE] = call.harness
    }
    armHookWatchdog(call.harness === undefined ? {} : { harness: call.harness })
    const { bytes, complete } = await readAllStdin()
    const text = bytes.toString('utf8').trim()
    if (!complete || !parses(text)) {
      replayStdin(bytes)
      return false
    }
    const request = { kind: 'hook' as const, event: call.event, input: text, elapsedMs: performance.now(), env: envSnapshot(), cwd: process.cwd() }
    const reply = await callServer(request, { elapsedClock: () => performance.now(), autostart: false })
    if (reply === undefined) {
      replayStdin(bytes)
      return false
    }
    writeHookStdout(reply === 'lost' || !reply.ok || !('stdout' in reply) ? '{}' : reply.stdout)
    return true
  } catch {
    return false
  }
}
