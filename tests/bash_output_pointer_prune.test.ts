/** A stored command leaves its output and a small pointer from the command to that output. The pointer must not count against the limit on outputs, a store must list the folder once, and a pointer an older version wrote under the command hash must still resolve. Expected names and counts are HAND-DERIVED from the wanted behaviour, not read off the matcher. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as FsModule from 'node:fs'

const listings = vi.hoisted(() => ({ dirs: [] as string[] }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  const readdirSync = ((...args: Parameters<typeof actual.readdirSync>) => {
    listings.dirs.push(String(args[0]))
    return actual.readdirSync(...args)
  }) as typeof actual.readdirSync
  return { ...actual, default: { ...actual, readdirSync }, readdirSync }
})

import { bashOutputIdSync, commandHashSync, getBashOutput, storeBashOutputResultSync } from '../src/bash_output_cache.js'
import { pruneBlobDir, storeBlob } from '../src/disk_cache.js'
import { clearModuleCaches } from '../src/reset.js'

const POINTER_PREFIX = 'ptr_'
let home: string
let priorHome: string | undefined
let priorMax: string | undefined

function bashDir(): string {
  return path.join(home, 'bash_outputs')
}

function names(): string[] {
  return fs.readdirSync(bashDir()).sort()
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ptr-prune-'))
  priorHome = process.env['TOKEN_GOAT_HOME']
  priorMax = process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES']
  process.env['TOKEN_GOAT_HOME'] = home
  clearModuleCaches()
  listings.dirs.length = 0
})

afterEach(() => {
  if (priorHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = priorHome
  if (priorMax === undefined) delete process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES']
  else process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES'] = priorMax
  clearModuleCaches()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('pointer files and the output count', () => {
  it('names a new pointer apart from the output it names', () => {
    const { id, persisted } = storeBashOutputResultSync('echo one', 'one\n', 0, null)
    expect(persisted).toBe(true)
    const key = commandHashSync('echo one', null)
    expect(names()).toEqual([`${id}.json`, `${POINTER_PREFIX}${key}.json`].sort())
  })

  it('keeps every output when pointers alone would fill the limit', () => {
    process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES'] = '3'
    clearModuleCaches()
    const ids: string[] = []
    for (const n of ['a', 'b', 'c']) ids.push(storeBashOutputResultSync(`echo ${n}`, `${n}\n`, 0, null).id)
    const outputs = names().filter((f) => !f.startsWith(POINTER_PREFIX))
    expect(outputs).toEqual(ids.map((i) => `${i}.json`).sort())
  })

  it('does not count pointers when pruning, and gives them a limit of their own', () => {
    const dir = bashDir()
    fs.mkdirSync(dir, { recursive: true })
    const put = (name: string, ageMs: number): void => {
      const full = path.join(dir, name)
      fs.writeFileSync(full, '{}')
      const when = new Date(Date.now() - ageMs)
      fs.utimesSync(full, when, when)
    }
    put('o1.json', 4000)
    put('o2.json', 3000)
    put(`${POINTER_PREFIX}p1.json`, 2500)
    put(`${POINTER_PREFIX}p2.json`, 2000)
    put(`${POINTER_PREFIX}p3.json`, 1000)
    pruneBlobDir(dir, 2, 24 * 3600 * 1000)
    expect(names()).toEqual(['o1.json', 'o2.json', `${POINTER_PREFIX}p2.json`, `${POINTER_PREFIX}p3.json`])
  })

  it('still resolves a pointer an older version wrote under the command hash', () => {
    const key = commandHashSync('echo old', null)
    const id = bashOutputIdSync('echo old', 'old\n', null)
    const entry = { id, command: 'echo old', output: 'old\n', exitCode: 0, storedAt: Date.now(), sizeBytes: 4 }
    expect(storeBlob('bash_outputs', id, entry)).toBe(true)
    expect(storeBlob('bash_outputs', key, { latestId: id })).toBe(true)
    clearModuleCaches()
    expect(getBashOutput(key)?.id).toBe(id)
  })

  it('does not hand a pointer out under its own file name', () => {
    const { id } = storeBashOutputResultSync('echo two', 'two\n', 0, null)
    const key = commandHashSync('echo two', null)
    clearModuleCaches()
    expect(getBashOutput(key)?.id).toBe(id)
    expect(getBashOutput(`${POINTER_PREFIX}${key}`)).toBeNull()
  })
})

describe('one prune for each stored command', () => {
  it('lists the folder once', () => {
    storeBashOutputResultSync('echo warm', 'warm\n', 0, null)
    listings.dirs.length = 0
    storeBashOutputResultSync('echo three', 'three\n', 0, null)
    expect(listings.dirs.filter((d) => path.resolve(d) === path.resolve(bashDir()))).toHaveLength(1)
  })

  it('leaves no pointer when the output is refused', () => {
    process.env['TOKEN_GOAT_BASH_CACHE_MAX_BYTES_PER_OUTPUT'] = '1024'
    clearModuleCaches()
    try {
      const { persisted } = storeBashOutputResultSync('echo huge', 'x'.repeat(4096), 0, null)
      expect(persisted).toBe(false)
      expect(fs.existsSync(bashDir()) ? names() : []).toEqual([])
    } finally {
      delete process.env['TOKEN_GOAT_BASH_CACHE_MAX_BYTES_PER_OUTPUT']
      clearModuleCaches()
    }
  })
})
