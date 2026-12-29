/** A watchdog that ends a hook process stalled in a synchronous call. A deadline checked between steps cannot interrupt a sync fs call or a database call that blocks the main thread. A worker thread keeps its own clock; at the deadline it writes the pass-through `{}` to stdout and ends the process, so the harness gets an answer instead of waiting out its own timeout. The harness sees exit 1 (Windows) or a signal death (POSIX); that is the accepted cost over a hang. Armed only where nothing else bounds the hook: the native client's fallback (native/tg-hook/src/fallback.rs) supervises its own Node command and sets TOKEN_GOAT_NATIVE_FALLBACK. */
import { Worker } from 'node:worker_threads'
import { ENV_KEYS } from './constants.js'
import { recordStat } from './stats.js'
import { extractErrorMessage } from './util.js'

/** The environment variable native/tg-hook sets on the Node command it falls back to, naming why the server did not answer (tg-hook's fallback.rs `REASON_ENV`). relay.ts re-exports it. */
export const NATIVE_FALLBACK_ENV = 'TOKEN_GOAT_NATIVE_FALLBACK'

/** Wait for the watchdog's kill; its worker retries `{}` at most 60 times. 1.5 s covers a starved host. */
export const SHIM_WATCHDOG_PARK_MS = 1_500
// Grok's 5 s host timeout bounds it; writing nothing is deliberate, as the worker may have written `{}`.

// FORMAT-DERIVED per harness from the hook timeout its docs or install writer names: Claude Code 30 s for UserPromptSubmit and 600 s elsewhere (https://code.claude.com/docs/en/hooks, the timeout field; token-goat writes no timeout on its entries), Codex 600 s (codex_install.ts), Copilot 60 s (HOOK_TIMEOUT_SEC in copilot_cli_install.ts), Grok 5 s default (its hooks doc, cited in grok.ts), Kimi 30 s default (docs/en/customization/hooks.md, cited in kimi.ts), Hermes 15 s, under the 20 s hook timeout install writes (set by C:/tgwt/hermes_probe/probe_report.md, not from a Hermes config or doc read this run), OpenClaw 15 s for before_tool_call (DEFAULT_MODIFYING_HOOK_TIMEOUT_MS_BY_HOOK in src/plugins/hooks.ts of github.com/openclaw/openclaw, main), and none for pi (the extension runner in packages/coding-agent/src/core/extensions/runner.ts of github.com/badlogic/pi-mono awaits a handler with no timer) or opencode (Plugin.trigger in packages/opencode/src/plugin/index.ts of github.com/anomalyco/opencode awaits it the same way), so those two hosts are bounded only by this cap and a hung hook would freeze the agent until it expires. `relay` is the block shared by opencode and OpenClaw, so it takes the smaller of the two. Each cap is the fallback's whole budget, so it sits under the smallest timeout the harness applies to any event token-goat registers, and well over the cold start of a loaded machine. hermes is 15 s, not 20 s, so the shim fails open before Hermes's own 20 s hook timeout kills it.
export const SHIM_FALLBACK_TIMEOUT_MS = { claudecode: 20_000, codex: 45_000, copilot: 45_000, grok: 3_000, hermes: 15_000, kimi: 20_000, pi: 20_000, relay: 10_000 } as const

/** The timeout the install writes into a host's own hook config, for a host whose hook is not run through a shim that carries {@link SHIM_FALLBACK_TIMEOUT_MS}; the watchdog (hook_watchdog.ts) fires under it. Hosts with no entry here (qwen, vscode) have no timeout recorded in this repo. */
export const HOST_HOOK_TIMEOUT_MS = { antigravity: 30_000 } as const

/** How far under the harness cap the watchdog fires, so its `{}` lands before the shim's own fallback or the harness gives up. */
export const WATCHDOG_MARGIN_MS = 1_000

/** The margin when the shim handed down its own deadline (TOKEN_GOAT_HOOK_DEADLINE_AT): the shim ends its spawn at that instant, so a short lead is enough. */
export const WATCHDOG_DEADLINE_MARGIN_MS = 200

/** Shared flag states: still working, answer claimed, answer flushed, or the watchdog fired. */
const ARMED = 0
const MAIN_WROTE = 1
const FIRED = 2
const FLUSHED = 3

/** The worker's `{}` write retries on EAGAIN; each pause doubles up to the cap, so the retries end after about 1.1 s and a first write that lands never pauses. */
const WRITE_RETRIES = 60
const WRITE_BACKOFF_CAP_MS = 20

/** setTimeout fires after 1 ms for any delay above 2^31 - 1, so a deadline past it is clamped to this. */
const TIMER_MAX_MS = 2_147_483_647

// Worker: unclaimed writes `{}` then kills; claimed, unflushed kills; flushed exits only the worker thread.
export const WATCHDOG_SOURCE = `
const { workerData } = require('node:worker_threads')
const fs = require('node:fs')
const flag = new Int32Array(workerData.flag)
const pause = new Int32Array(new SharedArrayBuffer(4))
setTimeout(() => {
  if (Atomics.compareExchange(flag, 0, ${ARMED}, ${FIRED}) === ${ARMED}) {
    for (let tries = 0; tries < ${WRITE_RETRIES}; tries++) {
      try { fs.writeSync(1, '{}'); break } catch (e) { if (!e || e.code !== 'EAGAIN') break; Atomics.wait(pause, 0, 0, Math.min(${WRITE_BACKOFF_CAP_MS}, 1 << Math.min(tries, 5))) }
    }
  } else if (Atomics.compareExchange(flag, 0, ${MAIN_WROTE}, ${FIRED}) !== ${MAIN_WROTE}) {
    process.exit(0)
    return
  }
  process.kill(process.pid, 'SIGKILL')
}, Math.min(${TIMER_MAX_MS}, Math.max(1, workerData.firesAt - Date.now())))
`

export interface HookWatchdog {
  /** Call right before the hook writes its own answer. False means the watchdog already fired and is writing `{}`: the caller must not write. */
  claimAnswer(): boolean
  /** True once the worker won the flag, so it owns stdout and ends the process; false after a refusal because this process already wrote. */
  watchdogWon(): boolean
  /** Marks the claimed answer as flushed: from then on the worker's deadline ends only the worker thread. */
  markFlushed(): void
  /** Ends the worker and resolves once it has ended; the process is then no longer supervised. */
  disarm(): Promise<void>
}

export interface ArmOptions {
  env?: NodeJS.ProcessEnv
  now?: () => number
  /** The `--harness` flag's value, when the environment does not carry it yet. */
  harness?: string | undefined
}

/** The harness name's cap in `SHIM_FALLBACK_TIMEOUT_MS` or `HOST_HOOK_TIMEOUT_MS`, claude code's when the name is in neither (qwen and vscode record no timeout in this repo). */
function hostTimeoutFor(harness: string | undefined): number {
  const caps = { ...SHIM_FALLBACK_TIMEOUT_MS, ...HOST_HOOK_TIMEOUT_MS } as Record<string, number>
  return harness !== undefined && Object.prototype.hasOwnProperty.call(caps, harness) ? caps[harness]! : caps['claudecode']!
}

/** Milliseconds from now until the watchdog fires, or undefined when it must not arm. */
export function watchdogDelayMs(env: NodeJS.ProcessEnv, now: number, uptimeMs: number = Math.round(process.uptime() * 1000)): number | undefined {
  if (env[NATIVE_FALLBACK_ENV] !== undefined) return undefined
  const raw = env['TOKEN_GOAT_HOOK_DEADLINE_AT']
  if (raw !== undefined && /^[0-9]{1,15}$/.test(raw)) return Math.min(TIMER_MAX_MS, Math.max(1, Number(raw) - now - WATCHDOG_DEADLINE_MARGIN_MS))
  const cap = hostTimeoutFor(env[ENV_KEYS.HARNESS_OVERRIDE])
  const margin = Math.min(WATCHDOG_MARGIN_MS, Math.floor(cap / 3))
  // The cap counts from process start, which module load has already spent part of.
  return Math.max(1, cap - margin - uptimeMs)
}

let current: HookWatchdog | undefined
let armedFiresAt: number | undefined

/** Arms the watchdog for this process once, as early as the caller can, and returns it; undefined when not armed (native fallback, or the worker could not start). Never throws. */
export function armHookWatchdog(options: ArmOptions = {}): HookWatchdog | undefined {
  if (current !== undefined) return current
  const base = options.env ?? process.env
  const env = options.harness !== undefined && base[ENV_KEYS.HARNESS_OVERRIDE] === undefined ? { ...base, [ENV_KEYS.HARNESS_OVERRIDE]: options.harness } : base
  const now = (options.now ?? Date.now)()
  const delayMs = watchdogDelayMs(env, now)
  if (delayMs === undefined) return undefined
  // An absolute instant: the worker's own startup time is then not added to the delay.
  const firesAt = now + delayMs
  try {
    const flag = new SharedArrayBuffer(4)
    const cell = new Int32Array(flag)
    const worker = new Worker(WATCHDOG_SOURCE, {
      eval: true,
      // Not the process's --import/--require flags: they would load into the worker too, and a loader stalled behind them delays the one thing this thread is for.
      execArgv: [],
      workerData: { flag, firesAt },
    })
    // owner: this hook process; dies when the hook disarms it, the process exits, or its own deadline ends the process.
    worker.unref()
    worker.on('error', (err) => recordStat('hook_watchdog_worker_error', 0, 0, undefined, extractErrorMessage(err)))
    current = {
      claimAnswer: () => Atomics.compareExchange(cell, 0, ARMED, MAIN_WROTE) === ARMED,
      watchdogWon: () => Atomics.load(cell, 0) === FIRED,
      markFlushed: () => { Atomics.compareExchange(cell, 0, MAIN_WROTE, FLUSHED) },
      disarm: async () => {
        await worker.terminate().catch(() => {})
      },
    }
    armedFiresAt = firesAt
    return current
  } catch {
    return undefined
  }
}

/** The one way a hook process puts bytes on stdout: claims the answer from the watchdog, writes, then disarms it. False means the watchdog already fired and owns stdout, or this process already wrote its one answer, so nothing was written. `onFlushed` is the stream write's own callback. With no watchdog armed it is a plain write. */
export function writeHookStdout(text: string, onFlushed?: () => void): boolean {
  const watchdog = current
  if (watchdog !== undefined && !watchdog.claimAnswer()) {
    // Only when the worker won: it ends the process; this bound covers a worker that died holding the flag.
    if (watchdog.watchdogWon()) setTimeout(() => process.exit(0), SHIM_WATCHDOG_PARK_MS)
    return false
  }
  if (watchdog === undefined) {
    if (onFlushed === undefined) process.stdout.write(text)
    else process.stdout.write(text, onFlushed)
    return true
  }
  // The flush callback ends the claim: a write that never drains keeps it open until the deadline.
  process.stdout.write(text, () => {
    watchdog.markFlushed()
    void watchdog.disarm()
    onFlushed?.()
  })
  return true
}

/** The armed watchdog of this process, if any. */
export function currentHookWatchdog(): HookWatchdog | undefined {
  return current
}

/** Milliseconds until the armed watchdog fires and ends this process, or undefined when none is armed. */
export function watchdogRemainingMs(now: number = Date.now()): number | undefined {
  return current === undefined || armedFiresAt === undefined ? undefined : armedFiresAt - now
}

/** Forget the armed watchdog, for a test that arms one per case. */
export function resetHookWatchdog(): void {
  void current?.disarm()
  current = undefined
  armedFiresAt = undefined
}
