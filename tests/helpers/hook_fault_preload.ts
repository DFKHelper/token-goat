/** Stall kinds and the preload for the hook fault matrix (tests/hook_never_hangs.test.ts). */
/** HAND-DERIVED: an external local probe (not in this repo) is the source for the stall kinds below. */
/** It found sync fs reads and DatabaseSync opens hang the hook; a bare Atomics.wait does not. */

/** Each kind blocks the main thread inside the first matching sync call under the data dir. */
export const HOOK_FAULT_KINDS = ['fs', 'db', 'wait'] as const
export type HookFaultKind = (typeof HOOK_FAULT_KINDS)[number]

/** Longest a stall holds the thread if nothing ends it; the test kills the hook long before this. */
export const HOOK_STALL_BACKSTOP_MS = 30_000

/** Loaded with `node --import`; reads TG_FAULT, TG_HOLD, TG_ROOTS, TG_EVENTS and TG_STALL_BACKSTOP_MS. */
export const HOOK_FAULT_PRELOAD_SOURCE = `
import fs from 'node:fs'
import path from 'node:path'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import workerThreads from 'node:worker_threads'
const require = createRequire(import.meta.url)
const fault = process.env.TG_FAULT
const holdTimer = process.env.TG_HOLD === '1'
const backstop = Number(process.env.TG_STALL_BACKSTOP_MS)
const roots = String(process.env.TG_ROOTS).split(path.delimiter).map((p) => path.resolve(p).toLowerCase())
const log = (line) => fs.appendFileSync(process.env.TG_EVENTS, line + String.fromCharCode(10))
const under = (p) => { try { const r = path.resolve(String(p)).toLowerCase(); return roots.some((x) => r.startsWith(x + path.sep)) } catch { return false } }
const gate = new Int32Array(new SharedArrayBuffer(4))
const done = new Int32Array(new SharedArrayBuffer(4))
let lastNow = 0
const realNow = Date.now
Date.now = () => { lastNow = realNow(); return lastNow }
const stall = (site) => {
  log('delay-begin ' + site)
  Atomics.store(gate, 0, 1)
  Atomics.notify(gate, 0)
  Atomics.wait(done, 0, 0, backstop)
  log('delay-end ' + site)
}
const prelude = [
  "const __gate = new Int32Array(require('node:worker_threads').workerData.gate)",
  "const __setTimeout = setTimeout",
  "globalThis.setTimeout = (f, d) => { Atomics.wait(__gate, 0, 0); return __setTimeout(f, d) }",
].join(String.fromCharCode(10))
// The fault's first sync call, made right after the watchdog worker starts: the stall begins at arm.
const probeAtArm = () => {
  const tgHome = String(process.env.TG_ROOTS).split(path.delimiter)[0]
  try {
    if (fault === 'fs') fs.readFileSync(path.join(tgHome, 'arm-probe'))
    else if (fault === 'db') new (require('node:sqlite').DatabaseSync)(path.join(tgHome, 'arm-probe.db'))
    else if (fault === 'wait') fs.statSync(path.join(tgHome, 'arm-probe'))
  } catch { }
}
const Orig = workerThreads.Worker
workerThreads.Worker = class Gated extends Orig {
  constructor(src, opts) {
    const watchdog = opts && opts.workerData && 'flag' in opts.workerData && typeof opts.workerData.delayMs === 'number'
    if (!watchdog) { super(src, opts); return }
    log('armed-at ' + lastNow)
    log('armed-fire ' + (lastNow + opts.workerData.delayMs))
    if (!holdTimer) { super(src, opts); probeAtArm(); return }
    super(prelude + String.fromCharCode(10) + src, { ...opts, workerData: { ...opts.workerData, gate: gate.buffer } })
  }
}
if (fault === 'fs') {
  let held = false
  for (const name of ['readFileSync', 'openSync']) {
    const orig = fs[name]
    fs[name] = function (p, ...rest) {
      if (!held && under(p)) { held = true; stall('fs ' + name + ' ' + path.basename(String(p))) }
      return orig.call(this, p, ...rest)
    }
  }
}
if (fault === 'db') {
  const sqlite = require('node:sqlite')
  let held = false
  const Blocking = class extends sqlite.DatabaseSync {
    constructor(file, ...rest) {
      if (!held && typeof file === 'string' && file.toLowerCase().endsWith('.db') && under(file)) { held = true; stall('db ' + path.basename(file)) }
      super(file, ...rest)
    }
  }
  sqlite.DatabaseSync = Blocking
}
if (fault === 'wait') {
  let held = false
  for (const name of ['statSync', 'existsSync', 'readdirSync', 'mkdirSync', 'writeFileSync', 'appendFileSync', 'renameSync']) {
    const orig = fs[name]
    fs[name] = function (p, ...rest) {
      if (!held && under(p)) { held = true; stall('wait ' + name + ' ' + path.basename(String(p))) }
      return orig.call(this, p, ...rest)
    }
  }
}
syncBuiltinESMExports()
`
