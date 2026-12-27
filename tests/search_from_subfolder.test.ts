import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { executeParallelSearch } from '../src/search/parallel_search.js'
import type * as PreflightModule from '../src/embed_preflight.js'
import type * as SemanticQueryModule from '../src/semantic_query.js'

vi.mock('../src/embed_preflight.js', async (importOriginal) => ({
  ...(await importOriginal<typeof PreflightModule>()),
  checkSemanticReadiness: async () => ({ status: 'ready', summary: 'ready' }),
}))
vi.mock('../src/semantic_query.js', async (importOriginal) => ({
  ...(await importOriginal<typeof SemanticQueryModule>()),
  searchSemantic: async () => [],
}))

// HAND-DERIVED: a package.json at the top marks the project root; the sibling package holds the only match.
const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function monorepo(): { root: string; here: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-sub-')))
  dirs.push(root)
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"mono"}\n')
  fs.mkdirSync(path.join(root, 'pkg-a'))
  fs.mkdirSync(path.join(root, 'pkg-b'))
  fs.writeFileSync(path.join(root, 'pkg-a', 'a.md'), '# Alpha\n\nNothing here.\n')
  fs.writeFileSync(path.join(root, 'pkg-b', 'b.md'), '# Beta\n\nThe quetzalcoatl relay lives in the sibling.\n')
  for (const f of ['pkg-a/a.md', 'pkg-b/b.md']) indexFileSync(path.join(root, f), globalDbPath())
  return { root, here: path.join(root, 'pkg-a') }
}

describe('search from a subfolder', () => {
  it('finds a match in a sibling package when no project is given', async () => {
    const { here } = monorepo()
    vi.spyOn(process, 'cwd').mockReturnValue(here)
    const summary = await executeParallelSearch({ query: 'quetzalcoatl', limit: 5, channels: ['text'] })
    expect(summary.results.map((r) => path.basename(r.filePath))).toEqual(['b.md'])
  })

  it('says how many indexed files lack embeddings when the semantic channel is ready', async () => {
    const { here } = monorepo()
    vi.spyOn(process, 'cwd').mockReturnValue(here)
    const summary = await executeParallelSearch({ query: 'quetzalcoatl', limit: 5, channels: ['semantic'] })
    expect(summary.notes?.map((n) => n.note).join('\n')).toContain('only 0 of 2 indexed files have embeddings')
  })
})
