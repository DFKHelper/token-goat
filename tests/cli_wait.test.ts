import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MAX_SECONDS, runWait, waitRequest, WAIT_TIMEOUT_EXIT_CODE, type WaitDeps, type WaitOptions } from '../src/cli_wait.js'
import * as readDeny from '../src/read_deny.js'

const { assertReadAllowed } = readDeny

vi.mock('../src/read_deny.js', async (importOriginal) => {
  const actual = await importOriginal<typeof readDeny>()
  return { ...actual, assertReadAllowed: vi.fn(actual.assertReadAllowed) }
})

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-cli-wait-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A virtual clock: each sleep advances it and runs `onSleep` with the sleep count, so no real time passes. */
function clockWith(onSleep: (n: number) => void): { deps: Omit<WaitDeps, 'chunkBytes'>; sleeps: () => number } {
  let now = 0
  let count = 0
  return {
    deps: {
      now: () => now,
      sleep: (ms) => {
        count += 1
        if (count > 1000) throw new Error('wait slept more than 1000 times')
        now += ms
        onSleep(count)
      },
    },
    sleeps: () => count,
  }
}

function waitOn(file: string, opts: WaitOptions, onSleep: (n: number) => void = () => undefined, chunkBytes = 64 * 1024) {
  const clock = clockWith(onSleep)
  const result = runWait(waitRequest(file, opts), { ...clock.deps, chunkBytes })
  return { result, sleeps: clock.sleeps() }
}

// HAND-DERIVED: the inputs are text this file writes itself; every elapsed time is read off the virtual clock.
describe('token-goat wait: the loop', () => {
  it('finds text already in the file at once, with no sleep', () => {
    const file = join(dir, 'build.log')
    writeFileSync(file, 'compiling\nready\n')
    const { result, sleeps } = waitOn(file, { for: 'ready', max: '5' })
    expect(result.outcome).toBe('met')
    expect(result.elapsedMs).toBe(0)
    expect(sleeps).toBe(0)
  })

  it('finds text written while it waits, on the look that first sees it', () => {
    const file = join(dir, 'build.log')
    writeFileSync(file, 'start\n')
    const { result, sleeps } = waitOn(file, { for: 'DONE', max: '5' }, (n) => {
      if (n === 2) appendFileSync(file, 'DONE\n')
    })
    expect(result.outcome).toBe('met')
    expect(result.elapsedMs).toBe(2000)
    expect(sleeps).toBe(2)
  })

  it('matches a needle split across two looks', () => {
    const file = join(dir, 'split.log')
    writeFileSync(file, 'abc')
    const { result } = waitOn(file, { for: 'abcdef', max: '5' }, (n) => {
      if (n === 1) appendFileSync(file, 'def')
    })
    expect(result.outcome).toBe('met')
    expect(result.elapsedMs).toBe(1000)
  })

  it('times out at --max after one look a second, with the timeout status 124', () => {
    const file = join(dir, 'idle.log')
    writeFileSync(file, 'nothing yet\n')
    const { result, sleeps } = waitOn(file, { for: 'never', max: '3' })
    expect(result.outcome).toBe('timed_out')
    expect(result.elapsedMs).toBe(3000)
    expect(sleeps).toBe(3)
    expect(WAIT_TIMEOUT_EXIT_CODE).toBe(124)
  })

  it('waits for a file that does not exist yet', () => {
    const file = join(dir, 'later.log')
    const { result, sleeps } = waitOn(file, { for: 'hello', max: '5' }, (n) => {
      if (n === 1) writeFileSync(file, 'hello\n')
    })
    expect(result.outcome).toBe('met')
    expect(result.elapsedMs).toBe(1000)
    expect(sleeps).toBe(1)
  })

  it('refuses a path the host denies before any wait', () => {
    const file = join(dir, 'denied.log')
    writeFileSync(file, 'x')
    vi.mocked(assertReadAllowed).mockImplementationOnce(() => {
      throw new Error('denied by a host Read rule')
    })
    const sleep = vi.fn<(ms: number) => void>()
    expect(() => runWait(waitRequest(file, { for: 'x', max: '5' }), { now: () => 0, sleep, chunkBytes: 1024 })).toThrow('denied by a host Read rule')
    expect(sleep).not.toHaveBeenCalled()
  })

  it('hides a secret in the tail', () => {
    const file = join(dir, 'env.log')
    const key = ['AKIA', 'QWERTYUIOPASDFGH'].join('')
    writeFileSync(file, `deploy line\nkey=${key}\nready\n`)
    const { result } = waitOn(file, { for: 'ready', max: '5' })
    expect(result.tail).toContain('deploy line')
    expect(result.tail).not.toContain(key)
  })

  it('matches LF text against CRLF bytes read one byte at a time', () => {
    const file = join(dir, 'crlf.log')
    writeFileSync(file, 'one\r\ntwo\r\n')
    expect(waitOn(file, { for: 'one\ntwo', max: '5' }, undefined, 1).result.outcome).toBe('met')
  })

  it('matches a multi-byte needle whose bytes arrive one at a time', () => {
    const file = join(dir, 'jp.log')
    writeFileSync(file, '日本語 done\n')
    expect(waitOn(file, { for: '日本語', max: '5' }, undefined, 1).result.outcome).toBe('met')
  })

  it('reads a file that shrank from the start again', () => {
    const file = join(dir, 'rotate.log')
    writeFileSync(file, 'A'.repeat(24))
    const { result, sleeps } = waitOn(file, { for: 'BBBB', max: '5' }, (n) => {
      if (n === 1) writeFileSync(file, 'BBBB')
    })
    expect(result.outcome).toBe('met')
    expect(sleeps).toBe(1)
  })

  it('reads a file truncated and regrown past the old offset from its start again', () => {
    const file = join(dir, 'regrow.log')
    writeFileSync(file, 'old line\n')
    const { result, sleeps } = waitOn(file, { for: 'READY', max: '5' }, (n) => {
      if (n === 1) writeFileSync(file, `READY\n${'x'.repeat(40)}`)
    })
    expect(result.outcome).toBe('met')
    expect(sleeps).toBe(1)
  })

  it('settles in idle mode once the file is unchanged for the idle span', () => {
    const file = join(dir, 'quiet.log')
    writeFileSync(file, 'steady\n')
    const { result, sleeps } = waitOn(file, { idle: '2', max: '5' })
    expect(result.outcome).toBe('settled')
    expect(result.elapsedMs).toBe(2000)
    expect(sleeps).toBe(2)
  })

  // HAND-DERIVED: the bytes are written by this test; the head matches the first look and the needle sits before the old offset.
  it('reads a file rewritten with the same head and grown past the old offset from its start again', () => {
    const file = join(dir, 'reshaped.log')
    writeFileSync(file, `${'h'.repeat(64)}${'p'.repeat(80)}\n`)
    const { result, sleeps } = waitOn(file, { for: 'READY', max: '5' }, (n) => {
      if (n === 1) writeFileSync(file, `${'h'.repeat(64)}READY\n${'x'.repeat(120)}`)
    }, 4)
    expect(result.outcome).toBe('met')
    expect(sleeps).toBe(1)
  })

  // HAND-DERIVED: a regression guard for appending; the outcome alone cannot show whether the look restarted.
  it('keeps reading from the offset when the file only grows', () => {
    const file = join(dir, 'grows.log')
    writeFileSync(file, `${'h'.repeat(64)}${'p'.repeat(80)}\n`)
    const { result, sleeps } = waitOn(file, { for: 'READY', max: '5' }, (n) => {
      if (n === 1) appendFileSync(file, 'READY\n')
    }, 4)
    expect(result.outcome).toBe('met')
    expect(sleeps).toBe(1)
  })

  it('restarts the idle span when the file changes', () => {
    const file = join(dir, 'busy.log')
    writeFileSync(file, 'a\n')
    const { result } = waitOn(file, { idle: '2', max: '5' }, (n) => {
      if (n === 1) appendFileSync(file, 'b\n')
    })
    expect(result.outcome).toBe('settled')
    expect(result.elapsedMs).toBe(3000)
  })

  it('prints only the last lines asked for', () => {
    const file = join(dir, 'lines.log')
    writeFileSync(file, 'alpha-1\nalpha-2\nalpha-3\nalpha-4\nalpha-5\n')
    const { result } = waitOn(file, { for: 'alpha-5', max: '5', tail: '2' })
    expect(result.tail).toContain('alpha-4')
    expect(result.tail).not.toContain('alpha-3')
    expect(result.earlier).toBe(true)
  })

  it('reports no earlier lines when the tail is the whole file', () => {
    const file = join(dir, 'short.log')
    writeFileSync(file, 'alpha-1\nalpha-2\n')
    const { result } = waitOn(file, { for: 'alpha-2', max: '5', tail: '5' })
    expect(result.earlier).toBe(false)
  })
})

describe('token-goat wait: options', () => {
  it('defaults to the 110-second wait the poll hint names', () => {
    expect(DEFAULT_MAX_SECONDS).toBe(110)
    expect(waitRequest('build.log', {}).maxSeconds).toBe(110)
  })

  it('refuses a --max above the 570-second top, naming it', () => {
    expect(() => waitRequest('build.log', { max: '571' })).toThrow('570')
  })

  it('refuses --idle with --for, a --tail above 200, and an empty --for', () => {
    expect(() => waitRequest('build.log', { for: 'x', idle: '2' })).toThrow('--idle')
    expect(() => waitRequest('build.log', { tail: '201' })).toThrow('200')
    expect(() => waitRequest('build.log', { for: '' })).toThrow('--for')
  })
})
