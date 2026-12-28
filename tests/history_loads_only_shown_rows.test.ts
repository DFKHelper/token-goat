/** history and bash-history must open only the cached files they need for the rows they print, never every stored file. Provenance: HAND-DERIVED. Each fixture is built here with a known file time per entry, and the bound follows from the walk order (newest file first, a pointer costs one extra load). Loads are counted on fs.readFileSync of the blob folder, never timed. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BASH_OUTPUT_SUBDIR } from '../src/bash_output_cache.js'
import { cmdBashHistory } from '../src/cache_session_commands.js'
import { cmdHistory } from '../src/config_commands.js'
import { blobPath, storeBlob } from '../src/disk_cache.js'
import { WEB_OUTPUT_SUBDIR } from '../src/web_cache.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// vi.mock is hoisted: wrap readFileSync for every importer of node:fs, namespace and default alike, and count the blob files read.
const loadCount = vi.hoisted(() => ({ n: 0, home: '' }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const counted = ((p: unknown, ...rest: unknown[]) => {
    if (typeof p === 'string' && loadCount.home !== '' && p.startsWith(loadCount.home) && p.endsWith('.json')) loadCount.n++
    return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof actual.readFileSync
  return { ...actual, readFileSync: counted, default: { ...actual, readFileSync: counted } }
})

// An hour back, so the age sweep a later store runs never takes the older fixtures.
const BASE = Date.now() - 3_600_000

let home: string
let savedHome: string | undefined
let out: string[]
let err: string[]
let spyOut: WriteSpy
let spyErr: WriteSpy

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-history-loads-'))
  savedHome = process.env['TOKEN_GOAT_HOME']
  process.env['TOKEN_GOAT_HOME'] = home
  loadCount.home = home
  out = []
  err = []
  spyOut = spyOnWrite(process.stdout, out)
  spyErr = spyOnWrite(process.stderr, err)
})

afterEach(() => {
  spyOut.mockRestore()
  spyErr.mockRestore()
  vi.restoreAllMocks()
  if (savedHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = savedHome
  fs.rmSync(home, { recursive: true, force: true })
})

/** File time `n` seconds after a fixed start, so every entry has its own place in the order. */
function stamp(sub: string, id: string, n: number): void {
  const when = new Date(BASE + n * 1000)
  fs.utimesSync(blobPath(sub, id)!, when, when)
}

function putBash(n: number, withPointer: boolean): void {
  const id = `b${String(n).padStart(3, '0')}`
  storeBlob(BASH_OUTPUT_SUBDIR, id, { id, command: `echo ${n}`, output: 'x', exitCode: 0, storedAt: BASE + n * 1000, sizeBytes: 1 })
  stamp(BASH_OUTPUT_SUBDIR, id, n)
  if (withPointer) {
    storeBlob(BASH_OUTPUT_SUBDIR, `p${String(n).padStart(3, '0')}`, { latestId: id })
    stamp(BASH_OUTPUT_SUBDIR, `p${String(n).padStart(3, '0')}`, n)
  }
}

function putWeb(n: number): void {
  const id = `w${String(n).padStart(3, '0')}`
  storeBlob(WEB_OUTPUT_SUBDIR, id, { url: `https://example.com/${n}`, content: 'x' })
  stamp(WEB_OUTPUT_SUBDIR, id, n)
}

/** Counts reads of blob files only, so the test's own reads and the config file do not count. */
function countBlobLoads(): () => number {
  loadCount.n = 0
  return () => loadCount.n
}

const rowsOf = (): Array<Record<string, unknown>> => JSON.parse(out.join('')) as Array<Record<string, unknown>>

describe('bash-history loads only the rows it shows', () => {
  it('opens a few files for 3 rows out of 40 entries that each have a pointer', () => {
    for (let n = 1; n <= 40; n++) putBash(n, true)
    const loads = countBlobLoads()
    cmdBashHistory({ limit: '3', json: true })
    expect(rowsOf().map((r) => r['command'])).toEqual(['echo 40', 'echo 39', 'echo 38'])
    // 3 shown + 1 more to know a remainder exists = 4 entries, each possibly after its pointer.
    expect(loads()).toBeLessThanOrEqual(8)
  })

  it('still finds older rows when the newest files are pointers with no body', () => {
    for (let n = 1; n <= 5; n++) putBash(n, false)
    for (let n = 6; n <= 8; n++) {
      storeBlob(BASH_OUTPUT_SUBDIR, `orphan${n}`, { latestId: 'gone' })
      stamp(BASH_OUTPUT_SUBDIR, `orphan${n}`, n)
    }
    cmdBashHistory({ limit: '3', json: true })
    expect(rowsOf().map((r) => r['command'])).toEqual(['echo 5', 'echo 4', 'echo 3'])
  })

  it('says more rows exist only when they do', () => {
    for (let n = 1; n <= 4; n++) putBash(n, true)
    cmdBashHistory({ limit: '3', json: true })
    expect(err.join('')).toMatch(/raise --limit/)
    out.length = 0
    err.length = 0
    cmdBashHistory({ limit: '4', json: true })
    expect(rowsOf()).toHaveLength(4)
    expect(err.join('')).not.toMatch(/raise --limit/)
  })
})

describe('history loads only the rows it shows', () => {
  it('opens a few files for 3 rows out of 40 bash and 40 web entries', () => {
    for (let n = 1; n <= 40; n++) {
      putBash(n * 2, true)
      putWeb(n * 2 + 1)
    }
    const loads = countBlobLoads()
    cmdHistory({ limit: '3', json: true })
    expect(rowsOf().map((r) => r['id'])).toEqual(['w081', 'b080', 'w079'])
    // Each side stops after 4 accepted rows; the bash side may meet 4 pointers on the way.
    expect(loads()).toBeLessThanOrEqual(12)
  })

  it('says more rows exist only when they do', () => {
    putBash(1, true)
    putWeb(2)
    putWeb(3)
    cmdHistory({ limit: '3', json: true })
    expect(rowsOf()).toHaveLength(3)
    expect(err.join('')).not.toMatch(/raise --limit/)
    out.length = 0
    cmdHistory({ limit: '2', json: true })
    expect(rowsOf()).toHaveLength(2)
    expect(err.join('')).toMatch(/raise --limit/)
  })
})
