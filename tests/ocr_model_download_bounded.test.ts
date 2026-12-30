import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { gzipSync } from 'node:zlib'

import type * as NodeFs from 'node:fs'

import type * as OcrHashes from '../src/ocr_hashes.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// HAND-DERIVED: the model bytes are made up here and their digest is computed from them, so the pinned digest for 'fra' is swapped for it; nothing is read from the module under test.
const FAKE_MODEL = Buffer.from('fake fra language model bytes for the download tests')
const FAKE_SHA = createHash('sha256').update(FAKE_MODEL).digest('hex')

vi.mock('../src/ocr_hashes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof OcrHashes>()
  return {
    ...actual,
    getOcrLangSpec: (lang: string) => (lang === 'fra' ? { ...actual.getOcrLangSpec(lang), sha256: FAKE_SHA } : actual.getOcrLangSpec(lang)),
  }
})

// The real rename still runs; the wrapper only makes the call observable.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return { ...actual, renameSync: vi.fn(actual.renameSync) }
})

import { allowNetworkInDescribe } from './helpers/network_opt_out.js'
import { tokenGoatHome } from '../src/disk_cache.js'
import { ocrImage, ocrTimedOutPart, resetOcrStateForTesting, setOcrDownloadTimeoutForTesting, setOcrTimeoutForTesting, setTesseractEntryForTesting } from '../src/image_ocr.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ocr-dl-'))
const PRIOR_HOME = process.env['TOKEN_GOAT_HOME']
process.env['TOKEN_GOAT_HOME'] = path.join(TMP, 'home')

afterAll(() => {
  if (PRIOR_HOME === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = PRIOR_HOME
  fs.rmSync(TMP, { recursive: true, force: true })
})

const cacheDir = (): string => path.join(tokenGoatHome(), 'ocr-cache')
const fraFile = (): string => path.join(cacheDir(), 'fra.traineddata')

function writeStub(): string {
  const file = path.join(TMP, 'stub.cjs')
  fs.writeFileSync(
    file,
    "module.exports = { createWorker: async () => ({ recognize: async () => ({ data: { text: 'hello', confidence: 90 } }), terminate: async () => {} }) };",
    'utf8',
  )
  return file
}

beforeEach(() => {
  resetOcrStateForTesting()
  setTesseractEntryForTesting(writeStub())
  fs.rmSync(cacheDir(), { recursive: true, force: true })
  vi.mocked(fs.renameSync).mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  setOcrTimeoutForTesting(undefined)
  resetOcrStateForTesting()
})

describe('the language-model download', () => {
  // The fetch is mocked in every row; this only lifts the suite-wide offline default that would decline before the download.
  allowNetworkInDescribe()

  it('gives up at its deadline instead of waiting on a stalled server', async () => {
    setOcrTimeoutForTesting(200)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const result = await ocrImage(Buffer.from('image bytes'), 'fra')
    expect(result).toBeNull()
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
    expect(fs.existsSync(fraFile())).toBe(false)
  }, 4000)

  // Provenance: HAND-DERIVED. The limits are injected values; the expected deadline is the sum the first English run already gets (recognition limit plus download allowance, src/image_ocr.ts budgetMs), so a first non-English download is held to the same one. The stand-in for the child is the stub above and the fetch is mocked, so nothing is downloaded and no clock is read.
  it('gives a first download of a language the recognition limit plus the download allowance', async () => {
    setOcrTimeoutForTesting(200)
    setOcrDownloadTimeoutForTesting(5000)
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(gzipSync(FAKE_MODEL), { status: 200 }))

    await ocrImage(Buffer.from('image bytes'), 'fra')

    expect(timeoutSpy.mock.calls.map((c) => c[0])).toEqual([5200])
  })

  it('names the download as the part that ran out when its deadline fires', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))

    const result = await ocrImage(Buffer.from('image bytes'), 'fra')

    expect(result).toBeNull()
    expect(ocrTimedOutPart()).toBe('download')
  })

  it('does not name the download for a refused download that did not time out', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 503 }))

    const result = await ocrImage(Buffer.from('image bytes'), 'fra')

    expect(result).toBeNull()
    expect(ocrTimedOutPart()).toBeNull()
  })

  it('writes a temp file beside the model and renames it in, leaving no temp file behind', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(gzipSync(FAKE_MODEL), { status: 200 }))
    const result = await ocrImage(Buffer.from('image bytes'), 'fra')
    expect(result).not.toBeNull()
    const calls = vi.mocked(fs.renameSync).mock.calls.filter((c) => String(c[1]) === fraFile())
    expect(calls).toHaveLength(1)
    const from = String(calls[0]?.[0])
    expect(from).not.toBe(fraFile())
    expect(path.dirname(from)).toBe(cacheDir())
    expect(fs.readFileSync(fraFile()).equals(FAKE_MODEL)).toBe(true)
    expect(fs.readdirSync(cacheDir()).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  it('does not trust a half-written model an older version left: it refuses once, removes it, and the next call downloads it whole', async () => {
    fs.mkdirSync(cacheDir(), { recursive: true })
    fs.writeFileSync(fraFile(), FAKE_MODEL.subarray(0, 10))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(gzipSync(FAKE_MODEL), { status: 200 }))
    expect(await ocrImage(Buffer.from('image bytes'), 'fra')).toBeNull()
    expect(fs.existsSync(fraFile())).toBe(false)
    resetOcrStateForTesting()
    setTesseractEntryForTesting(writeStub())
    expect(await ocrImage(Buffer.from('image bytes'), 'fra')).not.toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(fraFile()).equals(FAKE_MODEL)).toBe(true)
  })
})
