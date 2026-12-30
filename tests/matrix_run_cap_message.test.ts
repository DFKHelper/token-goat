import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { outputTail, run } from './helpers/matrix_cases.js'

// PROVENANCE: HAND-DERIVED: the blocking preload is written here; Atomics.wait with no timeout never returns.
describe('run() says when a step was killed at its cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-run-cap-'))
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // The preload runs before the bundle loads, so the cap is the only way out: no clock race, no stdin wiring.
  function envWithPreload(name: string, source: string): NodeJS.ProcessEnv {
    const preload = path.join(dir, name)
    fs.writeFileSync(preload, source)
    const preloadArg = `--require "${preload.split(path.sep).join('/')}"`
    const nodeOptions = [process.env['NODE_OPTIONS'], preloadArg].filter(Boolean).join(' ')
    return { ...process.env, NODE_OPTIONS: nodeOptions }
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false
      throw err
    }
  }

  it('throws with the elapsed ms, the cap and the argv when the child is killed', () => {
    const env = envWithPreload('block.cjs', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)\n')
    expect(() => run(['--version'], { env, timeout: 50 })).toThrow(
      /step killed at cap after \d+ ms \(cap 50 ms\): argv \["--version"\]/,
    )
  })

  it('puts the output the killed child printed into the cap message, and leaves no child running', () => {
    // Prints a line per stream and the pid, then blocks; a cap too short for the child to print gets the next, longer one, and the run stops at the first message that names the pid.
    const env = envWithPreload(
      'print-then-block.cjs',
      [
        "const fs = require('node:fs')",
        "fs.writeSync(1, 'cap-probe stdout line\\n')",
        "fs.writeSync(2, 'cap-probe stderr line\\n')",
        "fs.writeSync(1, 'cap-probe pid ' + process.pid + '\\n')",
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)',
        '',
      ].join('\n'),
    )
    let message = ''
    for (const cap of [1000, 4000, 20000]) {
      try {
        run(['--version'], { env, timeout: cap })
      } catch (err) {
        message = err instanceof Error ? err.message : String(err)
      }
      if (/cap-probe pid \d+/.test(message)) break
    }
    expect(message).toContain('cap-probe stdout line')
    expect(message).toContain('cap-probe stderr line')
    const pid = Number(/cap-probe pid (\d+)/.exec(message)?.[1])
    expect(pid).toBeGreaterThan(1)
    // run() returns only after its child has exited, so a pid that still answers a signal-0 probe is an orphan.
    expect(isAlive(pid), `pid ${pid} survived`).toBe(false)
  })

  it('returns the status of a step that finishes inside its cap', () => {
    expect(run(['--version'], { env: { ...process.env }, timeout: 60000 }).status).toBe(0)
  })
})

// PROVENANCE: HAND-DERIVED: the expected tails are counted from the input strings, not read off outputTail.
describe('outputTail keeps the end of what a killed step printed', () => {
  it('labels an empty string as (empty)', () => {
    expect(outputTail('')).toBe('(empty)')
  })

  it('labels a null stream as (empty)', () => {
    expect(outputTail(null)).toBe('(empty)')
  })

  it('keeps only the last 2000 characters of a longer stream', () => {
    // 5 + 2500 + 5 characters: the last 2000 are 1995 x plus -TAIL.
    expect(outputTail(`HEAD-${'x'.repeat(2500)}-TAIL`)).toBe(`${'x'.repeat(1995)}-TAIL`)
  })

  it('keeps a short stream whole', () => {
    expect(outputTail('cap-probe stderr line')).toBe('cap-probe stderr line')
  })
})
