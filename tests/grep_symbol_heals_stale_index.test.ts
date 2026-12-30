/** `grep --symbol` names the function a hit sits in from the index, so a file edited since it was indexed must be reindexed first or the wrong function is named. Fixture provenance: HAND-DERIVED (small TypeScript files written here; the expected names are read off the line numbers by hand). */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runGrep } from '../src/read_commands.js'

interface Item {
  file: string
  line: number
  symbol: { name: string } | null
}

let root: string
let origCwd: string

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-grep-heal-')))
  origCwd = process.cwd()
  process.chdir(root)
})

afterAll(() => {
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function write(name: string, text: string): string {
  const file = join(root, name)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text, 'utf-8')
  return file
}

const BEFORE = 'export function oldName(): number {\n  return 1\n}\nexport function beta(): number {\n  return 2\n}\n'
// The same file after the first function was renamed and given the marker line.
const AFTER = 'export function alpha(): number {\n  return 1 // marker\n}\nexport function beta(): number {\n  return 2\n}\n'

async function grepJson(dir: string): Promise<{ items: Item[]; err: string }> {
  let out = ''
  let err = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((out += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((err += String(c)), true)) as typeof process.stderr.write
  const origWarn = console.warn
  console.warn = (...a: unknown[]) => {
    err += `${a.join(' ')}\n`
  }
  try {
    expect(runGrep({ pattern: 'marker', symbol: true, json: true, path: dir, projectRoot: root })).toBe(0)
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
    console.warn = origWarn
  }
  return { items: (JSON.parse(out) as { items: Item[] }).items, err }
}

describe('grep --symbol names the function from the current file', () => {
  it('reindexes an edited file before naming the enclosing function', async () => {
    const file = write('edited/a.ts', BEFORE)
    indexFileSync(normalizePath(file))
    write('edited/a.ts', AFTER)
    const { items } = await grepJson(join(root, 'edited'))
    expect(items).toHaveLength(1)
    expect(items[0]?.symbol?.name).toBe('alpha')
  })

  it('indexes a file that was never indexed and names its function', async () => {
    write('fresh/b.ts', AFTER)
    const { items } = await grepJson(join(root, 'fresh'))
    expect(items).toHaveLength(1)
    expect(items[0]?.symbol?.name).toBe('alpha')
  })

  it('gives a stale file past the 25-file check cap no name, and says so', async () => {
    const total = 27
    for (let i = 0; i < total; i++) {
      const name = `many/f${String(i).padStart(2, '0')}.ts`
      indexFileSync(normalizePath(write(name, BEFORE)))
      write(name, AFTER)
    }
    const { items, err } = await grepJson(join(root, 'many'))
    expect(items).toHaveLength(total)
    const named = items.filter((i) => i.symbol !== null)
    const unnamed = items.filter((i) => i.symbol === null)
    expect(named).toHaveLength(25)
    expect(unnamed).toHaveLength(total - 25)
    for (const i of named) expect(i.symbol?.name).toBe('alpha')
    expect(err).toContain('2 files')
    expect(err).toContain('no name')
  })
})
