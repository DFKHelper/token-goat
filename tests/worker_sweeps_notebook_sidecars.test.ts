// HAND-DERIVED: the folder layout (<data dir>/nb_strip/<sha>/stripped.ipynb) follows getOrCreateSidecar in src/notebook_compact.ts; the age is set past its 24 hour default independently of the sweep's code.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { dataDir } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runWorkerLoop } from '../src/worker.js'

let scratch: string
let sidecarDir: string

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nb-sweep-'))
  sidecarDir = path.join(dataDir(), 'nb_strip', `sweep-test-${process.pid}-${Date.now()}`)
  fs.mkdirSync(sidecarDir, { recursive: true })
  fs.writeFileSync(path.join(sidecarDir, 'stripped.ipynb'), '{}\n')
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(sidecarDir, { recursive: true, force: true })
  fs.rmSync(scratch, { recursive: true, force: true })
})

describe('the worker sweeps stale stripped-notebook copies', () => {
  it('removes a copy past the age limit on its first housekeeping pass', async () => {
    const old = (Date.now() - 48 * 3600 * 1000) / 1000
    fs.utimesSync(sidecarDir, old, old)
    let ticks = 0
    await runWorkerLoop(scratch, 2000, () => ticks++ > 0)
    expect(fs.existsSync(sidecarDir)).toBe(false)
  })

  it('keeps a recent copy', async () => {
    let ticks = 0
    await runWorkerLoop(scratch, 2000, () => ticks++ > 0)
    expect(fs.existsSync(sidecarDir)).toBe(true)
  })
})
