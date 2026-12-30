/** An OCR child that exits before it reads its input must give the caller the ordinary failure (null), not an uncaught stream error from the parent's write to the closed pipe. Provenance: HAND-DERIVED. The stand-in is a module whose load ends the child at once, which is what a crashed or missing engine looks like from the parent; the 1 MB input is far past the pipe buffer, so the parent's write is still pending when the child is gone. Node documents that a writable stream emits 'error' for such a write and throws when nothing listens (https://nodejs.org/api/stream.html#event-error_1). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ProcessTree from '../src/process_tree.js'

const spawned: Array<{ child: { stdin: { listenerCount: (e: string) => number } | null }; kill: () => void }> = []

// Wraps the real spawnOwned so the test can reach the child it started and end its tree in `finally`.
vi.mock('../src/process_tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ProcessTree>()
  return {
    ...actual,
    spawnOwned: (...args: Parameters<typeof actual.spawnOwned>) => {
      const owned = actual.spawnOwned(...args)
      spawned.push(owned as unknown as (typeof spawned)[number])
      return owned
    },
  }
})

import { allowNetworkInDescribe } from './helpers/network_opt_out.js'
import { ocrImage, resetOcrStateForTesting, setTesseractEntryForTesting } from '../src/image_ocr.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ocr-early-exit-'))

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

beforeEach(() => {
  resetOcrStateForTesting()
  spawned.length = 0
})

afterEach(() => {
  for (const owned of spawned) {
    try {
      owned.kill()
    } catch {
      // already gone
    }
  }
  resetOcrStateForTesting()
})

describe('ocrImage with a child that exits before reading', () => {
  allowNetworkInDescribe()

  it('returns null and listens for the input pipe failing', async () => {
    const stub = path.join(TMP, 'exits-first.cjs')
    fs.writeFileSync(stub, 'process.exit(3)\n', 'utf8')
    setTesseractEntryForTesting(stub)

    const result = await ocrImage(Buffer.alloc(1024 * 1024, 7))

    expect(result).toBeNull()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.child.stdin?.listenerCount('error')).toBeGreaterThan(0)
  })
})
