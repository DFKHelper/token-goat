/** Error log cap and repeat folding. Provenance: FORMAT-DERIVED line shape; HAND-DERIVED cap and fold. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cleanupWorkerStateFiles } from '../src/worker.js'
import { appendWorkerErrorLog, rotateWorkerErrorLog, WORKER_ERROR_LOG_MAX_BYTES, workerErrorLogPath } from '../src/worker_lifecycle.js'

const MB = 1024 * 1024
// The documented cap, pinned as a literal so the export is checked against it rather than trusted.
const CAP = 5 * MB
const STAMP = '2026-09-08T00:00:00.000Z'
const LABEL = 'indexing failed for /repo/a.ts: nope'
const later = (second: number): string => `2026-09-08T00:00:${String(second).padStart(2, '0')}.000Z`

describe('worker error log cap', () => {
  let dir = ''
  let logPath = ''

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-error-cap-'))
    logPath = workerErrorLogPath(dir)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('is the documented 5 MiB cap', () => {
    expect(WORKER_ERROR_LOG_MAX_BYTES).toBe(CAP)
  })

  it('keeps the log at or under the cap after every append of a large entry', () => {
    const big = 'x'.repeat(2 * MB)
    for (let i = 0; i < 6; i++) {
      appendWorkerErrorLog(dir, `${STAMP} indexing failed for /repo/f${i}.ts: ${big}`)
      expect(fs.statSync(logPath).size).toBeLessThanOrEqual(CAP)
    }
    expect(fs.readFileSync(logPath, 'utf8')).toContain('rotated')
  })

  it('clips a single entry larger than the cap so one write cannot exceed it', () => {
    appendWorkerErrorLog(dir, `${STAMP} indexing failed for /repo/huge.ts: ${'y'.repeat(CAP + MB)}`)
    const content = fs.readFileSync(logPath, 'utf8')
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(CAP)
    expect(content.split('\n').filter((l) => l !== '')).toHaveLength(1)
  })

  it('rotates before a write that would cross the cap, and the new entry survives', () => {
    fs.writeFileSync(logPath, 'z'.repeat(CAP - 10))
    appendWorkerErrorLog(dir, `${STAMP} ${LABEL}`)
    const content = fs.readFileSync(logPath, 'utf8')
    expect(content).toContain('rotated')
    expect(content).toContain(`${STAMP} ${LABEL}\n`)
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(CAP)
  })

  it('keeps the newest half of an oversized log, from a whole line, behind one rotation marker', () => {
    // Provenance: HAND-DERIVED. Numbered lines are written here; the kept range is computed from the cap, not from the trim code.
    const lines: string[] = []
    for (let size = 0, n = 0; size < CAP + MB; n++) {
      const line = `${STAMP} indexing failed for /repo/f${n}.ts: nope`
      lines.push(line)
      size += Buffer.byteLength(line) + 1
    }
    fs.writeFileSync(logPath, lines.join('\n') + '\n')
    rotateWorkerErrorLog(logPath)
    const kept = fs.readFileSync(logPath, 'utf8').split('\n').filter((l) => l !== '')
    expect(kept[0]).toContain('rotated')
    expect(kept.slice(1)).toEqual(lines.slice(lines.length - (kept.length - 1)))
    expect(kept.length).toBeGreaterThan(1000)
    expect(fs.statSync(logPath).size).toBeLessThanOrEqual(CAP / 2)
    expect(fs.statSync(logPath).size).toBeGreaterThan(CAP / 2 - 4096)
  })

  it('leaves an oversized log at or under the cap when the periodic sweep runs', () => {
    fs.writeFileSync(logPath, 'x'.repeat(6 * MB))
    cleanupWorkerStateFiles(dir)
    expect(fs.statSync(logPath).size).toBeLessThanOrEqual(CAP)
  })
})

describe('repeated identical consecutive lines', () => {
  let dir = ''
  let logPath = ''

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-error-fold-'))
    logPath = workerErrorLogPath(dir)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('collapse into one line that carries the count', () => {
    appendWorkerErrorLog(dir, `${STAMP} ${LABEL}`)
    appendWorkerErrorLog(dir, `${later(1)} ${LABEL}`)
    appendWorkerErrorLog(dir, `${later(2)} ${LABEL}`)
    expect(fs.readFileSync(logPath, 'utf8')).toBe(`${STAMP} ${LABEL} (repeated 3 times)\n`)
  })

  it('start a new entry after a different line, and the earlier run keeps its count', () => {
    appendWorkerErrorLog(dir, `${STAMP} ${LABEL}`)
    appendWorkerErrorLog(dir, `${later(1)} ${LABEL}`)
    appendWorkerErrorLog(dir, `${later(2)} another failure`)
    appendWorkerErrorLog(dir, `${later(3)} ${LABEL}`)
    expect(fs.readFileSync(logPath, 'utf8')).toBe(
      `${STAMP} ${LABEL} (repeated 2 times)\n${later(2)} another failure\n${later(3)} ${LABEL}\n`,
    )
  })

  it('do not fold into a tail another writer appended to', () => {
    appendWorkerErrorLog(dir, `${STAMP} ${LABEL}`)
    fs.appendFileSync(logPath, 'someone else wrote this\n')
    appendWorkerErrorLog(dir, `${later(1)} ${LABEL}`)
    expect(fs.readFileSync(logPath, 'utf8')).toBe(`${STAMP} ${LABEL}\nsomeone else wrote this\n${later(1)} ${LABEL}\n`)
  })

  it('rotate rather than fold when the folded entry would cross the cap', () => {
    const first = `${STAMP} ${LABEL}\n`
    fs.writeFileSync(logPath, 'z'.repeat(CAP - Buffer.byteLength(first) - 5))
    appendWorkerErrorLog(dir, `${STAMP} ${LABEL}`)
    appendWorkerErrorLog(dir, `${later(1)} ${LABEL}`)
    const content = fs.readFileSync(logPath, 'utf8')
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(CAP)
    expect(content).toContain('rotated')
    expect(content.endsWith(`${later(1)} ${LABEL}\n`)).toBe(true)
    expect(content).not.toContain('(repeated')
  })

  it('fold 500 identical lines into one counted line', () => {
    for (let i = 0; i < 500; i++) appendWorkerErrorLog(dir, `${later(i % 60)} ${LABEL}`)
    expect(fs.readFileSync(logPath, 'utf8')).toBe(`${STAMP} ${LABEL} (repeated 500 times)\n`)
  })

  it('fold 1000 identical git-timeout requeues into one counted line', () => {
    const outcome = 'git did not answer in time, continuing next cycle'
    for (let i = 0; i < 1000; i++) {
      appendWorkerErrorLog(dir, `${later(i % 60)} reconcile request for /repo: ${outcome}`)
    }
    const head = `${STAMP} reconcile request for /repo: ${outcome}`
    expect(fs.readFileSync(logPath, 'utf8')).toBe(`${head} (repeated 1000 times)\n`)
  })
})
