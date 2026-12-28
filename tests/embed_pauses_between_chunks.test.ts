/** A file with many chunks gives the event loop and the processor budget a turn before every model call when the worker embeds it, saves nothing when it is refused partway, and embeds the same as before for every other caller. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { type CpuClock, DutyCycleThrottle } from '../src/duty_cycle.js'
import { type Chunk, DEFAULT_DIM, EmbedPausedError, embedTexts, setPipelineFnForTesting, upsertChunks } from '../src/embeddings.js'
import { fingerprintFile } from '../src/fingerprint.js'
import { indexFileSync } from '../src/parser.js'
import { clearModuleCaches } from '../src/reset.js'
import { abandonQueuedEmbeds, describeRunningEmbeds, embedLogLabel, installDaemonCpuThrottle, makeIndexer, pendingEmbeddings } from '../src/worker.js'

// PROVENANCE: HAND-DERIVED. Three hundred one-line exported functions cut into more chunks than any assertion below counts; the fake model answers at once, so only the pause can let anything else run between its calls.
const SOURCE = Array.from({ length: 300 }, (_, i) => `export function pausedFn${i}(): number { return ${i} }`).join('\n') + '\n'

let DIR: string
let dbPath: string
let filePath: string
let prevEmbeddingsEnv: string | undefined
let modelCalls: number
let onModelCall: (calls: number) => void

function fakeModel(): unknown {
  return async () =>
    async (text: string) => {
      modelCalls += 1
      onModelCall(modelCalls)
      return { data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700) }
    }
}

function manualClock(): CpuClock & { wall: number; cpu: number } {
  const clock = { wall: 0, cpu: 0, wallMs: () => clock.wall, cpuMs: () => clock.cpu }
  return clock
}

function chunkRows(): number {
  return getDb(dbPath).prepare('SELECT COUNT(*) FROM chunks').pluck().get() as number
}

function embedShaOfFile(): string | null {
  return (getDb(dbPath).prepare('SELECT embed_sha FROM files').pluck().get() as string | null | undefined) ?? null
}

beforeEach(() => {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-embed-pause-'))
  dbPath = path.join(DIR, 'global.db')
  filePath = path.join(DIR, 'big.ts')
  fs.writeFileSync(filePath, SOURCE)
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  modelCalls = 0
  onModelCall = () => undefined
  clearModuleCaches()
  setPipelineFnForTesting(fakeModel() as never)
})

afterEach(() => {
  vi.useRealTimers()
  setPipelineFnForTesting(null)
  clearModuleCaches()
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  closeAllDbs()
  fs.rmSync(DIR, { recursive: true, force: true })
})

describe('embedTexts pause', () => {
  it('lets an event queued before the embed run before its last model call, asking the pause once per call', async () => {
    const texts = Array.from({ length: 12 }, (_, i) => `text number ${i}`)
    let eventAtCall = -1
    setImmediate(() => {
      eventAtCall = modelCalls
    })
    let pauseAsks = 0
    await embedTexts(texts, undefined, async () => {
      pauseAsks += 1
      return true
    })
    expect(modelCalls).toBe(texts.length)
    expect(pauseAsks, 'the pause was not asked exactly once before each model call').toBe(texts.length)
    expect(eventAtCall, 'the event ran only after the last model call').toBeLessThan(texts.length)
  })

  it('embeds with no pause as before, without a turn for the event loop', async () => {
    const texts = Array.from({ length: 12 }, (_, i) => `text number ${i}`)
    let eventAtCall = -1
    setImmediate(() => {
      eventAtCall = modelCalls
    })
    await embedTexts(texts)
    expect(modelCalls).toBe(texts.length)
    expect(eventAtCall).toBe(-1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(eventAtCall).toBe(texts.length)
  })

  it('ends with an EmbedPausedError when the pause refuses, spending no more model calls', async () => {
    let asks = 0
    const attempt = embedTexts(['a one', 'a two', 'a three', 'a four', 'a five'], undefined, async () => ++asks < 3)
    await expect(attempt).rejects.toBeInstanceOf(EmbedPausedError)
    expect(modelCalls).toBe(2)
  })
})

describe('upsertChunks with a pause', () => {
  const handChunks = (suffix: string): Chunk[] =>
    Array.from({ length: 12 }, (_, i) => ({ filePath, startLine: i + 1, endLine: i + 1, text: `export function pausedChunk${i}${suffix}(): number { return ${i} }`, kind: 'function' }))

  it('writes no rows and leaves the earlier ones when the pause refuses in the middle', async () => {
    const db = getDb(dbPath)
    expect(await upsertChunks(db, handChunks(''))).toBe('embedded')
    const before = chunkRows()
    expect(before).toBe(12)
    const callsBefore = modelCalls
    let asks = 0
    const outcome = await upsertChunks(db, handChunks('Edited'), undefined, async () => {
      expect(db.inTransaction, 'the pause ran while a write transaction was open').toBe(false)
      return ++asks < 4
    })
    expect(outcome, 'a refused embed must report that nothing was written').toBe('stale')
    expect(modelCalls - callsBefore).toBe(3)
    expect(chunkRows(), 'a refused embed changed the stored chunks').toBe(before)
    expect(db.prepare('SELECT COUNT(*) FROM chunks WHERE text LIKE ?').pluck().get('%Edited%'), 'a refused embed left new rows').toBe(0)
  })

  it('writes every chunk when the pause always allows', async () => {
    const db = getDb(dbPath)
    expect(await upsertChunks(db, handChunks(''), undefined, async () => true)).toBe('embedded')
    expect(chunkRows()).toBe(12)
  })
})

describe('embedLogLabel', () => {
  it('gives the path inside the project, forward-slashed, and the bare name for one outside it', () => {
    expect(embedLogLabel(path.join(DIR, 'src', 'deep', 'a.ts'), DIR)).toBe('src/deep/a.ts')
    expect(embedLogLabel(path.join(DIR, 'a.ts'), path.join(DIR, 'elsewhere'))).toBe('a.ts')
  })

  it('cannot carry a line break or control character into a log line, and is capped', () => {
    const hostile = embedLogLabel(path.join(DIR, 'x\nFAKE log line\r\u0000y.ts'), DIR)
    expect([...hostile].some((ch) => ch.charCodeAt(0) < 0x20), 'a control character reached the label').toBe(false)
    expect(embedLogLabel(path.join(DIR, `${'n'.repeat(300)}.ts`), DIR).length).toBeLessThanOrEqual(120)
  })
})

describe('worker embed of a large file', () => {
  /** Real event-loop turns, which the faked timers leave alone; the embed yields through them between model calls. */
  async function turns(count: number): Promise<void> {
    for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve))
  }

  /** Waits, by turns and never by the clock, until the embed has made its third model call and is waiting out the budget on a timer. */
  async function untilResting(): Promise<void> {
    for (let i = 0; i < 20_000 && !(modelCalls >= 3 && vi.getTimerCount() > 0); i++) await turns(1)
    expect(modelCalls, 'the embed never reached its third model call').toBeGreaterThanOrEqual(3)
  }

  function dispatchDaemonEmbed(): void {
    indexFileSync(filePath, dbPath)
    const sha = fingerprintFile(filePath)
    expect(sha, 'fingerprintFile could not hash the fixture').not.toBeNull()
    makeIndexer(dbPath)(filePath, sha as string)
  }

  it('rests in the middle of the file when the budget runs out, then finishes the same file once it refills', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = manualClock()
    installDaemonCpuThrottle(new DutyCycleThrottle(0.7, clock))
    onModelCall = (calls) => {
      if (calls === 3) clock.cpu += 10_000
    }
    dispatchDaemonEmbed()
    await untilResting()
    await vi.advanceTimersByTimeAsync(700)
    await turns(20)
    expect(modelCalls, 'the embed kept running after the budget ran out in the middle of the file').toBe(3)
    expect(chunkRows(), 'a resting embed had already written rows').toBe(0)

    clock.wall += 600_000
    await vi.advanceTimersByTimeAsync(300)
    await pendingEmbeddings()
    expect(modelCalls, 'the embed did not carry on after the budget refilled').toBeGreaterThan(3)
    expect(chunkRows(), 'the whole file was not embedded').toBe(modelCalls)
    expect(embedShaOfFile(), 'the finished file was not stamped').toBe(fingerprintFile(filePath))
  })

  it('is named in the retirement note while it rests mid-file, and not once it has ended', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = manualClock()
    installDaemonCpuThrottle(new DutyCycleThrottle(0.7, clock))
    onModelCall = (calls) => {
      if (calls === 3) clock.cpu += 10_000
    }
    expect(describeRunningEmbeds()).toBe('0 embeds in progress')
    dispatchDaemonEmbed()
    await untilResting()
    expect(describeRunningEmbeds()).toBe('1 embed in progress: big.ts')
    abandonQueuedEmbeds()
    await vi.advanceTimersByTimeAsync(0)
    await pendingEmbeddings()
    expect(describeRunningEmbeds()).toBe('0 embeds in progress')
  })

  it('leaves the file owed, with no rows, when the daemon abandons its queue in the middle of it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = manualClock()
    installDaemonCpuThrottle(new DutyCycleThrottle(0.7, clock))
    onModelCall = (calls) => {
      if (calls === 3) clock.cpu += 10_000
    }
    dispatchDaemonEmbed()
    await untilResting()
    await turns(20)
    expect(modelCalls).toBe(3)

    let settled = false
    const pending = pendingEmbeddings().then(() => {
      settled = true
    })
    abandonQueuedEmbeds()
    await vi.advanceTimersByTimeAsync(0)
    await pending
    expect(settled, 'the abandoned embed kept holding its slot').toBe(true)
    expect(modelCalls, 'the abandoned embed went on calling the model').toBe(3)
    expect(chunkRows()).toBe(0)
    expect(embedShaOfFile(), 'an abandoned embed was stamped as done').toBeNull()
  })
})
