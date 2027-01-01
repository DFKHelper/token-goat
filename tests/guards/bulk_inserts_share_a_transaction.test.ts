/** A test that writes many rows to a database commits each one on its own unless it opens a transaction, and every commit is a disk flush. That is unnoticeable on a fast disk and past the test limit on a slow one: loops of 500, 3000 and 4000 rows each timed out on a CI runner after passing locally. So a loop of 200 or more writes says `transaction` on one of the three lines above it, in the call or in a comment that names who opens it. Provenance: HAND-DERIVED rows below, in the shape of the loop that failed. */

// tg-no-regex-preload
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { trackedFiles } from '../helpers/tracked-files.js'
import { pinnedPopulation } from './population.js'

const TESTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const MIN_ROWS = 200
const LOOP = /^(\s*)for \(let \w+ = \d+; \w+ <=? ([\d_]+); [^)]*\)(.*)$/
const WRITE = /\.run\(|\.exec\((?:['"`])\s*(?:CREATE|INSERT|UPDATE|DELETE)\b/

/** The loops of `source` that write 200 rows or more: line number, and whether a transaction is named just above. */
function bulkWriteLoops(source: string): Array<{ line: number; shared: boolean }> {
  const lines = source.split(/\r?\n/)
  const found: Array<{ line: number; shared: boolean }> = []
  for (const [i, line] of lines.entries()) {
    const m = LOOP.exec(line)
    if (m === null || Number(m[2]!.replaceAll('_', '')) < MIN_ROWS) continue
    let body = m[3]!
    if (body.trimEnd().endsWith('{')) {
      for (let j = i + 1; j < lines.length && !lines[j]!.startsWith(`${m[1]!}}`); j++) body += `\n${lines[j]!}`
    }
    if (WRITE.test(body)) found.push({ line: i + 1, shared: /transaction/i.test(lines.slice(Math.max(0, i - 3), i).join('\n')) })
  }
  return found
}

function testFiles(): string[] {
  return trackedFiles({ pathspec: ['tests'] }).map((f) => f.slice('tests/'.length)).filter((f) => f.endsWith('.test.ts') && !f.includes('bulk_inserts_share'))
}

describe('a loop that writes many rows shares one transaction', () => {
  it('finds a bare loop in both forms, and leaves alone a shared, small or read-only one', () => {
    const bare = 'const s = db.prepare(q)\nfor (let i = 0; i < 4000; i++) s.run(i)'
    const block = 'for (let i = 0; i < 4_000; i++) {\n  const n = i\n  s.run(n)\n}'
    const shared = 'db.transaction(() => {\n  for (let i = 0; i < 4000; i++) s.run(i)\n})()'
    expect(bulkWriteLoops(bare)).toEqual([{ line: 2, shared: false }])
    expect(bulkWriteLoops(block)).toEqual([{ line: 1, shared: false }])
    expect(bulkWriteLoops(shared)).toEqual([{ line: 2, shared: true }])
    expect(bulkWriteLoops('for (let i = 0; i < 150; i++) s.run(i)')).toEqual([])
    expect(bulkWriteLoops('for (let i = 0; i < 4000; i++) {\n  out.push(i)\n}\ns.run(1)')).toEqual([])
  })

  it('holds for every test file', () => {
    const loops = testFiles().flatMap((f) => bulkWriteLoops(fs.readFileSync(path.join(TESTS_DIR, f), 'utf8')).map((l) => ({ ...l, at: `${f}::${l.line}` })))
    pinnedPopulation({ what: 'loops in tests that write 200 rows or more', items: loops.map((l) => l.at), floor: 5, mustInclude: ['stats_cut_answer_booking.test.ts', 'cli_doctor.test.ts'] })
    expect(loops.filter((l) => !l.shared).map((l) => l.at), 'wrap the loop in db.transaction(() => { ... })(), or name in a comment above it who opens the transaction').toEqual([])
  })
})
