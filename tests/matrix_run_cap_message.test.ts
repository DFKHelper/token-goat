import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { run } from './helpers/matrix_cases.js'

// PROVENANCE: HAND-DERIVED: the blocking preload is written here, not copied from output. Atomics.wait with no timeout never returns.
describe('run() says when a step was killed at its cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-run-cap-'))
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('throws with the elapsed ms, the cap and the argv when the child is killed', () => {
    // The child blocks before the bundle loads, so the cap is the only way out: no clock race, no stdin wiring.
    const preload = path.join(dir, 'block.cjs')
    fs.writeFileSync(preload, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)\n')
    const preloadArg = `--require "${preload.split(path.sep).join('/')}"`
    const nodeOptions = [process.env['NODE_OPTIONS'], preloadArg].filter(Boolean).join(' ')
    const env = { ...process.env, NODE_OPTIONS: nodeOptions }
    expect(() => run(['--version'], { env, timeout: 50 })).toThrow(
      /step killed at cap after \d+ ms \(cap 50 ms\): argv \["--version"\]/,
    )
  })

  it('returns the status of a step that finishes inside its cap', () => {
    expect(run(['--version'], { env: { ...process.env }, timeout: 60000 }).status).toBe(0)
  })
})
