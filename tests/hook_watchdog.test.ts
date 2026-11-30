/** The hook watchdog (src/hook_watchdog.ts) ends a hook stalled inside one synchronous call, answering the pass-through `{}` once. Each case spawns the built bundle's `hook` command with a preload that injects the stall, and waits on the child's exit event; nothing asserts elapsed time. A stall that was never reached would make a case vacuous, so each asserts the preload logged the stall's start and never its end (the process was ended inside it). Provenance: the preload's held-stall patterns (an `Atomics.wait` inside a patched `fs.readFileSync`/`openSync` under the data dir, and inside a `DatabaseSync` constructor for a `.db` under it) are CAPTURE: they are the shapes of the probe C:/tgwt/sm_out/rec1_t0/runner/fault.mjs (cases a and b) that reproduced the hang on the built bundle before the watchdog; TOKEN_GOAT_HOOK_DEADLINE_AT is FORMAT-DERIVED from src/read_deny.ts::hookDeadlineAt. The payload is HAND-DERIVED from the Read pre_tool_use shape tests/hook_path_waits_bounded.test.ts sends. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { armHookWatchdog, currentHookWatchdog, NATIVE_FALLBACK_ENV, resetHookWatchdog, watchdogDelayMs, writeHookStdout } from '../src/hook_watchdog.js'
import { SHIM_WATCHDOG_PARK_MS } from '../src/bridges/shim_common.js'
import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { CODEX_HOOK_SCRIPT } from '../src/bridges/codex.js'
import { GROK_HOOK_SCRIPT } from '../src/bridges/grok.js'
import { KIMI_HOOK_SCRIPT } from '../src/bridges/kimi.js'
import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { BUNDLE } from './helpers/bundle.js'

// Plain JavaScript, written to a file the child preloads. TG_FAULT: fs | db | late-write | count-workers.
const PRELOAD_SOURCE = [
  "import fs from 'node:fs'",
  "import path from 'node:path'",
  "import { createRequire, syncBuiltinESMExports } from 'node:module'",
  "import workerThreads from 'node:worker_threads'",
  'const require = createRequire(import.meta.url)',
  'const fault = process.env.TG_FAULT',
  'const roots = String(process.env.TG_ROOTS).split(path.delimiter).map((p) => path.resolve(p).toLowerCase())',
  'const log = (line) => fs.appendFileSync(process.env.TG_EVENTS, line + String.fromCharCode(10))',
  "if (process.env.TG_SLOW_START_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.TG_SLOW_START_MS))",
  'const gate = new Int32Array(new SharedArrayBuffer(4))',
  'const done = new Int32Array(new SharedArrayBuffer(4))',
  '// The watchdog worker is held until the hook reaches the point under test, then runs its deadline 1 ms later and signals `done` when it has decided; a slow start only shifts everything. The 30 s wait is a backstop for a watchdog that never decides.',
  'const stall = () => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); Atomics.wait(done, 0, 0, 30000) }',
  "if (fault !== 'count-workers') {",
  '  const Orig = workerThreads.Worker',
  '  const prelude = [',
  "    \"const __wd = require('node:worker_threads').workerData\",",
  "    'const __gate = new Int32Array(__wd.gate)',",
  "    'const __done = new Int32Array(__wd.done)',",
  "    'const __setTimeout = setTimeout',",
  "    'globalThis.setTimeout = (f) => { Atomics.wait(__gate, 0, 0); return __setTimeout(f, 1) }',",
  "    'const __exit = process.exit',",
  "    'process.exit = (c) => { Atomics.store(__done, 0, 1); Atomics.notify(__done, 0); __exit.call(process, c) }',",
  "  ].join(String.fromCharCode(10))",
  '  workerThreads.Worker = class Gated extends Orig {',
  '    constructor(src, opts) { super(prelude + String.fromCharCode(10) + src, { ...opts, workerData: { ...opts.workerData, gate: gate.buffer, done: done.buffer } }) }',
  '  }',
  '  syncBuiltinESMExports()',
  '}',
  'const under = (p) => { try { const r = path.resolve(String(p)).toLowerCase(); return roots.some((x) => r.startsWith(x + path.sep)) } catch { return false } }',
  "if (fault === 'fs') {",
  "  let held = false",
  "  for (const name of ['readFileSync', 'openSync']) {",
  '    const orig = fs[name]',
  '    fs[name] = function stalled(p, ...rest) {',
  '      if (!held && under(p)) { held = true; log("delay-begin " + name + " " + String(p) + " " + new Error().stack.split(String.fromCharCode(10)).slice(2, 7).join(" | ")); stall(); log("delay-end " + name) }',
  '      return orig.call(this, p, ...rest)',
  '    }',
  '  }',
  '  syncBuiltinESMExports()',
  '}',
  "if (fault === 'db') {",
  "  const sqlite = require('node:sqlite')",
  '  const Orig = sqlite.DatabaseSync',
  '  class Blocking extends Orig {',
  "    constructor(file, ...rest) {",
  "      if (typeof file === 'string' && file.toLowerCase().endsWith('.db') && under(file)) { log('delay-begin db'); stall(); log('delay-end db') }",
  '      super(file, ...rest)',
  '    }',
  '  }',
  '  sqlite.DatabaseSync = Blocking',
  '  syncBuiltinESMExports()',
  '}',
  "if (fault === 'late-write' || fault === 'failopen-late') {",
  '  const orig = process.stdout.write.bind(process.stdout)',
  '  process.stdout.write = (chunk, ...rest) => {',
  "    const own = fault === 'late-write' ? '{\"own\":1}' : chunk",
  "    const cb = typeof rest[0] === 'function' ? rest[0] : undefined",
  "    const r = cb ? orig(own) : orig(own, ...rest)",
  "    log(cb ? 'answer-written with-callback' : 'answer-written'); stall(); log('delay-end write')",
  '    if (cb) cb()',
  '    return r',
  '  }',
  '}',
  "if (fault === 'failopen-late') setTimeout(() => { log('injected'); throw new Error('injected before any answer') }, 0)",
  "if (fault === 'count-workers') {",
  '  const Orig = workerThreads.Worker',
  '  workerThreads.Worker = class Counted extends Orig { constructor(...args) { log("worker-new"); super(...args) } }',
  '  syncBuiltinESMExports()',
  '}',
].join('\n')

let root: string
let tgHome: string
let dataBase: string
let repo: string
let preloadUrl: string
let events: string
const children: ChildProcess[] = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-watchdog-'))
  tgHome = path.join(root, 'tg')
  dataBase = path.join(root, 'data')
  repo = path.join(root, 'repo')
  for (const d of [tgHome, dataBase, repo]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{\n  "compilerOptions": { "strict": true }\n}\n')
  const preload = path.join(root, 'preload.mjs')
  fs.writeFileSync(preload, PRELOAD_SOURCE)
  preloadUrl = pathToFileURL(preload).href
  events = path.join(root, 'events.log')
  fs.writeFileSync(events, '')
})

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // a Windows handle still held by the just-ended child; the OS temp cleaner takes it
  }
})

interface HookRun { stdout: string; status: number | null; signal: NodeJS.Signals | null; log: string }

/** Runs the built hook once under `fault` and resolves on its exit event. TOKEN_GOAT_HOOK_DEADLINE_AT is set far out so the watchdog arms: the preload's gated worker (every fault but count-workers) ignores it and fires when the hook reaches the point under test, and the count-workers rows must never reach it however slow the start. */
function runHook(fault: string, extraEnv: NodeJS.ProcessEnv = {}, deadlineInMs = 600_000): Promise<HookRun> {
  const payload = { session_id: 'watchdog-case', tool_name: 'Read', tool_input: { file_path: path.join(repo, 'tsconfig.json') }, cwd: repo }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TOKEN_GOAT_HOME: tgHome,
    LOCALAPPDATA: dataBase,
    XDG_DATA_HOME: dataBase,
    TOKEN_GOAT_NO_WORKER_SPAWN: '1',
    TOKEN_GOAT_HOOK_DEADLINE_AT: String(Date.now() + deadlineInMs),
    TG_FAULT: fault,
    TG_ROOTS: [tgHome, dataBase].join(path.delimiter),
    TG_EVENTS: events,
    ...extraEnv,
  }
  delete env[NATIVE_FALLBACK_ENV]
  if (extraEnv[NATIVE_FALLBACK_ENV] !== undefined) env[NATIVE_FALLBACK_ENV] = extraEnv[NATIVE_FALLBACK_ENV]
  const child = spawn(process.execPath, ['--import', preloadUrl, BUNDLE, 'hook', 'pre_tool_use'], { cwd: repo, env, stdio: ['pipe', 'pipe', 'ignore'] })
  children.push(child)
  let stdout = ''
  child.stdout!.on('data', (d: Buffer) => { stdout += d.toString() })
  child.stdin!.on('error', () => {})
  child.stdin!.end(JSON.stringify(payload))
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (status, signal) => resolve({ stdout, status, signal, log: fs.readFileSync(events, 'utf8') }))
  })
}

describe('a hook stalled inside one synchronous call is ended at its deadline with `{}`', () => {
  it('ends a blocking sync fs call under the data dir', async () => {
    const run = await runHook('fs')
    expect(run.log, 'the stall was reached').toContain('delay-begin')
    expect(run.log, 'the process was ended inside the stall').not.toContain('delay-end')
    expect(run.stdout).toBe('{}')
    expect(run.status === 0 && run.signal === null, 'a stalled hook ends abnormally: exit 1 or a signal').toBe(false)
  })

  // Source: src/hook_watchdog.ts WATCHDOG_SOURCE writes `'{}'` with fs.writeSync(1) before `process.kill(process.pid, 'SIGKILL')`; the POSIX harness sees a signal death, not exit 1 (the file header says so).
  it.skipIf(process.platform === 'win32')('on POSIX the watchdog writes its `{}` line to stdout, then the stalled process dies by SIGKILL', async () => {
    const run = await runHook('fs')
    expect(run.log, 'the stall was reached').toContain('delay-begin')
    expect(run.stdout, 'the watchdog wrote its answer line before it killed the process').toBe('{}')
    expect(run.signal, 'the process was ended by the watchdog\'s SIGKILL, not a clean exit').toBe('SIGKILL')
    expect(run.status, 'no exit status: a signal ended it').toBeNull()
  })

  // On Windows the watchdog's SIGKILL is TerminateProcess, which the harness sees as exit status 1 with no signal (the file header says so).
  it.skipIf(process.platform !== 'win32')('on Windows the watchdog writes its `{}` line, then the stalled process exits with status 1', async () => {
    const run = await runHook('fs')
    expect(run.log, 'the stall was reached').toContain('delay-begin')
    expect(run.stdout, 'the watchdog wrote its answer line before it ended the process').toBe('{}')
    expect(run.status, 'the watchdog self-kill on Windows exits with status 1').toBe(1)
    expect(run.signal, 'no signal name on Windows').toBeNull()
  })

  it('ends a blocking DatabaseSync call', async () => {
    const run = await runHook('db')
    expect(run.log, 'the stall was reached').toContain('delay-begin db')
    expect(run.log).not.toContain('delay-end')
    expect(run.stdout).toBe('{}')
  })

  it('stays silent and kills nothing when the hook had already claimed its own answer', async () => {
    // The preload swaps the hook's answer for `{"own":1}` and holds the process past the deadline, so a `{}` from the watchdog would show.
    const run = await runHook('late-write')
    expect(run.log, 'the hook wrote its answer, then held past the deadline').toContain('answer-written')
    expect(run.log, 'the hold ran to its end: nothing ended the process inside it').toContain('delay-end write')
    expect(run.stdout, 'the hook\'s own answer alone').toBe('{"own":1}')
    expect(run.status === 0 && run.signal === null, 'a lost flag ends only the worker, never the process').toBe(true)
  })

  it('stays silent when the fail-open path wrote its `{}` and the deadline passed before the exit', async () => {
    const run = await runHook('failopen-late')
    expect(run.log, 'an error escaped before any answer').toContain('injected')
    expect(run.log, 'the fail-open handler wrote, with its exit callback').toContain('answer-written with-callback')
    expect(run.stdout, 'one `{}`, not the watchdog\'s after it').toBe('{}')
    expect(run.log, 'the hold ran to its end').toContain('delay-end write')
    expect(run.status === 0 && run.signal === null).toBe(true)
  })
})

describe('arming is the process entry\'s call, never the library\'s', () => {
  it('run([\'hook\', ...]) called in-process, as a test, a batch server or a hook server does, creates no watchdog worker', async () => {
    // An armed watchdog in a long-lived process would SIGKILL it at the deadline whenever the hook path ended without an answer write (`--help` prints help and writes none).
    const { run } = await import('../src/cli.js')
    resetHookWatchdog()
    try {
      await run(['node', 'token-goat', 'hook', '--help'])
      expect(currentHookWatchdog(), 'no worker was started for a library call').toBeUndefined()
    } finally {
      currentHookWatchdog()?.disarm()
      resetHookWatchdog()
      process.exitCode = undefined
    }
  })

  it('run([\'hook\', ...]) with the entry\'s option arms it once', async () => {
    const { run } = await import('../src/cli.js')
    resetHookWatchdog()
    const prior = process.env[NATIVE_FALLBACK_ENV]
    delete process.env[NATIVE_FALLBACK_ENV]
    try {
      await run(['node', 'token-goat', 'hook', '--help'], { armHookWatchdog: true })
      expect(currentHookWatchdog(), 'the bin entry\'s call armed it').toBeDefined()
    } finally {
      currentHookWatchdog()?.disarm()
      resetHookWatchdog()
      if (prior !== undefined) process.env[NATIVE_FALLBACK_ENV] = prior
      process.exitCode = undefined
    }
  })
})

describe('a shim script is a hook process and arms the hook library around relayInProcess only', () => {
  // HAND-DERIVED: the fake hook library stands in for dist/token-goat-hook.mjs and logs the order of the shim's calls into it.
  type FakeLib = 'claims' | 'loses-every-race' | 'takes-flag-and-dies' | 'import-waits-for-the-answer'
  // 'claims': the claim is granted. 'loses-every-race': the worker wins the flag, so a claim is refused, and a disarm (terminate() is asynchronous) leaves it free to win too; it writes its `{}` and kills the process 150 ms later, as the real worker does. 'import-waits-for-the-answer': the library's import resolves only once the shim has written, i.e. after the shim's own timer abandoned the call.
  const shimOrder = (script: string, eventName: string, lib: FakeLib = 'claims'): { calls: string[]; stdout: string; status: number | null } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shim-watchdog-'))
    try {
      const log = path.join(dir, 'calls.log')
      const note = (word: string): string => `fs.appendFileSync(${JSON.stringify(log)}, '${word}\\n')`
      const fire = `let owned = false; const fire = () => { if (owned) return; owned = true; fs.writeSync(1, '{}'); setTimeout(() => process.kill(process.pid, 'SIGKILL'), 150) }`
      // 'takes-flag-and-dies': the worker took the flag, then died before its write and kill; nothing ever answers.
      const dog = lib === 'loses-every-race'
        ? `{ claimAnswer: () => { ${note('claim')}; fire(); return false }, disarm: () => { ${note('disarm')}; fire() } }`
        : lib === 'takes-flag-and-dies'
        ? `{ claimAnswer: () => { ${note('claim')}; return false }, disarm: () => { ${note('disarm')} } }`
        :`{ claimAnswer: () => { ${note('claim')}; return true }, disarm: () => { ${note('disarm')} } }`
      fs.writeFileSync(path.join(dir, 'token-goat-hook.mjs'), [
        `import * as fs from 'node:fs'`,
        fire,
        lib === 'import-waits-for-the-answer'
          ? `await new Promise((resolve) => { const orig = process.stdout.write.bind(process.stdout); process.stdout.write = (...a) => { const r = orig(...a); resolve(); return r } })`
          : '',
        `export const armHookWatchdog = () => { ${note('arm')}; return ${dog} }`,
        `export const relayInProcess = async () => { ${note('relay')}; return '{"fake":1}' }`,
      ].join('\n'))
      const entry = path.join(dir, 'entry.js')
      fs.writeFileSync(entry, `process.stdin.on('end', () => process.stdout.write('{"spawned":1}')); process.stdin.resume()\n`)
      const shim = path.join(dir, 'shim.cjs')
      const budgeted = lib === 'import-waits-for-the-answer' ? script.replace(/const SHIM_FALLBACK_TIMEOUT_MS = [0-9]+/, 'const SHIM_FALLBACK_TIMEOUT_MS = 300') : script
      if (lib === 'import-waits-for-the-answer') expect(budgeted, 'the shim budget was shortened').not.toBe(script)
      fs.writeFileSync(shim, budgeted)
      const res = spawnSync(process.execPath, [shim, eventName, entry], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, toolName: 'bash', toolArgs: { command: 'ls' }, session_id: 'wd-shim-test' }), encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
      return { calls, stdout: res.stdout ?? '', status: res.status }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // Claude Code, Codex, Grok and Kimi each embed the one SHIM_TRY_IN_PROCESS text (claudecode.ts:38, codex.ts:56, grok.ts:34, kimi.ts:54); Copilot embeds SHIM_WATCHDOG beside its own tryInProcess (copilot_cli.ts:294). Every row runs all five.
  const shims = [['Claude Code', CLAUDECODE_HOOK_SCRIPT, 'pre_tool_use'], ['Codex', CODEX_HOOK_SCRIPT, 'pre_tool_use'], ['Grok', GROK_HOOK_SCRIPT, 'pre_tool_use'], ['Kimi', KIMI_HOOK_SCRIPT, 'pre_tool_use'], ['Copilot CLI', COPILOT_CLI_HOOK_SCRIPT, 'preToolUse']] as const

  it.each(shims)('the %s shim arms, relays, then claims the answer and disarms before writing it', (_name, script, eventName) => {
    const run = shimOrder(script, eventName)
    expect(run.calls, 'arm before relay, claim then disarm after').toEqual(['arm', 'relay', 'claim', 'disarm'])
  })

  it.each(shims)('the %s shim writes nothing when the watchdog won the flag, so stdout is exactly one JSON value', (_name, script, eventName) => {
    const run = shimOrder(script, eventName, 'loses-every-race')
    expect(() => JSON.parse(run.stdout), `stdout is exactly one JSON value, saw ${JSON.stringify(run.stdout)}`).not.toThrow()
    expect(run.stdout, 'the watchdog\'s answer stands').toBe('{}')
  })

  it.each(shims)('the %s shim ends itself with exit 0 and no output when the worker took the flag and never answered', (_name, script, eventName) => {
    const run = shimOrder(script, eventName, 'takes-flag-and-dies')
    // A status of null is spawnSync's own 15 s kill: the shim parked forever.
    expect(run.status, 'the shim ended itself within its bound').toBe(0)
    expect(run.stdout, 'nothing written: the worker may already have written its own answer').toBe('')
  })

  it.each(shims)('the %s shim does not arm once its own timer abandoned the call during the hook library import', (_name, script, eventName) => {
    const run = shimOrder(script, eventName, 'import-waits-for-the-answer')
    expect(run.calls, 'neither armed nor relayed after the abandon point').toEqual([])
  })
})

describe('a refused claim never leaves the process alive past the bound', () => {
  it('writeHookStdout ends the process with exit 0 once the park bound passes after a refused claim', () => {
    resetHookWatchdog()
    const prior = process.env[NATIVE_FALLBACK_ENV]
    delete process.env[NATIVE_FALLBACK_ENV]
    vi.useFakeTimers()
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as typeof process.exit)
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write)
    try {
      const dog = armHookWatchdog({ harness: 'claudecode' })
      expect(dog, 'armed').toBeDefined()
      // The worker won the flag: a refused claim, and the flag reads FIRED.
      vi.spyOn(dog!, 'claimAnswer').mockReturnValue(false)
      if ('watchdogWon' in dog!) vi.spyOn(dog, 'watchdogWon').mockReturnValue(true)
      expect(writeHookStdout('late')).toBe(false)
      expect(exit, 'not before the bound').not.toHaveBeenCalled()
      vi.advanceTimersByTime(SHIM_WATCHDOG_PARK_MS)
      expect(exit, 'ended itself at the bound').toHaveBeenCalledExactlyOnceWith(0)
      expect(spy, 'wrote nothing').not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      exit.mockRestore()
      spy.mockRestore()
      currentHookWatchdog()?.disarm()
      resetHookWatchdog()
      if (prior !== undefined) process.env[NATIVE_FALLBACK_ENV] = prior
    }
  })
})

describe('a second answer from this process schedules no exit', () => {
  it('a second writeHookStdout after a successful first one writes nothing and never ends the process', () => {
    resetHookWatchdog()
    const prior = process.env[NATIVE_FALLBACK_ENV]
    delete process.env[NATIVE_FALLBACK_ENV]
    vi.useFakeTimers()
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as typeof process.exit)
    const writes: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((text: string) => { writes.push(String(text)); return true }) as typeof process.stdout.write)
    try {
      expect(armHookWatchdog({ harness: 'claudecode' }), 'armed').toBeDefined()
      expect(writeHookStdout('first')).toBe(true)
      expect(writeHookStdout('second')).toBe(false)
      vi.advanceTimersByTime(SHIM_WATCHDOG_PARK_MS * 2)
      expect(exit, 'a slow first flush is never cut off by a refused second answer').not.toHaveBeenCalled()
      expect(writes).toEqual(['first'])
    } finally {
      vi.useRealTimers()
      exit.mockRestore()
      spy.mockRestore()
      currentHookWatchdog()?.disarm()
      resetHookWatchdog()
      if (prior !== undefined) process.env[NATIVE_FALLBACK_ENV] = prior
    }
  })
})

describe('one answer per process', () => {
  it('a second claim, and a second writeHookStdout, are refused after the first answer', () => {
    resetHookWatchdog()
    const prior = process.env[NATIVE_FALLBACK_ENV]
    delete process.env[NATIVE_FALLBACK_ENV]
    const writes: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((text: string) => { writes.push(String(text)); return true }) as typeof process.stdout.write)
    try {
      const dog = armHookWatchdog({ harness: 'claudecode' })
      expect(dog, 'armed').toBeDefined()
      expect(writeHookStdout('first')).toBe(true)
      expect(dog!.claimAnswer(), 'the answer was already claimed').toBe(false)
      expect(writeHookStdout('second')).toBe(false)
      expect(writes).toEqual(['first'])
    } finally {
      spy.mockRestore()
      currentHookWatchdog()?.disarm()
      resetHookWatchdog()
      if (prior !== undefined) process.env[NATIVE_FALLBACK_ENV] = prior
    }
  })
})

describe('arming', () => {
  it('a fast hook answers once with its own output and exits 0, with the watchdog armed', async () => {
    const run = await runHook('count-workers')
    expect(run.log).toContain('worker-new')
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout)).toBeTypeOf('object')
  })

  it('does not start the watchdog under the native client\'s fallback', async () => {
    const run = await runHook('count-workers', { [NATIVE_FALLBACK_ENV]: 'timeout' })
    expect(run.log).not.toContain('worker-new')
    expect(run.status).toBe(0)
  })

  it('computes no delay under the native fallback and arms nothing', () => {
    // HAND-DERIVED: any value of the variable means the native client supervises this process.
    expect(watchdogDelayMs({ [NATIVE_FALLBACK_ENV]: 'timeout' }, 1_000)).toBeUndefined()
    resetHookWatchdog()
    expect(armHookWatchdog({ env: { [NATIVE_FALLBACK_ENV]: 'timeout' } })).toBeUndefined()
    resetHookWatchdog()
  })

  it('fires just under the shim deadline, never at or past it, and at once for a deadline already gone', () => {
    // HAND-DERIVED from the margin constants.
    expect(watchdogDelayMs({ TOKEN_GOAT_HOOK_DEADLINE_AT: '10000' }, 4_000)).toBe(5_800)
    expect(watchdogDelayMs({ TOKEN_GOAT_HOOK_DEADLINE_AT: '10000' }, 20_000)).toBe(1)
  })

  it('caps by harness when the shim gave no deadline, grok under claude code', () => {
    // HAND-DERIVED from SHIM_FALLBACK_TIMEOUT_MS (grok 3 s, claude code 20 s), a 1 s margin (a third of the cap at most) and 100 ms of uptime.
    expect(watchdogDelayMs({ TOKEN_GOAT_HARNESS_OVERRIDE: 'grok' }, 0, 100)).toBe(1_900)
    expect(watchdogDelayMs({}, 0, 100)).toBe(18_900)
    expect(watchdogDelayMs({ TOKEN_GOAT_HARNESS_OVERRIDE: 'not-a-harness' }, 0, 100)).toBe(18_900)
    // antigravity: the 30 s its installer writes into the host's hook config (antigravity_install.ts); qwen and vscode record none, so they stay on the fallback.
    expect(watchdogDelayMs({ TOKEN_GOAT_HARNESS_OVERRIDE: 'antigravity' }, 0, 100)).toBe(28_900)
    expect(watchdogDelayMs({ TOKEN_GOAT_HARNESS_OVERRIDE: 'qwen' }, 0, 100)).toBe(18_900)
    expect(watchdogDelayMs({ TOKEN_GOAT_HARNESS_OVERRIDE: 'vscode' }, 0, 100)).toBe(18_900)
  })
})
