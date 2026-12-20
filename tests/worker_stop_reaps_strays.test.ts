import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { installIdPath, ownsDataDir } from '../src/resident_process.js'
import { stopWorkerAndStraysDetailed } from '../src/worker_lifecycle.js'

const INSTALL_ID = '0123456789abcdef0123456789abcdef'
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function dataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tg worker stop-${process.pid}-`))
  dirs.push(dir)
  fs.writeFileSync(installIdPath(dir), `${INSTALL_ID}\n`)
  return dir
}

describe('stopWorkerAndStraysDetailed', () => {
  it('reports stopped only after matching stray workers are confirmed gone', async () => {
    const dir = dataDir()
    const retireStrays = vi.fn(async (_installId: string, _dataDir: string, _skip: readonly number[]) => ({
      retired: [42001],
      survivors: [],
    }))

    const result = await stopWorkerAndStraysDetailed(dir, undefined, { retireStrays })

    expect(retireStrays).toHaveBeenCalledWith(INSTALL_ID, dir, [])
    expect(result.stopped).toBe(true)
    expect(result.residents.retired).toEqual([42001])
  })

  it('reports a surviving stray instead of claiming the worker stopped', async () => {
    const retireStrays = vi.fn(async (_installId: string, _dataDir: string, _skip: readonly number[]) => ({
      retired: [],
      survivors: [42002],
    }))

    const result = await stopWorkerAndStraysDetailed(dataDir(), undefined, { retireStrays })

    expect(result).toMatchObject({ stopped: false, leftRunning: 42002 })
  })

  it('does not report an unreadable install id when no worker is running', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tg worker stop-${process.pid}-`))
    dirs.push(dir)
    const retireStrays = vi.fn(async () => ({ retired: [], survivors: [] }))

    const result = await stopWorkerAndStraysDetailed(dir, undefined, { retireStrays })

    expect(result).toEqual({
      stopped: false,
      leftRunning: null,
      residents: { retired: [], survivors: [] },
    })
    expect(retireStrays).not.toHaveBeenCalled()
  })

  it('matches only the exact data directory carried in quoted or equals-form argv', () => {
    const dir = dataDir()
    const quoted = `node token-goat.mjs --worker-daemon --install-id ${INSTALL_ID} --data-dir "${dir}"`
    const equals = `node token-goat.mjs --worker-daemon --install-id ${INSTALL_ID} --data-dir="${dir}"`

    expect(ownsDataDir(quoted, dir)).toBe(true)
    expect(ownsDataDir(equals, dir)).toBe(true)
    expect(ownsDataDir(quoted, `${dir}-other`)).toBe(false)
  })
})
