/** zip-list stops at MAX_ZIP_LISTED_ENTRIES entries and says so. Provenance: HAND-DERIVED. The archive is built here with fflate's zipSync as MAX_ZIP_LISTED_ENTRIES + 1 empty files named e00000.. so the expected counts follow from the constant alone; a second archive holds exactly the cap, the near miss that must not be reported as cut. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listZipEntries, listZipEntriesCapped } from '../src/archive_query.js'
import { runZipList } from '../src/read_inspect.js'
import { MAX_ZIP_LISTED_ENTRIES } from '../src/zip_bounds.js'

function buildZip(count: number): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  for (let i = 0; i < count; i++) files[`e${String(i).padStart(5, '0')}`] = new Uint8Array(0)
  return zipSync(files)
}

let dir: string
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-zipcap-')))
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})

describe('zip listing entry cap', () => {
  it('lists at most the cap from an archive holding one more', async () => {
    const entries = await listZipEntries(buildZip(MAX_ZIP_LISTED_ENTRIES + 1))
    expect(entries).toHaveLength(MAX_ZIP_LISTED_ENTRIES)
  })

  it('reports the cut, and does not report one for an archive of exactly the cap', async () => {
    expect((await listZipEntriesCapped(buildZip(MAX_ZIP_LISTED_ENTRIES + 1))).truncated).toBe(true)
    const exact = await listZipEntriesCapped(buildZip(MAX_ZIP_LISTED_ENTRIES))
    expect(exact.truncated).toBe(false)
    expect(exact.entries).toHaveLength(MAX_ZIP_LISTED_ENTRIES)
  })

  it('prints the one-line cut note above a text listing and none for a full-size archive', async () => {
    const big = path.join(dir, 'big.zip')
    const exact = path.join(dir, 'exact.zip')
    fs.writeFileSync(big, buildZip(MAX_ZIP_LISTED_ENTRIES + 1))
    fs.writeFileSync(exact, buildZip(MAX_ZIP_LISTED_ENTRIES))
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })
    expect(await runZipList({ file: big })).toBe(0)
    const cutText = out.join('')
    out.length = 0
    expect(await runZipList({ file: exact })).toBe(0)
    const fullText = out.join('')
    expect(cutText).toContain(`listing stopped at ${MAX_ZIP_LISTED_ENTRIES} entries`)
    expect(fullText).not.toContain('listing stopped')
  })

  it('keeps --json a plain array and puts the note on stderr', async () => {
    const big = path.join(dir, 'big.zip')
    fs.writeFileSync(big, buildZip(MAX_ZIP_LISTED_ENTRIES + 1))
    const out: string[] = []
    const err: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      err.push(String(chunk))
      return true
    })
    expect(await runZipList({ file: big, json: true })).toBe(0)
    const parsed: unknown = JSON.parse(out.join(''))
    expect(Array.isArray(parsed) ? parsed.length : -1).toBe(MAX_ZIP_LISTED_ENTRIES)
    expect(err.join('')).toContain(`listing stopped at ${MAX_ZIP_LISTED_ENTRIES} entries`)
  })
})
