/** A stored `compact-doc` extract that does not carry the present version is never printed or kept; one that does is reused. Fixture provenance: HAND-DERIVED (headers as src/doc_compact.ts writes them, v1 being the header before secrets were masked). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compactversions-'))
const emitted: string[] = []

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR, configPath: () => path.join(DATA_DIR, 'config.toml') }
})
vi.mock('../src/emit.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, emit: (text: string) => void emitted.push(text) }
})
vi.mock('../src/stats.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, recordStat: () => undefined }
})

const { cmdCompactDoc } = await import('../src/config_commands.js')
const { compactPathFor, isCompactFresh, markCompactStale, readCompactBody } = await import('../src/doc_compact.js')
const { fingerprintContent } = await import('../src/fingerprint.js')
const { invalidateConfigCache } = await import('../src/config.js')

const TOKEN = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const DOC = '# Doc\n\nIntro sentence one. Intro sentence two.\n\n## Other\n\nplain text\n'

let file: string
let compactPath: string
let hash: string

beforeEach(() => {
  invalidateConfigCache()
  emitted.length = 0
  file = path.join(DATA_DIR, `doc-${Math.random().toString(36).slice(2)}.md`)
  fs.writeFileSync(file, DOC)
  compactPath = compactPathFor(file)
  fs.mkdirSync(path.dirname(compactPath), { recursive: true })
  hash = fingerprintContent(fs.readFileSync(file))
})

afterEach(() => {
  fs.rmSync(file, { force: true })
  fs.rmSync(compactPath, { force: true })
  invalidateConfigCache()
})

const STORED_WITHOUT_THE_PRESENT_VERSION: [string, (hash: string) => string][] = [
  ['the header before versions', (h) => `<!-- token-goat doc-compact source-hash:${h} source:d.md -->\n`],
  ['an older numbered version', (h) => `<!-- token-goat doc-compact v1 source-hash:${h} source:d.md -->\n`],
  ['a later numbered version', (h) => `<!-- token-goat doc-compact v3 source-hash:${h} source:d.md -->\n`],
  ['no header line', () => ''],
]

describe('a stored compact-doc extract without the present version', () => {
  for (const [name, header] of STORED_WITHOUT_THE_PRESENT_VERSION) {
    it(`is rebuilt, never printed, and replaced when the file held ${name}`, () => {
      fs.writeFileSync(compactPath, `${header(hash)}# Doc\ntoken ${TOKEN}\n`)
      cmdCompactDoc({ filePath: file, show: true })
      expect(emitted.join('\n')).not.toContain(TOKEN)
      const stored = fs.readFileSync(compactPath, 'utf-8')
      expect(stored).not.toContain(TOKEN)
      expect(stored.split('\n')[0]).toMatch(/^<!-- token-goat doc-compact v2 source-hash:\S+ source:.+ -->$/)
    })

    it(`is absent for the readers, and its file is gone once met, when the file held ${name}`, () => {
      fs.writeFileSync(compactPath, `${header(hash)}# Doc\ntoken ${TOKEN}\n`)
      expect(isCompactFresh(compactPath, file)).toBe(false)
      expect(fs.existsSync(compactPath)).toBe(false)
      fs.writeFileSync(compactPath, `${header(hash)}# Doc\ntoken ${TOKEN}\n`)
      expect(readCompactBody(compactPath)).toBeNull()
      expect(fs.existsSync(compactPath)).toBe(false)
      fs.writeFileSync(compactPath, `${header(hash)}# Doc\ntoken ${TOKEN}\n`)
      expect(markCompactStale(compactPath)).toBe(true)
      expect(fs.existsSync(compactPath)).toBe(false)
    })
  }

  it('leaves a stored extract of the present version in place and reuses it', () => {
    cmdCompactDoc({ filePath: file, force: true })
    const before = fs.readFileSync(compactPath, 'utf-8')
    emitted.length = 0
    cmdCompactDoc({ filePath: file, json: true })
    expect(JSON.parse(emitted.join('\n'))).toMatchObject({ rebuilt: false })
    expect(fs.readFileSync(compactPath, 'utf-8')).toBe(before)
    expect(isCompactFresh(compactPath, file)).toBe(true)
  })
})
