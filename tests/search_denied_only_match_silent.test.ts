// Checks that a free-text query matching only inside a Read-denied file prints what a query matching nothing prints.

// Fixture provenance: HAND-DERIVED, a two-file project whose Read rule is written after the index holds the rows.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { executeParallelSearch } from '../src/search/parallel_search.js'

let proj = ''
let savedProjectDir: string | undefined

async function run(query: string): Promise<{ stderr: string; results: string[] }> {
  let stderr = ''
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk)
    return true
  })
  try {
    const summary = await executeParallelSearch({ query, limit: 5, projectRoot: proj, channels: ['symbol', 'heading', 'text'] })
    return { stderr, results: summary.results.map((r) => path.basename(r.filePath)) }
  } finally {
    spy.mockRestore()
  }
}

beforeAll(() => {
  proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-silent-')))
  fs.mkdirSync(path.join(proj, 'secrets'))
  fs.mkdirSync(path.join(proj, 'open'))
  fs.writeFileSync(path.join(proj, 'secrets', 'hidden.ts'), 'export function zorblax(): number {\n  return 1\n}\n')
  fs.writeFileSync(path.join(proj, 'open', 'other.ts'), 'export function quillwort(): number {\n  return 2\n}\n')
  for (const rel of ['secrets/hidden.ts', 'open/other.ts']) indexFileSync(path.join(proj, rel), globalDbPath())
  fs.mkdirSync(path.join(proj, '.claude'))
  fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(secrets/**)'] } }))
  savedProjectDir = process.env['CLAUDE_PROJECT_DIR']
  process.env['CLAUDE_PROJECT_DIR'] = proj
})

afterAll(() => {
  if (savedProjectDir === undefined) delete process.env['CLAUDE_PROJECT_DIR']
  else process.env['CLAUDE_PROJECT_DIR'] = savedProjectDir
  closeAllDbs()
  fs.rmSync(proj, { recursive: true, force: true })
})

describe('a free-text match inside a denied file leaves no trace', () => {
  it('prints the same stderr and results as a query that matches nothing', async () => {
    const hit = await run('zorblax')
    const miss = await run('nomatchqqq')
    expect(hit.results).toEqual([])
    expect(miss.results).toEqual([])
    expect(hit.stderr).toBe(miss.stderr)
  }, 60_000)
})
