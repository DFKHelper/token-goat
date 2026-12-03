// Provenance: HAND-DERIVED from src/hook_watchdog.ts; "{}" FORMAT-DERIVED from its header comment.
import { type ChildProcess, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { NATIVE_FALLBACK_ENV } from '../src/hook_watchdog.js'
import { ROOT } from './helpers/bundle.js'

// Child driver (HAND-DERIVED): stall mode blocks a sync wait; death mode injects a watchdog worker exit.
const DRIVER = [
  "import fs from 'node:fs'",
  "import { syncBuiltinESMExports } from 'node:module'",
  "import workerThreads from 'node:worker_threads'",
  'const log = (line) => fs.appendFileSync(process.env.TG_EVENTS, line + String.fromCharCode(10))',
  // Import before patching Worker: tsx's esbuild transform starts a Worker from the same binding.
  'const hook = await import(process.env.TG_SRC)',
  "if (process.env.TG_MODE === 'death') {",
  '  const Orig = workerThreads.Worker',
  '  workerThreads.Worker = class InjectedDeath extends Orig {',
  '    constructor(src, opts) {',
  '      super("process.exit(0)" + String.fromCharCode(10) + src, opts)',
  '      globalThis.workerExited = new Promise((resolve) => this.once("exit", resolve))',
  '    }',
  '  }',
  '  syncBuiltinESMExports()',
  '}',
  'const armed = hook.armHookWatchdog() !== undefined',
  "log('armed ' + armed)",
  "if (process.env.TG_MODE === 'stall') {",
  "  log('stall-begin')",
  '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)',
  "  log('stall-returned')",
  "  hook.writeHookStdout('{\"own\":1}')",
  '} else {',
  '  const keepAlive = setInterval(() => {}, 2147483647)',
  '  const code = await globalThis.workerExited',
  '  clearInterval(keepAlive)',
  "  log('worker-exit ' + code)",
  "  log('alive-after-worker-exit')",
  "  hook.writeHookStdout('{\"own\":1}')",
  '}',
].join(String.fromCharCode(10))

let root: string
let events: string
let driver: string
let srcUrl: string
const children: ChildProcess[] = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-worker-death-'))
  driver = path.join(root, 'driver.mjs')
  fs.writeFileSync(driver, DRIVER)
  srcUrl = pathToFileURL(path.join(ROOT, 'src', 'hook_watchdog.ts')).href
  events = path.join(root, 'events.log')
  fs.writeFileSync(events, '')
})

afterEach(() => {
  // Kill-and-reap on every path. The driver is one process, so the child itself is the whole tree.
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // a Windows handle still held by the just-killed child; the OS temp cleaner takes it
  }
})

interface DriverRun {
  stdout: string
  status: number | null
  signal: NodeJS.Signals | null
  log: string
}

function runDriver(mode: 'stall' | 'death', deadlineMs: number): Promise<DriverRun> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TG_MODE: mode,
    TG_EVENTS: events,
    TG_SRC: srcUrl,
    TOKEN_GOAT_HOOK_DEADLINE_AT: String(Date.now() + deadlineMs),
  }
  delete env[NATIVE_FALLBACK_ENV]
  const child = spawn(process.execPath, ['--import', 'tsx', driver], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  children.push(child)
  let stdout = ''
  child.stdout!.on('data', (d: Buffer) => { stdout += d.toString() })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (status, signal) => resolve({ stdout, status, signal, log: fs.readFileSync(events, 'utf8') }))
  })
}

describe('the armed watchdog worker, healthy and under an injected death', () => {
  it('a healthy worker ends a hook stalled in a sync call at its short deadline, with `{}`', async () => {
    const run = await runDriver('stall', 2_000)
    expect(run.log, 'the watchdog armed: the positive control that the worker exists').toContain('armed true')
    expect(run.log, 'the main thread entered the sync stall').toContain('stall-begin')
    expect(run.log, 'the stall never returned: the process was ended inside it').not.toContain('stall-returned')
    expect(run.stdout, 'the watchdog wrote its `{}` before it ended the process').toBe('{}')
    expect(run.signal !== null || run.status !== 0, 'the stalled process ended abnormally: SIGKILL or exit 1').toBe(true)
  })

  // Provenance: exit code 0 FORMAT-DERIVED from Node worker_threads docs; process.exit ends only the thread.
  it('an injected worker death is observed as an exit event, and the process stays alive after it', async () => {
    const run = await runDriver('death', 2_000)
    expect(run.log, 'the watchdog armed: the worker exists before it dies').toContain('armed true')
    expect(run.log, 'the worker exit event fired with the injected code').toContain('worker-exit 0')
    expect(run.log, 'the process was still alive after the worker exit').toContain('alive-after-worker-exit')
    expect(run.stdout, 'the hook wrote its own answer, not a stall answer').toBe('{"own":1}')
    expect(run.status, 'the process exited normally').toBe(0)
  })
})
