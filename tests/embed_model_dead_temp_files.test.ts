/** A download killed midway leaves `<name>.<pid>.partial` (or `.shared`) beside the model file, and nothing ever removed it. Before a fresh download, the ones whose writer is gone go; one whose writer is alive, or whose name names no process, stays. Provenance: HAND-DERIVED from the temp names in src/pinned_fetch.ts, the dead pid is a child this test ran to its end. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { _resetDataDirCacheForTesting } from '../src/constants.js'
import { ensureModelFiles, modelDir } from '../src/embed_model.js'
import { clearModuleCaches } from '../src/reset.js'

const ENV_KEYS = ['LOCALAPPDATA', 'XDG_DATA_HOME', 'TOKEN_GOAT_OFFLINE', 'TOKEN_GOAT_MODEL_CACHE_DIR'] as const

let tmp: string
let saved: Record<string, string | undefined>

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-model-dead-temp-'))
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['LOCALAPPDATA'] = path.join(tmp, 'data')
  process.env['XDG_DATA_HOME'] = path.join(tmp, 'data')
  delete process.env['TOKEN_GOAT_OFFLINE']
  delete process.env['TOKEN_GOAT_MODEL_CACHE_DIR']
  _resetDataDirCacheForTesting()
  clearModuleCaches()
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  _resetDataDirCacheForTesting()
  clearModuleCaches()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** The pid of a process that ran and ended, so nothing holds it. */
function deadPid(): number {
  const ran = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
  if (ran.pid === undefined) throw new Error('no pid for the finished child')
  return ran.pid
}

describe('a download first clears the temp files of writers that are gone', () => {
  it('removes dead-writer .partial and .shared files, keeps a live writer, and keeps a name with no pid', async () => {
    const dir = modelDir()
    fs.mkdirSync(dir, { recursive: true })
    const dead = deadPid()
    const name = 'tokenizer.json'
    const gone = [`${name}.${dead}.partial`, `${name}.${dead}.shared`]
    const kept = [`${name}.${process.pid}.partial`, `${name}.${process.pid}.shared`, `${name}.notapid.partial`, `other.${dead}.partial`]
    for (const f of [...gone, ...kept]) fs.writeFileSync(path.join(dir, f), 'x')
    vi.stubGlobal('fetch', async () => {
      throw new Error('network stopped for the test')
    })

    await expect(ensureModelFiles()).rejects.toThrow()

    expect(gone.filter((f) => fs.existsSync(path.join(dir, f)))).toEqual([])
    expect(kept.filter((f) => !fs.existsSync(path.join(dir, f)))).toEqual([])
  })
})
