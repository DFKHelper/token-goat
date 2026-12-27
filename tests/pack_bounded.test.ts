/** pack stops reading at the token budget and at a total byte ceiling, and names every skipped file in the xml and plain forms. HAND-DERIVED: file sizes and budgets are computed here, not read off the matcher. */

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BUNDLE } from './helpers/bundle.js'
import { collectFiles } from '../src/pack.js'

let dir: string

function bundle(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [BUNDLE, ...args], { cwd: dir, encoding: 'utf8', timeout: 60000 })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-bounded-'))
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), `${'word '.repeat(400)}\n`)
  fs.writeFileSync(path.join(dir, 'small.txt'), 'tiny\n')
  fs.writeFileSync(path.join(dir, 'huge.txt'), Buffer.alloc(2 * 1024 * 1024 + 10, 97))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const names = Array.from({ length: 10 }, (_, i) => `f${i}.txt`)

describe('collectFiles bounds', () => {
  it('stops reading once the running token count is over the budget', () => {
    const result = collectFiles(dir, names, { budget_tokens: 100 })
    expect(result.over_budget).toBe(true)
    expect(result.files.length).toBeLessThan(3)
  })

  it('reads everything when the budget is not exceeded', () => {
    const result = collectFiles(dir, names, { budget_tokens: 1_000_000 })
    expect(result.over_budget).toBeFalsy()
    expect(result.files.length).toBe(10)
  })

  it('sends files past the total byte ceiling to skipped with that reason', () => {
    const result = collectFiles(dir, names, { max_total_bytes: 4500 })
    expect(result.files.length).toBe(2)
    expect(result.skipped).toHaveLength(8)
    expect(result.skipped[0]).toContain('total byte ceiling')
  })

  it('does not apply the byte ceiling when a budget is given', () => {
    const result = collectFiles(dir, names, { budget_tokens: 1_000_000, max_total_bytes: 10 })
    expect(result.files.length).toBe(10)
  })
})

describe('pack CLI', () => {
  it('--budget still exits 3 with the budget message', () => {
    const r = bundle(['pack', ...names, '--budget', '100'])
    expect(r.status).toBe(3)
    expect(r.stderr).toContain('exceeds budget')
  })

  it.each([['xml'], ['text']])('names a skipped file on stderr in the %s form', (format) => {
    const r = bundle(['pack', 'small.txt', 'huge.txt', '--format', format])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toContain('huge.txt')
    expect(r.stderr).toContain('too large')
    expect(r.stdout).not.toContain('too large')
  })

  it('caps the skipped list at 20 lines and then gives a count', () => {
    const big: string[] = []
    for (let i = 0; i < 25; i++) {
      const n = `big${i}.bin`
      fs.writeFileSync(path.join(dir, n), Buffer.alloc(2 * 1024 * 1024 + 10, 98))
      big.push(n)
    }
    const r = bundle(['pack', 'small.txt', ...big, '--format', 'xml'])
    expect(r.stderr.split('\n').filter((l) => l.includes('too large'))).toHaveLength(20)
    expect(r.stderr).toContain('5 more')
  })
})
