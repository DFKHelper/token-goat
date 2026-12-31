/** A denied file's text is never read by a text search, and the stderr a search prints does not depend on that text: a query that matches inside a denied file and a query that matches no file print the same line, and that line is a count. Before this, the omitted line appeared only when the query occurred in the denied file, so a caller could extend a query a character at a time and read the secret back through stderr. Provenance: HAND-DERIVED. The file names, words and the one-denied-file count are made up for this test; the expected line is the one the change defines. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { searchTextChannel } from '../src/search/parallel_search.js'
import type * as ReadCommandsModule from '../src/read_commands.js'
import type * as ReadDenyModule from '../src/read_deny.js'

// A file named denied-* is refused by a Read rule here; every other file keeps the real verdict.
vi.mock('../src/read_deny.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ReadDenyModule>()
  const refuse = (target: string): string | null => (path.basename(target).startsWith('denied-') ? `read refused: ${target}` : null)
  return {
    ...actual,
    readDenial: (target: string, ctx?: Parameters<typeof actual.readDenial>[1]) => refuse(target) ?? actual.readDenial(target, ctx),
    // The search asks one judge per sweep, so the same rule has to answer there.
    readDenialJudge: (ctx?: Parameters<typeof actual.readDenialJudge>[0]) => {
      const judge = actual.readDenialJudge(ctx)
      return (target: string) => refuse(target) ?? judge(target)
    },
  }
})

// The read primitive the search really uses (parallel_search.ts imports readFileText from read_commands.js): wrapped so every path it is asked to read is recorded and the real read still happens.
const readPaths = vi.hoisted(() => [] as string[])
vi.mock('../src/read_commands.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ReadCommandsModule>()
  return {
    ...actual,
    readFileText: (...args: Parameters<typeof actual.readFileText>) => {
      readPaths.push(String(args[0]))
      return actual.readFileText(...args)
    },
  }
})

const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function project(files: Record<string, string>): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-denied-')))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text)
    indexFileSync(path.join(dir, name), globalDbPath())
  }
  return dir
}

/** The stderr a text search writes for one query, captured from the stream the real emitter writes to. */
async function stderrFor(query: string, dir: string): Promise<string> {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  })
  try {
    await searchTextChannel(query, 5, dir)
  } finally {
    spy.mockRestore()
  }
  return chunks.join('')
}

describe('a text search never reads a denied file, and its stderr does not depend on the denied text', () => {
  it('prints the same line for a query inside a denied file and a query in no file', async () => {
    const dir = project({ 'a.md': 'quetzal here\n', 'denied-secret.md': 'the hunter2 password is swordfish\n' })
    const inside = await stderrFor('swordfish', dir)
    const nowhere = await stderrFor('zzznotinanyfile', dir)
    expect(inside).toBe(nowhere)
    expect(inside).toBe('[tg] omitted: 1 denied file not searched\n')
  })

  it('never asks the read primitive for a denied file, and does ask it for an allowed one', async () => {
    const dir = project({ 'a.md': 'quetzal here\n', 'denied-secret.md': 'quetzal swordfish\n' })
    readPaths.length = 0
    await searchTextChannel('quetzal', 5, dir)
    const names = readPaths.map((p) => path.basename(p))
    expect(names, 'positive control: the spy must see the allowed file').toContain('a.md')
    expect(names).not.toContain('denied-secret.md')
  })

  it('prints no omitted line for a project with no denied file', async () => {
    const dir = project({ 'a.md': 'quetzal here\n' })
    expect(await stderrFor('quetzal', dir)).not.toContain('omitted:')
    expect(await stderrFor('nowhere-at-all', dir)).not.toContain('omitted:')
  })

  it('leaves the matches in allowed files as they were', async () => {
    const dir = project({ 'a.md': 'quetzal here\n', 'denied-secret.md': 'quetzal swordfish\n' })
    const out = await searchTextChannel('quetzal', 5, dir)
    expect(out.hits.map((h) => [path.basename(h.filePath), h.lineStart])).toEqual([['a.md', 1]])
  })
})
