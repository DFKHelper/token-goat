/** A file the worker failed to INDEX must get another attempt, exactly as one it failed to READ does. `drainOnce` claims the dirty queue by renaming it to `.draining`, processes the batch, then deletes the claimed file. So a path is durably removed from the queue the moment its batch is processed, and whatever `processDirtyBatch` decides is the path's last chance. It already handles the read half correctly: `fingerprintFile` returning null logs a transient failure and requeues. The index half did not. `makeIndexer` catches everything, logs it, and returns the INDEX_FAILED sentinel, and `processDirtyBatch` used that only to skip the tally -- so a file whose write lost a SQLITE_BUSY race, or whose read inside indexFileSync hit a lock the earlier fingerprint had missed, was dropped from the queue for good. Its symbols then stay stale until something edits it again, and nothing says so: the index is silently wrong rather than visibly behind. The retry accounting had to move for this to be safe. `clearRetryCount` ran as soon as the fingerprint succeeded, on the reasoning that a successful read is progress. It is not progress if the index that follows it fails: clearing there and requeuing here would reset the budget every cycle and hammer a permanently unparseable file forever. The counter now clears only once the path is actually current, which is why the give-up case below is part of this file rather than a separate concern. Provenance: CAPTURE for the mechanism, HAND-DERIVED for the counts. The failure is injected by making the real `indexFileSync` throw, so the path under test is the production one: real `makeIndexer`, real catch, real sentinel, real `drainOnce` queue claim and deletion against real files on disk. Nothing here asserts on the sentinel itself (it is module-private) -- only on what a reader can observe: which paths are on the queue afterwards, what the error log says, and whether the file ever gets indexed. The cycle counts are chosen from MAX_TRANSIENT_RETRIES = 5, read from src/worker.ts. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadConfig } from '../src/config.js'
import { closeDb, getDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import * as parserModule from '../src/parser.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { getDirtyPathsFor } from '../src/dirty_queue.js'

vi.mock('../src/config.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), loadConfig: vi.fn() }))

let DIR: string

function writeQueue(dir: string, lines: string[]): void {
  const qp = path.join(dir, 'queue', 'dirty.txt')
  fs.mkdirSync(path.dirname(qp), { recursive: true })
  fs.writeFileSync(qp, lines.map((l) => `${l}\n`).join(''))
}

function errorLog(dir: string): string {
  try {
    return fs.readFileSync(path.join(dir, 'worker-errors.log'), 'utf8')
  } catch {
    return ''
  }
}

/** getDirtyPathsFor returns whatever spelling the queue holds; compare normalized so a backslash/forward-slash difference cannot pass or fail this for the wrong reason. */
function queuedNormalized(dir: string): string[] {
  return getDirtyPathsFor(dir).map((p) => normalizePath(p))
}

beforeEach(() => {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-idxfail-'))
  vi.mocked(loadConfig).mockReturnValue({
    worker: { blocked_roots: [] },
    indexing: { skip_dirs: [], skip_files: [], large_file_skip_kb: 1048576, large_file_symbol_only_kb: 1048576 },
  } as unknown as ReturnType<typeof loadConfig>)
})

afterEach(() => {
  vi.restoreAllMocks()
  closeDb(path.join(DIR, 'global.db'))
  fs.rmSync(DIR, { recursive: true, force: true })
})

describe('a path whose indexing failed is retried, not dropped', () => {
  it.each([false, true])('retries a failed deletion with a bounded budget (permanent: %s)', async (permanent) => {
    const target = normalizePath(path.join(DIR, 'deleted.ts'))
    fs.writeFileSync(target, 'export function deletedSymbol() { return 1 }\n')
    writeQueue(DIR, [target])
    expect(drainOnce(DIR)).toBe(1)
    await pendingEmbeddings()
    const db = getDb(path.join(DIR, 'global.db'))
    const symbols = () => db.prepare("SELECT name FROM symbols WHERE name = 'deletedSymbol'").all()
    expect(symbols()).toEqual([{ name: 'deletedSymbol' }])
    fs.unlinkSync(target)
    // Fail inside the real deletion transaction, without replacing the default remover.
    db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON symbols BEGIN SELECT RAISE(ABORT, 'delete unavailable'); END")
    const healthy = normalizePath(path.join(DIR, 'healthy.ts'))
    fs.writeFileSync(healthy, 'export function healthySymbol() { return 2 }\n')
    writeQueue(DIR, [target, healthy])
    expect(drainOnce(DIR)).toBe(1)
    await pendingEmbeddings()
    expect(db.prepare("SELECT name FROM symbols WHERE name = 'healthySymbol'").all()).toHaveLength(1)
    expect(queuedNormalized(DIR)).toEqual([normalizePath(target)])
    expect(symbols()).toHaveLength(1)
    expect(errorLog(DIR)).toContain('removeFileFromIndex failed')
    if (permanent) {
      for (let cycle = 0; cycle < 6; cycle++) drainOnce(DIR)
      expect(queuedNormalized(DIR)).toEqual([])
      expect(errorLog(DIR).match(/giving up on/g)).toHaveLength(1)
      expect(symbols()).toHaveLength(1)
    } else {
      db.exec('DROP TRIGGER fail_delete')
      // The retried deletion is the only work in the cycle and counts as one (61aad989f).
      expect(drainOnce(DIR)).toBe(1)
      expect(queuedNormalized(DIR)).toEqual([])
      expect(symbols()).toEqual([])
      expect(db.prepare('SELECT path FROM files WHERE path = ?').all(target)).toEqual([])
    }
  })

  it('requeues a readable file whose index attempt threw', () => {
    const target = path.join(DIR, 'busy.ts')
    fs.writeFileSync(target, 'export const x = 1\n')
    writeQueue(DIR, [target])
    // Thrown from inside indexFileSync so the real makeIndexer catch is what handles it -- the shape a SQLITE_BUSY on the index write, or a lock the earlier fingerprint read did not hit, actually arrives in.
    vi.spyOn(parserModule, 'indexFileSync').mockImplementation(() => {
      throw new Error('EBUSY: resource busy or locked')
    })

    drainOnce(DIR)

    // The drain claimed and deleted the queue file, so if the path is not back here it is gone for good.
    expect(queuedNormalized(DIR), 'the failed path was dropped from the dirty queue entirely').toContain(normalizePath(target))
    expect(errorLog(DIR)).toContain('busy.ts')
  })

  // Provenance: HAND-DERIVED. drainOnce deletes a recovered `.draining` file before it appends that cycle's deferred requeues to the live queue, so a crash in between (here, stage (b)'s batch throwing, the shape a kill mid-batch leaves on disk) used to lose the requeued path for good.
  it('keeps a deferred requeue on disk when the cycle dies before reaching the live queue', () => {
    const requeued = path.join(DIR, 'requeued.ts')
    fs.writeFileSync(requeued, 'export function requeuedSymbol() { return 1 }\n')
    const crashing = path.join(DIR, 'crashing.ts')
    fs.writeFileSync(crashing, 'export function crashingSymbol() { return 2 }\n')
    const queueDir = path.join(DIR, 'queue')
    fs.mkdirSync(queueDir, { recursive: true })
    fs.writeFileSync(path.join(queueDir, 'dirty.txt.draining'), `${requeued}\n`)
    writeQueue(DIR, [crashing])
    const realConfig = vi.mocked(loadConfig)()
    const real = parserModule.indexFileSync
    vi.spyOn(parserModule, 'indexFileSync').mockImplementationOnce(() => {
      // The stage (a) index fails transiently, and the next batch to start, stage (b)'s, dies.
      vi.mocked(loadConfig).mockImplementation(() => {
        throw new Error('simulated crash')
      })
      throw new Error('EBUSY: resource busy or locked')
    })

    expect(() => drainOnce(DIR)).toThrow('simulated crash')

    const sidecars = fs.readdirSync(queueDir).filter((n) => n.startsWith('dirty.txt.draining.alt-requeue-'))
    expect(sidecars).toHaveLength(1)
    expect(fs.readFileSync(path.join(queueDir, sidecars[0]!), 'utf8').trim()).toBe(requeued)

    vi.mocked(loadConfig).mockReturnValue(realConfig)
    vi.mocked(parserModule.indexFileSync).mockImplementation(real)
    drainOnce(DIR)

    const db = getDb(path.join(DIR, 'global.db'))
    expect(db.prepare("SELECT name FROM symbols WHERE name IN ('requeuedSymbol', 'crashingSymbol') ORDER BY name").all()).toEqual([{ name: 'crashingSymbol' }, { name: 'requeuedSymbol' }])
    expect(fs.readdirSync(queueDir).filter((n) => n.includes('.draining'))).toEqual([])
  })

  it('leaves no requeue sidecar behind once a cycle completes', () => {
    const target = path.join(DIR, 'busy.ts')
    fs.writeFileSync(target, 'export const x = 1\n')
    writeQueue(DIR, [target])
    vi.spyOn(parserModule, 'indexFileSync').mockImplementation(() => {
      throw new Error('EBUSY: resource busy or locked')
    })

    drainOnce(DIR)

    expect(queuedNormalized(DIR)).toEqual([normalizePath(target)])
    expect(fs.readdirSync(path.join(DIR, 'queue')).filter((n) => n.includes('.draining'))).toEqual([])
  })

  it('indexes the file on the next cycle once the failure clears, which is the point of requeuing it', () => {
    const target = path.join(DIR, 'transient.ts')
    fs.writeFileSync(target, 'export const y = 2\n')
    writeQueue(DIR, [target])
    const real = parserModule.indexFileSync
    let calls = 0
    const spy = vi.spyOn(parserModule, 'indexFileSync').mockImplementation((filePath: string, dbPath?: string, preRead?: Parameters<typeof real>[2]) => {
      calls += 1
      if (calls === 1) throw new Error('EBUSY: resource busy or locked')
      return real(filePath, dbPath, preRead)
    })

    drainOnce(DIR)
    drainOnce(DIR)

    expect(spy.mock.calls.length, 'the second cycle never retried the file').toBeGreaterThanOrEqual(2)
    // Recovered: nothing left owing, so the index is current rather than quietly behind.
    expect(queuedNormalized(DIR)).toEqual([])
  })

  it('gives up on a file that fails every time, instead of requeuing it forever', () => {
    const doomed = path.join(DIR, 'doomed.ts')
    fs.writeFileSync(doomed, 'export const z = 3\n')
    const healthy = path.join(DIR, 'fine.ts')
    fs.writeFileSync(healthy, 'export const w = 4\n')
    writeQueue(DIR, [doomed, healthy])
    const real = parserModule.indexFileSync
    vi.spyOn(parserModule, 'indexFileSync').mockImplementation((filePath: string, dbPath?: string, preRead?: Parameters<typeof real>[2]) => {
      if (normalizePath(filePath) === normalizePath(doomed)) throw new Error('unparseable, and it always will be')
      return real(filePath, dbPath, preRead)
    })

    // Comfortably more cycles than MAX_TRANSIENT_RETRIES, so a budget that resets each cycle shows up here as a queue that never empties.
    for (let cycle = 0; cycle < 12; cycle++) drainOnce(DIR)

    expect(queuedNormalized(DIR), 'the doomed path is still being requeued after 12 cycles, so its retry budget is resetting').toEqual([])
    const giveUp = errorLog(DIR)
      .split('\n')
      .filter((l) => l.includes('giving up on') && l.includes('doomed.ts'))
    // Exactly one, not one per cycle: the give-up notice is throttled the same way the read-failure one is.
    expect(giveUp.length).toBe(1)
  })
})
