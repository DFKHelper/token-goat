/** A note of a background command's folder must not take a place in the bash-output folder, where each one past the limit pushes out an older real output. */
// HAND-DERIVED: the limit comes from TOKEN_GOAT_BASH_CACHE_MAX_FILES (src/config.ts); the record shape is what noteBackgroundRun writes and reconcileEndedRun reads back.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { BASH_OUTPUT_SUBDIR } from '../src/bash_output_cache.js'
import { listBlobs, loadBlob, storeBlob } from '../src/disk_cache.js'
import { BGRUN_RECORD_SUBDIR } from '../src/bash_output_cache.js'
import { noteBackgroundRun } from '../src/hooks_bashoutput.js'
import { clearModuleCaches } from '../src/reset.js'

let home: string
let priorHome: string | undefined
let priorMax: string | undefined

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bgrun-own-'))
  priorHome = process.env['TOKEN_GOAT_HOME']
  priorMax = process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES']
  process.env['TOKEN_GOAT_HOME'] = home
  process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES'] = '3'
  clearModuleCaches()
})

afterEach(() => {
  if (priorHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = priorHome
  if (priorMax === undefined) delete process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES']
  else process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES'] = priorMax
  clearModuleCaches()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('background run records', () => {
  it('leave an older real output in the bash-output folder however many are noted', () => {
    expect(storeBlob(BASH_OUTPUT_SUBDIR, 'real_output_1', { id: 'real_output_1', command: 'npm test', output: 'ok', exitCode: 0, storedAt: 1, sizeBytes: 2 })).toBe(true)
    const aged = new Date(Date.now() - 3_600_000)
    fs.utimesSync(path.join(home, BASH_OUTPUT_SUBDIR, 'real_output_1.json'), aged, aged)

    for (let i = 0; i < 6; i++) noteBackgroundRun('session-a', `bg-${i}`, path.join(home, 'work', String(i)))

    expect(loadBlob(BASH_OUTPUT_SUBDIR, 'real_output_1')).not.toBeNull()
    expect(listBlobs(BASH_OUTPUT_SUBDIR).map((b) => b.id)).toEqual(['real_output_1'])
  })

  it('stay readable in their own folder for the poll that shows the run ended', () => {
    noteBackgroundRun('session-a', 'bg-1', path.join(home, 'work'))

    const records = listBlobs(BGRUN_RECORD_SUBDIR)

    expect(records).toHaveLength(1)
    expect((records[0]?.value as { command?: string }).command).toBe(`bgrun:${path.join(home, 'work')}`)
  })
})
