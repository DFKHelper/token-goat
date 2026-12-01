// Provenance: HAND-DERIVED: scratch PATH layouts; the missing target's spawn error is ENOENT.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { resolveOnPath, resolveSpawnTarget } from '../src/process_util.js'
import { gitExecutable } from '../src/util.js'
import { extractVideoChapters } from '../src/video_chapters.js'

describe.runIf(process.platform === 'win32')('no-shell PATH lookups treat a batch file as absent', () => {
  let root: string
  let savedPath: string | undefined
  let savedPathExt: string | undefined

  // A scratch directory under root holding an empty file for each name in files.
  const dirWith = (name: string, files: string[]): string => {
    const dir = path.join(root, name)
    mkdirSync(dir)
    for (const file of files) writeFileSync(path.join(dir, file), '')
    return dir
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'resolve-batch-shims-'))
    savedPath = process.env['PATH']
    savedPathExt = process.env['PATHEXT']
    process.env['PATHEXT'] = '.COM;.EXE;.BAT;.CMD'
  })

  afterEach(() => {
    if (savedPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = savedPath
    if (savedPathExt === undefined) delete process.env['PATHEXT']
    else process.env['PATHEXT'] = savedPathExt
    rmSync(root, { recursive: true, force: true })
  })

  it('reports not-found when the only PATH hit is a batch file', () => {
    process.env['PATH'] = dirWith('shims', ['gh.cmd'])
    expect(resolveOnPath('gh', 'no-shell'), 'a batch-only hit is absent to a no-shell caller').toBeNull()
    const target = resolveSpawnTarget('gh')
    expect(path.basename(path.dirname(target)), 'the not-found fallback directory is used').toBe('token-goat-gh-not-on-path')
    const code = (spawnSync(target, ['--version'], { encoding: 'utf8' }).error as NodeJS.ErrnoException | undefined)?.code
    expect(code, 'the spawn fails as not found, not with EINVAL').toBe('ENOENT')
  })

  it('returns the executable when a batch file is listed first in PATHEXT', () => {
    process.env['PATHEXT'] = '.CMD;.EXE'
    process.env['PATH'] = dirWith('both', ['gh.cmd', 'gh.exe'])
    const hit = resolveOnPath('gh', 'no-shell')
    expect(path.basename(hit ?? '').toLowerCase(), 'the .exe wins over the .cmd in the same directory').toBe('gh.exe')
  })

  it('moves past a batch-only directory to the executable in a later PATH entry', () => {
    const shims = dirWith('shims', ['gh.cmd'])
    const tools = dirWith('tools', ['gh.exe'])
    process.env['PATH'] = [shims, tools].join(path.delimiter)
    const hit = resolveOnPath('gh', 'no-shell')
    expect(path.basename(path.dirname(hit ?? '')), 'the later directory supplies the executable').toBe('tools')
  })

  it('keeps returning a batch file for the default presence-only lookup', () => {
    process.env['PATH'] = dirWith('claude', ['claude.cmd'])
    const hit = resolveOnPath('claude')
    expect(path.basename(hit ?? '').toLowerCase(), 'the default lookup still reports the batch shim').toBe('claude.cmd')
  })

  it('gitExecutable treats a batch-only git.cmd as absent and returns the not-found path', () => {
    process.env['PATH'] = dirWith('git-shims', ['git.cmd'])
    const file = gitExecutable()
    expect(path.isAbsolute(file), 'the answer is an absolute path, never the bare name').toBe(true)
    expect(path.basename(file), 'the not-found fallback is named git.exe, not the batch shim').toBe('git.exe')
    expect(path.basename(path.dirname(file)), 'the not-found fallback directory is used').toBe('token-goat-git-not-on-path')
  })

  it('names the batch file the ffprobe not-found error skipped, and why', () => {
    process.env['PATH'] = dirWith('shims', ['ffprobe.cmd'])
    let message = ''
    try { extractVideoChapters('clip.mp4') } catch (err) { message = String(err) }
    expect(message.toLowerCase(), 'the not-found message names the skipped batch file').toContain(path.join(root, 'shims', 'ffprobe.cmd').toLowerCase())
    expect(message, 'the message says a batch file cannot be spawned without a shell').toContain('a batch file cannot be spawned without a shell')
  })
})
