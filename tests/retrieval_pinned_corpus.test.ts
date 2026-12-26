/** The retrieval gate searches the labelled files as they were at the pinned commit, not as the checkout holds them today: an edit to a labelled file after the pin must not reach the corpus, and a pin the clone lacks must stop the run with the fetch command rather than fall back to the working tree. Every input is HAND-DERIVED: the file bodies and commit are written here, and the expected bytes are the ones written. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { materializeCorpus } from '../scripts/eval-retrieval.js'

const IDENT = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false']

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

describe('materializeCorpus with a pinned commit', () => {
  it('copies the labelled file as it was at the pin, not the edited working tree', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'tg-pin-'))
    try {
      const repo = path.join(tmp, 'repo')
      mkdirSync(path.join(repo, 'src'), { recursive: true })
      git(repo, ['init', '-q'])
      writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function alpha(): number {\n  return 1\n}\n')
      git(repo, ['add', '-A'])
      git(repo, [...IDENT, 'commit', '-q', '-m', 'pinned'])
      const pin = git(repo, ['rev-parse', 'HEAD'])
      writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function alpha(): number {\n  return 2\n}\n')
      const golden = [{ id: 'g1', query: 'alpha', kind: 'identifier' as const, relevant: [{ file: 'src/a.ts', symbol: 'alpha' }] }]
      const dest = path.join(tmp, 'corpus')
      materializeCorpus(repo, golden, dest, 0, pin)
      expect(readFileSync(path.join(dest, 'src', 'a.ts'), 'utf8')).toBe('export function alpha(): number {\n  return 1\n}\n')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('stops naming the query, the file and the way out when the pin lacks a labelled file', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'tg-pin-'))
    try {
      const repo = path.join(tmp, 'repo')
      mkdirSync(path.join(repo, 'src'), { recursive: true })
      git(repo, ['init', '-q'])
      writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function alpha(): number {\n  return 1\n}\n')
      git(repo, ['add', '-A'])
      git(repo, [...IDENT, 'commit', '-q', '-m', 'pinned'])
      const pin = git(repo, ['rev-parse', 'HEAD'])
      const golden = [{ id: 'g7', query: 'omega', kind: 'identifier' as const, relevant: [{ file: 'src/missing.ts', symbol: 'omega' }] }]
      let message = ''
      try {
        materializeCorpus(repo, golden, path.join(tmp, 'corpus'), 0, pin)
      } catch (e) {
        message = e instanceof Error ? e.message : String(e)
      }
      expect(message).toContain('g7')
      expect(message).toContain('"omega"')
      expect(message).toContain('src/missing.ts')
      expect(message).toContain(pin)
      expect(message).toContain('re-record evals/retrieval/baseline.json at a newer commit')
      expect(message).not.toContain('git show')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('stops with the fetch command when the clone does not hold the pinned commit', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'tg-pin-'))
    try {
      const repo = path.join(tmp, 'repo')
      mkdirSync(path.join(repo, 'src'), { recursive: true })
      git(repo, ['init', '-q'])
      writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function alpha(): number {\n  return 1\n}\n')
      git(repo, ['add', '-A'])
      git(repo, [...IDENT, 'commit', '-q', '-m', 'head'])
      const absent = '0123456789abcdef0123456789abcdef01234567'
      const golden = [{ id: 'g1', query: 'alpha', kind: 'identifier' as const, relevant: [{ file: 'src/a.ts', symbol: 'alpha' }] }]
      expect(() => materializeCorpus(repo, golden, path.join(tmp, 'corpus'), 0, absent)).toThrow(`git fetch --no-tags --depth=1 origin ${absent}`)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
