import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { formatProjectMap, type ProjectMap } from '../src/baseline.js'
import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'

// HAND-DERIVED: a ProjectMap with no top symbols, over a real folder; the wording under test is baseline.ts's own.
const dirs: string[] = []

afterEach(() => {
  closeAllDbs()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function emptyMap(rootDir: string): ProjectMap {
  return { rootDir, fileCount: 1, languages: {}, topSymbols: [], recentFiles: [] } as unknown as ProjectMap
}

function folder(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-empty-')))
  dirs.push(root)
  return root
}

describe('formatProjectMap with no symbols to list', () => {
  it('does not advise indexing when the index holds this project already', () => {
    const root = folder()
    fs.writeFileSync(path.join(root, 'plain.txt'), 'just words, no symbols here\n')
    indexFileSync(path.join(root, 'plain.txt'), globalDbPath())
    const text = formatProjectMap(emptyMap(root))
    expect(text).toContain('## Top symbols: none')
    expect(text).not.toMatch(/no files indexed|token-goat index/)
  })

  it('still advises indexing when nothing of the project is indexed', () => {
    const text = formatProjectMap(emptyMap(folder()))
    expect(text).toContain('no files indexed for this project; run ')
  })
})
