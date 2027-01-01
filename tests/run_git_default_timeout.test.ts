// Provenance: HAND-DERIVED for the expectations (a git blocked on a lock it never gets cannot finish, so any default timeout ends it; `rev-parse --git-dir` in a fresh repository prints `.git`). The git behaviour that blocks is the one tests/run_git_timeout_reaps_git.test.ts uses: `pack-refs` with `core.packedRefsTimeout=-1` waits for packed-refs.lock for as long as the file exists (git's refs/files-backend.c lock timeout, -1 = retry indefinitely). The exit -1 plus timedOut shape is the CAPTURE documented at src/util.ts::runGit (Node 24.12 on Windows 11: ETIMEDOUT). Real git, real process: no runGit stub. The default is lowered by mocking the module that defines it, and only in this file; no call below passes a timeoutMs, which is the point.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as types from '../src/types.js'

const defaults = vi.hoisted(() => ({ ms: 60_000 }))
vi.mock('../src/types.js', async (importOriginal) => {
  const actual = await importOriginal<typeof types>()
  return {
    ...actual,
    get GIT_DEFAULT_TIMEOUT_MS(): number {
      return defaults.ms
    },
  }
})

import { GIT_UNBOUNDED } from '../src/types.js'
import { gitTimeoutMs, runGit } from '../src/util.js'

/** How long git retries for packed-refs.lock before it exits 128 by itself (core.packedRefsTimeout, in ms; git-config(1) gives -1 as indefinitely). Three orders of magnitude above the 100 ms default the test lowers to, so the default is always what ends the call. */
const LOCK_WAIT_MS = 120_000

let repo = ''

beforeEach(() => {
  defaults.ms = 60_000
  repo = mkdtempSync(path.join(os.tmpdir(), 'tg-rungit-default-'))
  expect(runGit(['init', '-q'], { cwd: repo }).exitCode).toBe(0)
})

afterEach(() => {
  delete process.env['TOKEN_GOAT_HOOK_DEADLINE_AT']
  // Dropping the lock lets a git that outlived its timeout finish by itself before the directory goes.
  rmSync(path.join(repo, '.git', 'packed-refs.lock'), { force: true })
  rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

describe('runGit default timeout', () => {
  it('ends a git blocked on a lock when the call names no timeout, and says it timed out', () => {
    writeFileSync(path.join(repo, '.git', 'packed-refs.lock'), '')
    defaults.ms = 100
    // The lock wait is finite so that a runGit with no default gives up on its own and this fails, instead of blocking the event loop in spawnSync until someone kills git.
    const result = runGit(['-c', `core.packedRefsTimeout=${LOCK_WAIT_MS}`, 'pack-refs', '--all'], { cwd: repo })
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBe(-1)
  })

  it('returns a finished command whole when the default is not reached', () => {
    const result = runGit(['rev-parse', '--git-dir'], { cwd: repo })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('.git')
    expect(result.timedOut).toBeUndefined()
  })
})

// HAND-DERIVED: a hook deadline leaves 200 ms to the watchdog and 1000 ms to the reply, so +3200 ms leaves 2000.
describe('a hook deadline caps every git call', () => {
  const NOW = 1_700_000_000_000
  const at = (ms: number): NodeJS.ProcessEnv => ({ TOKEN_GOAT_HOOK_DEADLINE_AT: String(NOW + ms) })
  const bounds = (env: NodeJS.ProcessEnv): Array<number | undefined> => ([undefined, 10_000, GIT_UNBOUNDED] as const).map((asked) => gitTimeoutMs(asked, NOW, env))

  it('keeps each bound with no deadline', () => {
    expect(bounds({})).toEqual([60_000, 10_000, undefined])
  })

  it('shrinks a default, a named and an unbounded call to a near deadline, and floors a past one at 1', () => {
    expect(bounds(at(3_200))).toEqual([2_000, 2_000, 2_000])
    expect(bounds(at(10_000))).toEqual([8_800, 8_800, 8_800])
    expect(bounds(at(-5_000))).toEqual([1, 1, 1])
  })

  it('reads the deadline again on every call', () => {
    const env = at(60_000)
    expect(gitTimeoutMs(undefined, NOW, env)).toBe(58_800)
    env['TOKEN_GOAT_HOOK_DEADLINE_AT'] = String(NOW + 3_000)
    expect(gitTimeoutMs(undefined, NOW, env)).toBe(1_800)
  })

  it('ends a blocked git at once when the deadline has passed', () => {
    writeFileSync(path.join(repo, '.git', 'packed-refs.lock'), '')
    process.env['TOKEN_GOAT_HOOK_DEADLINE_AT'] = '1'
    // git gives up on the lock by itself later, without timedOut, so an unbounded call fails this row.
    const result = runGit(['-c', 'core.packedRefsTimeout=3000', 'pack-refs', '--all'], { cwd: repo })
    expect(result.timedOut).toBe(true)
  })
})
