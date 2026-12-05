// Provenance: HAND-DERIVED: spawnSync is mocked; the PATH and cwd ffprobe files are empty scratch files.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

import { extractVideoChapters } from '../src/video_chapters.js'

const EXE = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'

describe('extractVideoChapters with a planted ffprobe in the working directory', () => {
  let scratch: string
  let pathDir: string
  let cwdDir: string
  let savedPath: string | undefined
  let savedCwd: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'fx6-ffprobe-'))
    pathDir = path.join(scratch, 'bin')
    cwdDir = path.join(scratch, 'planted')
    mkdirSync(pathDir)
    mkdirSync(cwdDir)
    // The PATH copy is runnable, as an install is; the planted cwd copy is not, so it cannot run on POSIX.
    writeFileSync(path.join(pathDir, EXE), '', { mode: 0o755 })
    writeFileSync(path.join(cwdDir, EXE), '')
    savedPath = process.env['PATH']
    savedCwd = process.cwd()
    process.env['PATH'] = pathDir
    process.chdir(cwdDir)
    spawnSyncMock.mockReset()
    spawnSyncMock.mockReturnValue({ status: 0, stdout: JSON.stringify({ chapters: [], streams: [] }) })
  })

  afterEach(() => {
    process.chdir(savedCwd)
    if (savedPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = savedPath
    rmSync(scratch, { recursive: true, force: true })
  })

  it('spawns the ffprobe found on PATH by its full path, never the bare name a cwd binary could shadow', () => {
    extractVideoChapters(path.join(cwdDir, 'clip.mp4'))
    const targets = spawnSyncMock.mock.calls.map((call) => String(call[0]))
    expect(targets.length, 'ffprobe is spawned at least once').toBeGreaterThan(0)
    expect(targets, 'no spawn uses the bare name').not.toContain('ffprobe')
    // Both sides use realpathSync.native, as src/video_chapters.ts:16 does, so 8.3 names (RUNNER~1) match.
    expect(targets.map((t) => realpathSync.native(t)), 'every spawn runs the PATH ffprobe').toEqual(
      targets.map(() => realpathSync.native(path.join(pathDir, EXE))),
    )
  })
})
