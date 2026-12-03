// Provenance: HAND-DERIVED (a PATH entry that names no directory, so every lookup misses; the placeholder file never exists).
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveSpawnTarget } from '../src/process_util.js'

const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const savedPath = process.env['PATH']

beforeEach(() => {
  // resolveSpawnTarget reads process.platform, so this fakes win32 and the row runs on every OS.
  Object.defineProperty(process, 'platform', { value: 'win32' })
  process.env['PATH'] = 'notfound'
})

afterEach(() => {
  if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform)
  if (savedPath === undefined) delete process.env['PATH']
  else process.env['PATH'] = savedPath
})

describe('resolveSpawnTarget when the executable is not on PATH', () => {
  it('returns an absolute System32 placeholder, never a drive-root or cwd path', () => {
    expect(resolveSpawnTarget('gh')).toBe(path.join('C:\\Windows', 'System32', 'token-goat-gh-not-on-path', 'gh.exe'))
  })
})
