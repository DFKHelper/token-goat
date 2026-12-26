// Fixture provenance: the balance and tie cases are HAND-DERIVED (each expected split is worked out by hand from the rule); the union cases read the real tracked test-file list through git, as the guards do; the table fixtures are HAND-DERIVED and the committed table is checked for shape only.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { trackedFiles } from './helpers/tracked-files.js'
import { assignShards, DEFAULT_SECONDS, loadSeconds, relativeName, SECONDS_TABLE_PATH, specsForShard } from './setup/shard-sequencer.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const specsOf = (names: readonly string[]) => names.map((name) => ({ moduleId: path.join(ROOT, name) }))
const namesOf = (specs: readonly { moduleId: string }[]) => specs.map((s) => relativeName(ROOT, s.moduleId)).sort()

describe('balance by measured seconds', () => {
  // HAND-DERIVED: a(30) to shard 1, b(20) to 2, c(10) to 2, d(10) to 1 on a tie, then e, f, h of 5 s to 2 and g of 5 s to 1 on a tie: shard 1 = a, d, g (45 s), shard 2 = b, c, e, f, h (45 s).
  const seconds = new Map([
    ['tests/a.test.ts', 30], ['tests/b.test.ts', 20], ['tests/c.test.ts', 10], ['tests/d.test.ts', 10],
    ['tests/e.test.ts', 5], ['tests/f.test.ts', 5], ['tests/g.test.ts', 5], ['tests/h.test.ts', 5],
  ])
  const files = specsOf(['tests/h.test.ts', 'tests/a.test.ts', 'tests/c.test.ts', 'tests/g.test.ts', 'tests/b.test.ts', 'tests/e.test.ts', 'tests/d.test.ts', 'tests/f.test.ts'])

  it('puts each file, longest first, into the lightest shard', () => {
    expect(namesOf(specsForShard(files, ROOT, 1, 2, seconds))).toEqual(['tests/a.test.ts', 'tests/d.test.ts', 'tests/g.test.ts'])
    expect(namesOf(specsForShard(files, ROOT, 2, 2, seconds))).toEqual(['tests/b.test.ts', 'tests/c.test.ts', 'tests/e.test.ts', 'tests/f.test.ts', 'tests/h.test.ts'])
  })

  it('gives the same split whatever order the files arrive in', () => {
    const reversed = [...files].reverse()
    for (const index of [1, 2]) expect(namesOf(specsForShard(reversed, ROOT, index, 2, seconds))).toEqual(namesOf(specsForShard(files, ROOT, index, 2, seconds)))
  })

  it('breaks equal seconds by path and gives a tie to the lower shard', () => {
    // HAND-DERIVED: three one-second files on two shards: a to shard 1 (tie, lower shard), b to shard 2 (shard 1 is heavier), c back to shard 1 (tie again).
    const ones = new Map([['tests/a.test.ts', 1], ['tests/b.test.ts', 1], ['tests/c.test.ts', 1]])
    const list = specsOf(['tests/b.test.ts', 'tests/c.test.ts', 'tests/a.test.ts'])
    expect(namesOf(specsForShard(list, ROOT, 1, 2, ones))).toEqual(['tests/a.test.ts', 'tests/c.test.ts'])
    expect(namesOf(specsForShard(list, ROOT, 2, 2, ones))).toEqual(['tests/b.test.ts'])
  })

  it('weighs an unlisted file at the default, which is under one second', () => {
    // HAND-DERIVED: x is listed at 10 s, so unlisted y and z both go to shard 2 (the lighter one), where z stays because 0.5 s is still under 10 s.
    expect(DEFAULT_SECONDS).toBeLessThan(1)
    const list = specsOf(['tests/x.test.ts', 'tests/y.test.ts', 'tests/z.test.ts'])
    const one = new Map([['tests/x.test.ts', 10]])
    expect(namesOf(specsForShard(list, ROOT, 2, 2, one))).toEqual(['tests/y.test.ts', 'tests/z.test.ts'])
    expect(assignShards(['tests/x.test.ts', 'tests/y.test.ts', 'tests/z.test.ts'], one, 2).get('tests/z.test.ts')).toBe(1)
  })
})

describe('no file dropped or doubled', () => {
  const real = trackedFiles({ pathspec: ['*.test.ts'] })
  const realSpecs = specsOf(real)
  const committed = loadSeconds(SECONDS_TABLE_PATH, 'linux').seconds
  const stale = new Map([['tests/removed_long_ago.test.ts', 40], ['tests/also_removed.test.ts', 2.5]])
  const tables: [string, ReadonlyMap<string, number>][] = [
    ['an empty table', new Map()],
    ['a table naming files that no longer exist', stale],
    ['the committed table', committed],
  ]

  it('reads the real test-file list', () => {
    // Calibration: an empty list would pass every union check below vacuously.
    expect(real.length).toBeGreaterThan(500)
  })

  for (const [label, table] of tables) {
    for (const count of [6, 12, 16]) {
      it(`covers the list exactly once over ${count} shards with ${label}`, () => {
        const got: string[] = []
        for (let index = 1; index <= count; index++) got.push(...namesOf(specsForShard(realSpecs, ROOT, index, count, table)))
        expect(new Set(got).size).toBe(got.length)
        expect(got.sort()).toEqual(namesOf(realSpecs))
      })
    }
  }
})

describe('a missing or damaged table', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  const cases: [string, string | null][] = [
    ['missing', null],
    ['not JSON', '{ "linux": '],
    ['not an object', '[1, 2]'],
    ['an entry under one second', '{"linux": {"tests/a.test.ts": 0.5}}'],
  ]
  for (const [label, body] of cases) {
    it(`falls back to the default for every file when the table is ${label}`, () => {
      dir = mkdtempSync(path.join(tmpdir(), 'tg-shard-seconds-'))
      const file = path.join(dir, 'shard-seconds.json')
      if (body !== null) writeFileSync(file, body)
      const table = loadSeconds(file, 'linux')
      expect(table.problem).not.toBeNull()
      expect(table.seconds.size).toBe(0)
      expect(namesOf(specsForShard(specsOf(['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts']), ROOT, 1, 2, table.seconds))).toEqual(['tests/a.test.ts', 'tests/c.test.ts'])
    })
  }

  it('reads only the named platform set', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-shard-seconds-'))
    const file = path.join(dir, 'shard-seconds.json')
    writeFileSync(file, JSON.stringify({ linux: { 'tests/a.test.ts': 2.5 }, win32: { 'tests/b.test.ts': 9 } }))
    expect(loadSeconds(file, 'linux')).toEqual({ seconds: new Map([['tests/a.test.ts', 2.5]]), problem: null })
  })

  it('holds a well-formed committed table for every platform', () => {
    for (const platform of ['linux', 'win32', 'darwin']) expect(loadSeconds(SECONDS_TABLE_PATH, platform).problem).toBeNull()
  })

  it('refuses a shard index outside 1..count instead of running nothing', () => {
    const list = specsOf(['tests/a.test.ts'])
    expect(() => specsForShard(list, ROOT, 0, 6, new Map())).toThrow(RangeError)
    expect(() => specsForShard(list, ROOT, 7, 6, new Map())).toThrow(RangeError)
  })
})
