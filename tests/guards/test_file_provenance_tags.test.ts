/** Test files that read a fixture carry a provenance tag; pinned headers keep it in the first 40 lines. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const TESTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TAG = /CAPTURE|FORMAT-DERIVED|HAND-DERIVED/
// Reads a fixture: a read call naming a fixtures path or FIXTURE_DIR, or a readFixture/loadFixture-style call.
const FIXTURE_READ = /(readFileSync|readFile|readdirSync|readJson|createReadStream|cpSync)\([^)]*(fixtures|FIXTURES?_DIR)|\b(read|load|open|get)\w*[Ff]ixture\w*\(/
const HEADER_LINES = 40
// Header-tagged files that must keep their tag: losing it drops them from the population and fails mustInclude.
const PINNED_HEADER_FILES = ['tests/hook_watchdog.test.ts', 'tests/stray_residents_deadline.test.ts']

function headerHasTag(text: string): boolean {
  return TAG.test(text.split('\n').slice(0, HEADER_LINES).join('\n'))
}

function readsFixture(text: string): boolean {
  return FIXTURE_READ.test(text)
}

function testFiles(): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = []
  for (const dir of [TESTS, path.join(TESTS, 'guards')]) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.test.ts')) continue
      const abs = path.join(dir, name)
      out.push({ rel: path.relative(TESTS, abs).split(path.sep).join('/'), text: fs.readFileSync(abs, 'utf8') })
    }
  }
  return out
}

describe('provenance tags on test files', () => {
  it('every test file that reads a fixture carries a CAPTURE, FORMAT-DERIVED or HAND-DERIVED tag', () => {
    const readers = pinnedPopulation({
      what: 'tests/*.test.ts and tests/guards/*.test.ts files that read a fixture',
      items: testFiles().filter((f) => readsFixture(f.text)).map((f) => `tests/${f.rel}`),
      floor: 15,
    })
    const untagged = testFiles()
      .filter((f) => readers.includes(`tests/${f.rel}`) && !TAG.test(f.text))
      .map((f) => `tests/${f.rel}`)
    expect(untagged, 'fixture-reading test files with no provenance tag').toEqual([])
  })

  it('pinned test headers keep their provenance tag within the first 40 lines', () => {
    pinnedPopulation({
      what: 'test files whose first 40 lines carry a provenance tag',
      items: testFiles().filter((f) => headerHasTag(f.text)).map((f) => `tests/${f.rel}`),
      floor: 900,
      mustInclude: PINNED_HEADER_FILES,
    })
  })

  it('negative control: a header tag past line 40 does not count, and a near-miss read is not a fixture read', () => {
    const late = `${'// filler\n'.repeat(40)}// CAPTURE late tag\n`
    expect(headerHasTag(late)).toBe(false)
    expect(headerHasTag('/** HAND-DERIVED from the spec */\n')).toBe(true)
    expect(readsFixture("fs.readFileSync(path.join(HERE, 'fixtures', 'a.gz'))")).toBe(true)
    expect(readsFixture("fs.readFileSync(path.join(HERE, 'data', 'a.json'))")).toBe(false)
    expect(readsFixture("const text = readFixture('a.json')")).toBe(true)
    expect(readsFixture("const text = loadFixtureText('a.json')")).toBe(true)
    expect(readsFixture('const count = fixtureCount(rows)')).toBe(false)
  })
})
