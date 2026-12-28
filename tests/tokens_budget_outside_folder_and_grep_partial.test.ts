/** `tokens` and `budget` measured only files under the current folder and said "No files matched." for a readable file named by its full path elsewhere; `grep` threw away the matches of every file when one path in the list was missing. Provenance: HAND-DERIVED. Every file is a few lines written here, and the expected rows are what the command's own contract in the brief names (a literal path measured from its own folder, skips on stderr and in JSON, matches kept with exit 1). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdBudget, cmdTokens } from '../src/cli_diagnostics.js'
import { collectFiles } from '../src/pack.js'
import { runGrep } from '../src/read_commands.js'

let work: string
let project: string
let elsewhere: string

beforeEach(() => {
  work = mkdtempSync(path.join(os.tmpdir(), 'tg-outside-'))
  project = path.join(work, 'project')
  elsewhere = path.join(work, 'elsewhere')
  mkdirSync(project)
  mkdirSync(elsewhere)
  writeFileSync(path.join(project, 'inside.txt'), 'alpha needle\nbeta\n')
  writeFileSync(path.join(elsewhere, 'outside.txt'), 'gamma needle\ndelta\nepsilon\n')
  vi.spyOn(process, 'cwd').mockReturnValue(project)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(work, { recursive: true, force: true })
})

function capture(fn: () => number | void): { out: string; err: string; code: number | void } {
  let out = ''
  let err = ''
  const ow = process.stdout.write.bind(process.stdout)
  const ew = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((out += typeof c === 'string' ? c : Buffer.from(c).toString('utf8')), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((err += typeof c === 'string' ? c : Buffer.from(c).toString('utf8')), true)) as typeof process.stderr.write
  let code: number | void
  try {
    code = fn()
  } finally {
    process.stdout.write = ow
    process.stderr.write = ew
  }
  return { out, err, code }
}

describe('tokens and budget see a readable file outside the current folder', () => {
  it('tokens measures a literal path outside the folder', () => {
    const outside = path.join(elsewhere, 'outside.txt')
    const r = capture(() => cmdTokens([outside], {}))
    expect(r.out).not.toContain('No files matched.')
    expect(r.out).toContain('outside.txt')
  })

  it('tokens --json lists the outside file beside an inside one and reports a missing path as skipped', () => {
    const outside = path.join(elsewhere, 'outside.txt')
    const missing = path.join(elsewhere, 'gone.txt')
    const r = capture(() => cmdTokens(['inside.txt', outside, missing], { json: true }))
    const parsed = JSON.parse(r.out) as { entries: Array<{ rel_path: string }>; skipped: string[] }
    expect(parsed.entries.map((e) => e.rel_path.split('/').pop()).sort()).toEqual(['inside.txt', 'outside.txt'])
    expect(parsed.skipped.join('\n')).toContain('gone.txt')
    expect(r.err).toContain('gone.txt')
  })

  it('budget measures a literal path outside the folder and does not blame a symlink', () => {
    const outside = path.join(elsewhere, 'outside.txt')
    const r = capture(() => cmdBudget([outside], {}))
    expect(r.out).toContain('outside.txt')
    expect(r.out).not.toContain('symlink')
    expect(r.out).not.toContain('No files matched.')
  })

  it('pack stays confined: a path outside the project is still not packed', () => {
    const packed = collectFiles(project, [path.join(elsewhere, 'outside.txt')])
    expect(packed.files).toHaveLength(0)
  })
})

describe('grep keeps the matches of the paths that exist when one is missing', () => {
  it('prints the match, names the missing path on stderr and exits 1 at the end', () => {
    const present = path.join(elsewhere, 'outside.txt')
    const missing = path.join(elsewhere, 'gone.txt')
    const r = capture(() => runGrep({ pattern: 'needle', path: [missing, present] }))
    expect(r.out).toContain('outside.txt:1: gamma needle')
    expect(r.err).toContain('gone.txt')
    expect(r.code).toBe(1)
  })

  it('still exits 0 when every path exists', () => {
    const present = path.join(elsewhere, 'outside.txt')
    const r = capture(() => runGrep({ pattern: 'needle', path: [present] }))
    expect(r.code).toBe(0)
  })
})
