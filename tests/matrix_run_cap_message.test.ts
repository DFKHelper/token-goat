import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { run } from './helpers/matrix_cases.js'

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
    // Blocks after printing a line per stream and the pid; the 3000 ms cap (not sub-second) lets node start.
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
    try {
      run(['--version'], { env, timeout: 3000 })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('cap-probe stdout line')
    expect(message).toContain('cap-probe stderr line')
    const pid = Number(/cap-probe pid (\d+)/.exec(message)?.[1])
    expect(pid).toBeGreaterThan(1)
    // run() returns only after its child has exited, so a pid that still answers a signal-0 probe is an orphan.
    expect(isAlive(pid)).toBe(false)
  })

  it('returns the status of a step that finishes inside its cap', () => {
    expect(run(['--version'], { env: { ...process.env }, timeout: 60000 }).status).toBe(0)
  })
})
