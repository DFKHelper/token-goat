// conflicts walks a folder past denied files and still refuses a file the user names. Provenance: HAND-DERIVED; the count line is the one noteUnsearchedDenied prints for runGrep.
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const CONFLICT = '<<<<<<< HEAD\nours-marker\n=======\ntheirs-marker\n>>>>>>> branch\n'
let proj: string
let prevCwd: string
let prevProjectDir: string | undefined
let out: string[]
let err: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  prevCwd = process.cwd()
  prevProjectDir = process.env['CLAUDE_PROJECT_DIR']
  proj = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-conflicts-deny-')))
  mkdirSync(join(proj, '.claude'))
  writeFileSync(join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(./.env)'] } }))
  writeFileSync(join(proj, '.env'), CONFLICT)
  writeFileSync(join(proj, 'open.ts'), CONFLICT)
  process.chdir(proj)
  process.env['CLAUDE_PROJECT_DIR'] = proj
  resetReadDenyCache()
  out = []
  err = []
  outSpy = spyOnWrite(process.stdout, out)
  errSpy = spyOnWrite(process.stderr, err)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  process.chdir(prevCwd)
  if (prevProjectDir === undefined) delete process.env['CLAUDE_PROJECT_DIR']
  else process.env['CLAUDE_PROJECT_DIR'] = prevProjectDir
  resetReadDenyCache()
  rmSync(proj, { recursive: true, force: true })
})

async function runCli(args: string[]): Promise<number> {
  const prev = process.exitCode
  process.exitCode = 0
  try {
    await run(['node', 'token-goat', ...args])
    return Number(process.exitCode ?? 0)
  } finally {
    process.exitCode = prev
  }
}

describe('conflicts under a deny rule', () => {
  it('a folder walk skips the denied file, reads the open one and counts the skip on stderr', async () => {
    const rc = await runCli(['conflicts'])
    expect(rc).toBe(0)
    expect(out.join('')).toContain('open.ts')
    expect(out.join('')).not.toContain('.env')
    expect(err.join('')).toContain('[tg] omitted: 1 denied file not searched')
  })

  it('a file the user names is still refused', async () => {
    const rc = await runCli(['conflicts', join(proj, '.env')])
    expect(rc).toBe(1)
    expect(out.join('')).not.toContain('ours-marker')
    expect(err.join('')).toContain('read refused')
  })
})
