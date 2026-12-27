// Provenance: HAND-DERIVED from worker.ts::maybeSpawnRssSuccessor (a repeated RSS handoff writes a 'repeated-rss-handoff' cooldown and starts no successor) and worker_lifecycle.ts::readWorkerCooldown (an unexpired cooldown is the one the doctor must read). The cooldown file is written by hand, so the test pins what the doctor reports, not what the worker writes.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { checkDirtyQueueHealth } from '../src/cli_doctor_index.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { workerCooldownPath } from '../src/worker_lifecycle.js'

const made: string[] = []
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-paused-'))
  made.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('the doctor reports indexing paused when the RSS handoff limit stopped the worker', () => {
  it('names the pause, its reason, and what restarts it, while paths are queued', () => {
    const dir = tempDir()
    const queuePath = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queuePath), { recursive: true })
    fs.writeFileSync(queuePath, 'a.ts\nb.ts\n')
    fs.writeFileSync(workerCooldownPath(dir), `${JSON.stringify({ reason: 'repeated-rss-handoff', untilMs: Date.now() + 60_000 })}\n`)

    const result = checkDirtyQueueHealth(dir)
    expect(result.message, 'the doctor does not say indexing is paused').toContain('indexing paused')
    expect(result.message, 'the doctor does not say why indexing is paused').toContain('RSS')
    expect(result.message, 'the doctor does not say what restarts indexing').toContain('token-goat worker start')
    expect(result.status, 'a paused queue must not read as healthy').toBe('warn')
  })

  it('reads ok when the cooldown has ended or nothing is queued', () => {
    const dir = tempDir()
    const queuePath = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queuePath), { recursive: true })
    fs.writeFileSync(queuePath, 'a.ts\n')
    fs.writeFileSync(workerCooldownPath(dir), `${JSON.stringify({ reason: 'repeated-rss-handoff', untilMs: Date.now() - 1 })}\n`)
    const result = checkDirtyQueueHealth(dir)
    expect(result.message).not.toContain('indexing paused')
    expect(result.message, 'the healthy queue line names the pending file').toContain('1 file pending')
    expect(result.status).toBe('ok')
  })
})
