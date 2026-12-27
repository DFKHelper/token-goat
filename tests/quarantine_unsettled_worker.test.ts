import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { quarantineMalformedDb } from '../src/db_integrity.js'

// HAND-DERIVED: the stop result shape is StopWorkerResult in src/worker_lifecycle.ts; a live pid that proves no lease reads as running=false, unsettled=true, stopped=false, leftRunning=null.
const worker = vi.hoisted(() => ({ running: false, unsettled: false, stop: { stopped: false, leftRunning: null as number | null }, stopCalls: 0, unsettledAfterStop: false, pid: null as number | null }))
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    isWorkerRunning: () => worker.running,
    workerIdentityUnsettled: () => worker.unsettled,
    readPidFile: () => worker.pid,
    stopWorkerDetailed: () => {
      worker.stopCalls += 1
      worker.unsettled = worker.unsettledAfterStop
      return worker.stop
    },
  }
})

let root = ''
let db = ''
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-quarantine-'))
  db = path.join(root, 'index.db')
  fs.writeFileSync(db, 'damaged')
  Object.assign(worker, { running: false, unsettled: false, stop: { stopped: false, leftRunning: null }, stopCalls: 0, unsettledAfterStop: false, pid: null })
})
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

describe('quarantining a damaged database beside a worker that cannot be identified', () => {
  it('refuses with the pid and the stop command when the stop cannot settle it, leaving the file in place', () => {
    Object.assign(worker, { unsettled: true, unsettledAfterStop: true, pid: 424242 })
    const result = quarantineMalformedDb(db, root)
    expect(result.status).toBe('failed')
    const error = result.status === 'failed' ? result.error : ''
    expect(error).toContain('424242')
    expect(error).toContain('token-goat worker stop')
    expect(fs.readFileSync(db, 'utf8')).toBe('damaged')
  })

  it('stops it first and moves the file when the stop settles it', () => {
    Object.assign(worker, { unsettled: true, unsettledAfterStop: false, pid: 424242, stop: { stopped: true, leftRunning: null } })
    const result = quarantineMalformedDb(db, root)
    expect(result.status).toBe('quarantined')
    expect(worker.stopCalls).toBe(1)
    expect(fs.existsSync(db)).toBe(false)
  })

  it('does not stop anything when no worker is running or unsettled', () => {
    const result = quarantineMalformedDb(db, root)
    expect(result.status).toBe('quarantined')
    expect(worker.stopCalls).toBe(0)
  })
})
