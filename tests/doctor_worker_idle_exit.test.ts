/** A worker that retired after its idle time with nothing queued is healthy, not a warning; one that died with an error, or left work queued, still warns. Provenance: FORMAT-DERIVED. The ending line is the one src/worker.ts writes at an idle exit (`worker ending: idle for <ms>ms with nothing queued; pid <n>`), appended through the worker's own log writer; the error line is test-authored. The data directory is a temp dir. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkWorker } from '../src/cli_doctor.js'
import { configEnvDigest } from '../src/config.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { appendWorkerErrorLog, drainHeartbeatPathFor, workerEnvStampPath, workerPidPath } from '../src/worker_lifecycle.js'

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-worker-idle-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const idleEnding = (pid: number): string => `${new Date().toISOString()} worker ending: idle for 1800000ms with nothing queued; pid ${pid}\n`

describe('checkWorker with no worker running', () => {
  it('is ok when the worker retired after its idle time and the queue is empty', () => {
    appendWorkerErrorLog(dir, idleEnding(4242))
    const row = checkWorker(dir)
    expect(row.status).toBe('ok')
    expect(row.message).toContain('idle')
  })

  it('is ok when the queue file exists but holds no path', () => {
    appendWorkerErrorLog(dir, idleEnding(4242))
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(dirtyQueuePathFor(dir), '\n')
    expect(checkWorker(dir).status).toBe('ok')
  })

  it('warns when work is still queued', () => {
    appendWorkerErrorLog(dir, idleEnding(4242))
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(dirtyQueuePathFor(dir), `${path.join(dir, 'a.ts')}\n`)
    const row = checkWorker(dir)
    expect(row.status).toBe('warn')
    expect(row.message).toContain('token-goat worker start')
  })

  it('warns when an error was logged after the idle ending', () => {
    appendWorkerErrorLog(dir, idleEnding(4242))
    appendWorkerErrorLog(dir, `${new Date().toISOString()} worker crashed: out of memory; pid 4343\n`)
    expect(checkWorker(dir).status).toBe('warn')
  })

  it('warns when the worker ended for another reason', () => {
    appendWorkerErrorLog(dir, `${new Date().toISOString()} worker ending: memory handoff at the RSS ceiling; pid 4242; no queued work remains\n`)
    expect(checkWorker(dir).status).toBe('warn')
  })

  it('warns when there is no log at all', () => {
    expect(checkWorker(dir).status).toBe('warn')
  })
})

// Provenance: FORMAT-DERIVED. The record is the JSON src/worker_lifecycle.ts::startDetachedWorker writes beside the pid file (offline flag plus a digest per variable that was set); the pid file and heartbeat are the two files isWorkerRunning reads.
describe('checkWorker with a running worker started under other settings', () => {
  const OFFLINE = 'TOKEN_GOAT_OFFLINE'
  let savedOffline: string | undefined

  function runningWorker(record: unknown): void {
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    fs.mkdirSync(path.dirname(drainHeartbeatPathFor(dir)), { recursive: true })
    fs.writeFileSync(drainHeartbeatPathFor(dir), `${process.pid}\n`)
    if (record !== undefined) fs.writeFileSync(workerEnvStampPath(dir), JSON.stringify(record))
  }

  beforeEach(() => {
    savedOffline = process.env[OFFLINE]
    delete process.env[OFFLINE]
  })
  afterEach(() => {
    if (savedOffline === undefined) delete process.env[OFFLINE]
    else process.env[OFFLINE] = savedOffline
  })

  it('names the variable that differs and not its value', () => {
    runningWorker({ offline: true, vars: { [OFFLINE]: 'abcdef0123456789' } })
    const row = checkWorker(dir)
    expect(row.status).toBe('ok')
    expect(row.message).toContain('running')
    expect(row.message).toContain(OFFLINE)
    expect(row.message).not.toContain('abcdef0123456789')
  })

  it('says only "running" when the settings agree', () => {
    runningWorker({ offline: false, vars: configEnvDigest() })
    expect(checkWorker(dir).message).toBe('running')
  })

  it('says only "running" for a worker with no record, which counts as unknown', () => {
    runningWorker(undefined)
    expect(checkWorker(dir).message).toBe('running')
  })
})
