import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { appendDirtyQueueFile, dirtyQueuePathFor } from '../src/dirty_queue.js'
import { runWorkerLoop } from '../src/worker.js'
import { workerErrorLogPath } from '../src/worker_lifecycle.js'

// HAND-DERIVED: the failure is made by hand. A directory where global.db belongs makes every open of the index database throw, on the default drain path (no injected index callback).
const MAX_CYCLES = 3

let dir: string | undefined

afterEach(() => {
  if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('a drain cycle that throws is logged to worker-errors.log', () => {
  it('names the failure in the error log instead of looping silently', async () => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drain-fail-')))
    fs.mkdirSync(path.join(dir, 'global.db'))
    const changed = path.join(dir, 'changed.ts')
    fs.writeFileSync(changed, 'export const changedSymbol = 1\n')
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    appendDirtyQueueFile(dirtyQueuePathFor(dir), [changed])

    let cycles = 0
    // Stops the loop after a fixed number of cycles: a call count, never a clock.
    const stopAfterCycles = (): boolean => {
      cycles += 1
      return cycles > MAX_CYCLES
    }
    await runWorkerLoop(dir, 0, stopAfterCycles, { pidFileGraceMs: Infinity, idleExitMs: Infinity })

    const logPath = workerErrorLogPath(dir)
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
    expect(log, 'the failing drain cycle left no line in worker-errors.log').toMatch(/drain cycle failed: \S/)
  })
})
