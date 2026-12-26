import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildProjectMap, formatProjectMap } from '../src/baseline.js'
import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import { projectMapBriefingText, writeSavedProjectMap } from '../src/project_map_briefing.js'

// Every project here is a fresh temp folder; the symbol rows go into the isolated global index the run already points at.
let roots: string[] = []

function makeProject(denyRules: string[] | undefined): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-deny-')))
  roots.push(root)
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'secret.ts'), 'export function secretFn() { return 1 }\n')
  fs.writeFileSync(path.join(root, 'src', 'open.ts'), 'export function openFn() { return 2 }\n')
  if (denyRules !== undefined) {
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: denyRules } }))
  }
  for (const [name, file] of [
    ['secretFn', 'secret.ts'],
    ['openFn', 'open.ts'],
  ] as const) {
    getDb(globalDbPath())
      .prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${normalizePath(root)}/src/${file}`, name, 'function', 1, 1, `export function ${name}() { return 1 }`, '')
  }
  return root
}

beforeEach(() => {
  roots = []
})

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

describe('the project map leaves out files a read rule denies', () => {
  it('drops a denied file from the symbol list and from the recent files, and keeps the allowed one', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    const map = buildProjectMap(root, { compact: false, emitsJson: true })
    const names = map.topSymbols.map((s) => s.name)
    expect(names).toContain('openFn')
    expect(names).not.toContain('secretFn')
    expect(map.recentFiles).toContain('src/open.ts')
    expect(map.recentFiles).not.toContain('src/secret.ts')
    const text = formatProjectMap(map, false)
    expect(text).not.toContain('secretFn')
    expect(text).not.toContain('src/secret.ts')
  })

  it('a project with no read rules keeps the denied-looking file in its map', () => {
    const root = makeProject(undefined)
    const map = buildProjectMap(root, { compact: false, emitsJson: true })
    expect(map.topSymbols.map((s) => s.name)).toEqual(expect.arrayContaining(['secretFn', 'openFn']))
    expect(map.recentFiles).toEqual(expect.arrayContaining(['src/secret.ts', 'src/open.ts']))
  })

  it('a spawn briefing served from a map saved before the rule names neither the symbol nor the file', () => {
    const root = makeProject(undefined)
    const dataRoot = path.join(root, 'data')
    const now = Date.now()
    const savedText = [
      '# Project map: root',
      '## Top symbols',
      '- secretFn (function) — src/secret.ts:1-1',
      '- openFn (function) — src/open.ts:1-1',
      '## Recent files',
      '- src/secret.ts',
      '- src/open.ts',
    ].join('\n')
    writeSavedProjectMap(dataRoot, root, { createdAt: now, text: savedText })
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(src/secret.ts)'] } }))
    const briefing = projectMapBriefingText(dataRoot, root, now + 1_000)
    expect(briefing).toContain('openFn (function) — src/open.ts:1-1')
    expect(briefing).toContain('- src/open.ts')
    expect(briefing).not.toContain('secretFn')
    expect(briefing).not.toContain('src/secret.ts')
  })

  it('a saved entry with a 200 KB line still drops its denied line and keeps the others', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-deny-data-'))
    roots.push(dataRoot)
    const now = Date.now()
    const longLine = `- ${'-'.repeat(200_000)}`
    writeSavedProjectMap(dataRoot, root, { createdAt: now, text: ['## Recent files', '- src/open.ts', longLine, '- src/secret.ts'].join('\n') })
    const briefing = projectMapBriefingText(dataRoot, root, now + 1_000)
    expect(briefing).toContain('- src/open.ts')
    expect(briefing).not.toContain('src/secret.ts')
  })

  it('leaves out a line whose denied file name holds a spaced em dash, and keeps an allowed one with that sequence', () => {
    const root = makeProject(['Read(src/a — b.txt)'])
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-deny-data-'))
    roots.push(dataRoot)
    const now = Date.now()
    const savedText = [
      '## Top symbols',
      '- sym (function) — src/a — b.txt:1-1',
      '- keep (function) — src/a — c.ts:1-1',
      '## Recent files',
      '- src/a — b.txt',
      '- src/open.ts',
    ].join('\n')
    writeSavedProjectMap(dataRoot, root, { createdAt: now, text: savedText })
    const briefing = projectMapBriefingText(dataRoot, root, now + 1_000)
    expect(briefing).not.toContain('src/a — b.txt')
    expect(briefing).toContain('- src/open.ts')
    expect(briefing).toContain('keep (function) — src/a — c.ts:1-1')
  })

  it('leaves out a line with more em-dash segments than the check reads, and keeps the short lines', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-deny-data-'))
    roots.push(dataRoot)
    const now = Date.now()
    const manySegments = `- sym (function) — ${'x — '.repeat(40)}src/open.ts:1-1`
    writeSavedProjectMap(dataRoot, root, { createdAt: now, text: ['## Recent files', manySegments, '- src/open.ts'].join('\n') })
    const briefing = projectMapBriefingText(dataRoot, root, now + 1_000)
    expect(briefing).not.toContain('x — x — x')
    expect(briefing).toContain('- src/open.ts')
  })
})

// Inserts symbols with long bodies into one file, so they rank ahead of the short-bodied symbols in the other file.
function insertSymbols(root: string, file: string, names: string[], bodyLength: number): void {
  const body = `function x() { ${'y'.repeat(bodyLength)} }`
  for (const name of names) {
    getDb(globalDbPath())
      .prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${normalizePath(root)}/src/${file}`, name, 'function', 1, 1, body, '')
  }
}

describe('a read rule that drops symbols does not shorten the symbol list', () => {
  it('fills the top-symbol list from allowed files when denied symbols rank first', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    insertSymbols(root, 'secret.ts', ['deniedAlphaFn', 'deniedBetaFn', 'deniedGammaFn'], 5000)
    insertSymbols(root, 'open.ts', Array.from({ length: 12 }, (_, i) => `allowedFn${String(i).padStart(2, '0')}`), 10)
    const map = buildProjectMap(root, { compact: true, emitsJson: true })
    expect(map.topSymbols).toHaveLength(10)
    expect(map.topSymbols.every((s) => !s.filePath.endsWith('secret.ts'))).toBe(true)
  })

  it('runs one ranking query when no read rule is set', () => {
    const root = makeProject(undefined)
    insertSymbols(root, 'open.ts', ['allowedFn00', 'allowedFn01'], 10)
    const db = getDb(globalDbPath())
    const spy = vi.spyOn(db, 'prepare')
    buildProjectMap(root, { compact: true, emitsJson: true })
    const ranking = spy.mock.calls.filter(([sql]) => String(sql).includes('ROW_NUMBER() OVER'))
    expect(ranking).toHaveLength(1)
    spy.mockRestore()
  })

  it('runs a second ranking query only when a denied symbol was dropped', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    insertSymbols(root, 'secret.ts', ['deniedAlphaFn'], 5000)
    // Ten allowed rows make the first query full, which the refetch now requires (the brief's case A rule).
    insertSymbols(root, 'open.ts', Array.from({ length: 10 }, (_, i) => `allowedFn${String(i).padStart(2, '0')}`), 10)
    const db = getDb(globalDbPath())
    const spy = vi.spyOn(db, 'prepare')
    buildProjectMap(root, { compact: true, emitsJson: true })
    const ranking = spy.mock.calls.filter(([sql]) => String(sql).includes('ROW_NUMBER() OVER'))
    expect(ranking).toHaveLength(2)
    spy.mockRestore()
  })

  it('keeps refetching while the rows are denied, until the allowed symbols fill the compact list', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    insertSymbols(root, 'secret.ts', Array.from({ length: 25 }, (_, i) => `deniedFn${String(i).padStart(2, '0')}`), 5000)
    insertSymbols(root, 'open.ts', Array.from({ length: 12 }, (_, i) => `allowedFn${String(i).padStart(2, '0')}`), 10)
    const map = buildProjectMap(root, { compact: true, emitsJson: true })
    expect(map.topSymbols).toHaveLength(10)
    expect(map.topSymbols.every((s) => !s.filePath.endsWith('secret.ts'))).toBe(true)
  })

  it('says nothing is indexed only when the table is empty, never when every ranked row up to the bound is denied', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    // Bodies longer than makeProject's openFn (about 38 characters) so every denied row ranks above it.
    insertSymbols(root, 'secret.ts', Array.from({ length: 700 }, (_, i) => `deniedFn${String(i).padStart(3, '0')}`), 100)
    insertSymbols(root, 'open.ts', ['allowedFn00'], 1)
    const map = buildProjectMap(root, { compact: true, emitsJson: true })
    expect(map.topSymbols).toHaveLength(0)
    expect(formatProjectMap(map, true)).not.toContain('no files indexed')
  })

  it('runs no second ranking query when the table holds fewer rows than the limit', () => {
    const root = makeProject(['Read(src/secret.ts)'])
    insertSymbols(root, 'secret.ts', ['deniedAlphaFn', 'deniedBetaFn'], 5000)
    insertSymbols(root, 'open.ts', ['allowedFn00'], 10)
    const db = getDb(globalDbPath())
    const spy = vi.spyOn(db, 'prepare')
    buildProjectMap(root, { compact: true, emitsJson: true })
    const ranking = spy.mock.calls.filter(([sql]) => String(sql).includes('ROW_NUMBER() OVER'))
    expect(ranking).toHaveLength(1)
    spy.mockRestore()
  })
})
