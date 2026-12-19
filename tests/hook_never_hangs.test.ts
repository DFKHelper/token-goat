/** A hook stalled in a sync call is ended by its watchdog with one `{}`, on the built bundle. */
/** FORMAT-DERIVED (PROVENANCE.tsv:50): the four pre_tool_use rows and the two post Write rows (CC_DOC, hooks.md). */
/** CAPTURE for the envelope only: the two post Bash rows (short and long result), CC_BASH_CAPTURE. */
/** Pass criteria are events: the armed deadline, the stall reached, the answer, the exit before the bound. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it, afterAll } from 'vitest'

import { NATIVE_FALLBACK_ENV, WATCHDOG_DEADLINE_MARGIN_MS } from '../src/hook_watchdog.js'
import { spawnOwned, type OwnedChild } from '../src/process_tree.js'
import { HARNESS_HOOK_PAYLOADS, type HookPayloadCase } from './fixtures/harness_hook_payloads.js'
import { BUNDLE } from './helpers/bundle.js'
import { HOOK_FAULT_KINDS, HOOK_FAULT_PRELOAD_SOURCE, HOOK_STALL_BACKSTOP_MS, type HookFaultKind } from './helpers/hook_fault_preload.js'
import { seededRng } from './helpers/seeded_rng.js'

/** Pinned so each row name can be replayed: the same seed gives the same row order. */
const SEED = 20261130
/** The deadline the hook hands its watchdog; the watchdog must arm with exactly this minus its margin. */
const DEADLINE_IN_MS = 2_500
/** Under the 30 s child stall and the 60 s testTimeout: a never-firing watchdog is killed here, not freed. */
const NO_ANSWER_BOUND_MS = 25_000
/** Rows run at most this many at a time; every hook is owned and reaped on every path. */
const POOL_SIZE = 4
/** Four Claude Code pre-tool cases and four post-tool cases: the shapes the built `hook` command receives. */
const SHAPE_NAMES = [
  'Read of a project file',
  'Write',
  'Bash command',
  'Bash reading a whole markdown file',
  'Write of a .ts file (async detach)',
  'Write of a .md file (no detach)',
  'short Bash result (async detach)',
  'long Bash result (no detach)',
] as const
/** Live-timer rows: the watchdog timer starts at arm, not at the stall, on two shapes per fault kind. */
const LIVE_SHAPE_NAMES = ['Read of a project file', 'Write of a .ts file (async detach)'] as const

function shapeCase(name: string): HookPayloadCase {
  const found = HARNESS_HOOK_PAYLOADS.find((c) => c.harness === 'claudecode' && c.name === name)
  if (found === undefined || found.payload === undefined) throw new Error(`no claudecode payload case named "${name}"`)
  return found
}

interface MatrixRow { readonly fault: HookFaultKind; readonly shape: HookPayloadCase; readonly timer: 'held' | 'live' }

/** Held rows (3 x 8) and live rows (3 x 2), shuffled by the seeded generator (Fisher-Yates). */
function matrixRows(): MatrixRow[] {
  const held = HOOK_FAULT_KINDS.flatMap((fault) => SHAPE_NAMES.map((name) => ({ fault, shape: shapeCase(name), timer: 'held' as const })))
  const live = HOOK_FAULT_KINDS.flatMap((fault) => LIVE_SHAPE_NAMES.map((name) => ({ fault, shape: shapeCase(name), timer: 'live' as const })))
  const rows: MatrixRow[] = [...held, ...live]
  const rng = seededRng(SEED)
  for (let i = rows.length - 1; i > 0; i--) {
    const j = rng.int(i + 1)
    const swap = rows[i]!
    rows[i] = rows[j]!
    rows[j] = swap
  }
  return rows
}

/** Fills the session id and repo path into the payload; the path is JSON-escaped (Windows backslashes). */
function materialize(shape: HookPayloadCase, sessionId: string, proj: string): string {
  const escaped = JSON.stringify(proj).slice(1, -1)
  return JSON.stringify(shape.payload).split('{{SID}}').join(sessionId).split('{{PROJ}}').join(escaped)
}

interface Sandbox { root: string; tgHome: string; dataBase: string; repo: string; preloadUrl: string; events: string }

function makeSandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-never-hangs-'))
  const sb = {
    root,
    tgHome: path.join(root, 'tg'),
    dataBase: path.join(root, 'data'),
    repo: path.join(root, 'repo'),
    events: path.join(root, 'events.log'),
    preloadUrl: '',
  }
  for (const d of [sb.tgHome, sb.dataBase, sb.repo]) fs.mkdirSync(d, { recursive: true })
  const preload = path.join(root, 'preload.mjs')
  fs.writeFileSync(preload, HOOK_FAULT_PRELOAD_SOURCE)
  fs.writeFileSync(sb.events, '')
  return { ...sb, preloadUrl: pathToFileURL(preload).href }
}

function removeSandbox(sb: Sandbox): void {
  try {
    fs.rmSync(sb.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // a Windows handle still held by the just-ended child; the OS temp cleaner takes it
  }
}

interface HookRun { stdout: string; status: number | null; signal: NodeJS.Signals | null; log: string; bounded: boolean; deadlineAt: number }

/** Runs the built hook once with one stall injected; resolves on its exit event, or on the bound's kill. */
function runHook(sb: Sandbox, row: MatrixRow, sessionId: string, owned: OwnedChild[]): Promise<HookRun> {
  const deadlineAt = Date.now() + DEADLINE_IN_MS
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TOKEN_GOAT_HOME: sb.tgHome,
    LOCALAPPDATA: sb.dataBase,
    XDG_DATA_HOME: sb.dataBase,
    TOKEN_GOAT_NO_WORKER_SPAWN: '1',
    TOKEN_GOAT_HOOK_DEADLINE_AT: String(deadlineAt),
    TG_FAULT: row.fault,
    TG_HOLD: row.timer === 'held' ? '1' : '0',
    TG_ROOTS: [sb.tgHome, sb.dataBase].join(path.delimiter),
    TG_EVENTS: sb.events,
    TG_STALL_BACKSTOP_MS: String(HOOK_STALL_BACKSTOP_MS),
  }
  delete env[NATIVE_FALLBACK_ENV]
  const hook = spawnOwned(process.execPath, ['--import', sb.preloadUrl, BUNDLE, 'hook', row.shape.event], { cwd: sb.repo, env, stdio: ['pipe', 'pipe', 'ignore'] })
  owned.push(hook)
  const child = hook.child
  let stdout = ''
  let bounded = false
  child.stdout!.on('data', (d: Buffer) => { stdout += d.toString() })
  child.stdin!.on('error', () => {})
  child.stdin!.end(materialize(row.shape, sessionId, sb.repo))
  return new Promise((resolve, reject) => {
    const bound = setTimeout(() => { bounded = true; hook.kill() }, NO_ANSWER_BOUND_MS)
    child.once('error', (err) => { clearTimeout(bound); reject(err) })
    child.once('close', (status, signal) => {
      clearTimeout(bound)
      hook.endLeftovers()
      hook.release()
      resolve({ stdout, status, signal, log: fs.readFileSync(sb.events, 'utf8'), bounded, deadlineAt })
    })
  })
}

/** The deadline the watchdog armed with (its fire instant), from its own event line; undefined when it never armed. */
function armedFire(log: string): number | undefined {
  const m = /^armed-fire (\d+)$/m.exec(log)
  return m === null ? undefined : Number(m[1])
}

/** The instant the watchdog armed at, from its own event line; undefined when it never armed. */
function armedAt(log: string): number | undefined {
  const m = /^armed-at (\d+)$/m.exec(log)
  return m === null ? undefined : Number(m[1])
}

/** Row 26 answers first: its one stdout answer is the relay's, not the watchdog's `{}`. */
function isAnswerFirst(row: MatrixRow): boolean {
  return row.fault === 'db' && row.timer === 'held' && row.shape.event === 'pre_tool_use' && row.shape.name === 'Bash command'
}

/** CAPTURE: the built hook's stdout for row 26's Bash payload, from a failing run. */
const RELAY_ANSWER_BASH = `{"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":{"command":"token-goat compress -f npm --timeout 600 -c 'npm test'","description":"Run test suite","timeout":120000,"run_in_background":false}}}`

let active = 0
const waiting: Array<() => void> = []
/** At most POOL_SIZE rows hold a slot; a finished row hands its slot to the next waiter. */
async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (active >= POOL_SIZE) await new Promise<void>((resolve) => waiting.push(resolve))
  else active++
  try {
    return await task()
  } finally {
    const next = waiting.shift()
    if (next !== undefined) next()
    else active--
  }
}

const stallSites = new Set<string>()

const rows = matrixRows()

describe(`hook never hangs under a stalled sync call (seed ${SEED}, ${rows.length} rows: 24 held, 6 live timer)`, () => {
  rows.forEach((row, index) => {
    const label = `seed ${SEED} row ${String(index + 1).padStart(2, '0')}: ${row.fault} stall, ${row.timer} timer, ${row.shape.event} ${row.shape.name}`
    it.concurrent(label, async () => {
      await withSlot(async () => {
        const sb = makeSandbox()
        const owned: OwnedChild[] = []
        try {
          const run = await runHook(sb, row, `watchdog-matrix-${index + 1}`, owned)
          const site = /^delay-begin (.+)$/m.exec(run.log)
          if (site !== null) stallSites.add(site[1]!)
          expect(armedFire(run.log), 'the watchdog fires at the deadline less its margin, or at once if it armed later than that').toBe(Math.max(armedAt(run.log)! + 1, run.deadlineAt - WATCHDOG_DEADLINE_MARGIN_MS))
          expect(run.log, 'the stall was reached').toContain('delay-begin')
          expect(run.log, 'the stall was not released by its backstop').not.toContain('delay-end')
          expect(run.bounded, 'the watchdog ended the hook before the test bound killed it').toBe(false)
          if (isAnswerFirst(row)) {
            expect(run.stdout, 'exactly one answer on stdout: the relay\'s answer, no second `{}`').toBe(RELAY_ANSWER_BASH)
          } else {
            expect(run.stdout, 'exactly one answer on stdout: the watchdog\'s `{}`').toBe('{}')
          }
          if (process.platform === 'win32') {
            expect(run.status, 'the watchdog ends the process with exit status 1 on Windows').toBe(1)
            expect(run.signal, 'no signal name on Windows').toBeNull()
          } else {
            expect(run.signal, 'the watchdog ends the process with SIGKILL on POSIX').toBe('SIGKILL')
          }
        } finally {
          for (const child of owned.splice(0)) child.kill()
          removeSandbox(sb)
        }
      })
    })
  })
})

afterAll(() => {
  const out = process.env.TG_SITE_REPORT
  if (out !== undefined) fs.writeFileSync(out, [...stallSites].sort().join('\n') + '\n')
})
