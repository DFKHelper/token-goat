/** `compact-doc` reads a UTF-16 document as text and still masks a secret in it. Provenance: HAND-DERIVED, the document is plain text re-encoded as UTF-16LE with the FF FE mark, as PowerShell 5.1 redirection writes it (no capture taken). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compactdoc16-'))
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
const { compactDoc } = await import('../src/doc_compact.js')
const { invalidateConfigCache } = await import('../src/config.js')

const SECRET = 'hunter2hunter2xyz'
const DOC =
  `# Doc\n\nIntro sentence one. Intro sentence two.\n\n## Keys\n\n` +
  `The database password = ${SECRET} is set here.\n\n## Other\n\nplain text\n`

let file: string

beforeEach(() => {
  invalidateConfigCache()
  emitted.length = 0
  file = path.join(DATA_DIR, `doc-${Math.random().toString(36).slice(2)}.md`)
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(DOC, 'utf16le')]))
})

afterEach(() => {
  fs.rmSync(file, { force: true })
})

describe('compact-doc over a UTF-16 document', () => {
  it('--show prints readable text with the secret hidden', () => {
    cmdCompactDoc({ filePath: file, show: true, force: true })
    const shown = emitted.join('\n')
    expect(shown).not.toContain('\0')
    expect(shown).toContain('Intro sentence one')
    expect(shown).not.toContain(SECRET)
  })

  it('--heading finds the section', () => {
    cmdCompactDoc({ filePath: file, heading: 'Other' })
    expect(emitted.join('\n')).toContain('plain text')
  })

  it('compactDoc finds the section', () => {
    expect(compactDoc(file, 'Other')).toContain('plain text')
  })
})
