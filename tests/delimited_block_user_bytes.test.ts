import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { decodeSource } from '../src/encoding.js'
import { stripDelimitedBlock, upsertDelimitedBlock, writeConfigText, writeJsonSettings } from '../src/util_config.js'

// FORMAT-DERIVED: the marker strings are copied from src/install.ts (CLAUDE_MD_BEGIN and CLAUDE_MD_END).
const BEGIN = '<!-- token-goat-begin -->'
const END = '<!-- token-goat-end -->'
const BLOCK = `${BEGIN}\nUse token-goat for reads.\n${END}`
// HAND-DERIVED: the UTF-16LE byte-order mark, written out as bytes.
const BOM16 = Buffer.from([0xff, 0xfe])

let TMP: string
beforeEach(() => {
  TMP = mkdtempSync(path.join(os.tmpdir(), 'tg-delimited-bytes-'))
})
afterEach(() => {
  rmSync(TMP, { recursive: true, force: true })
})

const fileAt = (name: string): string => path.join(TMP, name)

describe('delimited block writes keep the user file they edit', () => {
  it('keeps a UTF-16 file as UTF-16 through install, a second install and uninstall', () => {
    // HAND-DERIVED: a UTF-16LE file with its byte-order mark, built from the text by hand.
    const userText = 'Use the notes folder.\nSecond line.\n'
    const userBytes = Buffer.concat([BOM16, Buffer.from(userText, 'utf16le')])
    const p = fileAt('AGENTS.md')
    writeFileSync(p, userBytes)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(true)
    const installed = readFileSync(p)
    expect(installed.subarray(0, 2)).toEqual(BOM16)
    expect(decodeSource(installed)).toBe(`Use the notes folder.\nSecond line.\n\n${BLOCK}\n`)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(false)
    expect(readFileSync(p)).toEqual(installed)

    expect(stripDelimitedBlock(p, BEGIN, END)).toBe(true)
    expect(readFileSync(p)).toEqual(userBytes)
  })

  it('keeps the bytes of a Windows-1252 file outside the block through a round trip', () => {
    // HAND-DERIVED: Windows-1252 bytes for "Cafe" with an e-acute (0xE9), then curly quotes (0x93, 0x94).
    const userBytes = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x6e, 0x6f, 0x74, 0x65, 0x73, 0x94, 0x0a])
    const p = fileAt('CLAUDE.md')
    writeFileSync(p, userBytes)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(true)
    expect(readFileSync(p).subarray(0, userBytes.length)).toEqual(userBytes)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(false)
    expect(stripDelimitedBlock(p, BEGIN, END)).toBe(true)
    expect(readFileSync(p)).toEqual(userBytes)
  })

  it('writes an em dash into a Windows-1252 file as the single byte 0x97', () => {
    // HAND-DERIVED: Windows-1252 byte 0x97 is the em dash, U+2014; the 0xe9 byte makes the file non-UTF-8.
    const p = fileAt('CLAUDE.md')
    writeFileSync(p, Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]))

    expect(upsertDelimitedBlock(p, BEGIN, END, `${BEGIN}\nUse token-goat \u2014 for reads.\n${END}`)).toBe(true)
    const written = readFileSync(p)
    expect(written.includes(0x97)).toBe(true)
    expect(written.includes(Buffer.from('\u2014', 'utf8'))).toBe(false)
  })

  it('refuses to write a file it cannot read, and leaves it as it was', () => {
    // HAND-DERIVED: a directory at the file's path makes the read fail with an error other than "missing".
    const p = fileAt('CLAUDE.md')
    mkdirSync(p)

    expect(() => upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toThrow(/is unreadable/)
    expect(statSync(p).isDirectory()).toBe(true)
  })

  it('creates a missing file that holds only the block', () => {
    const p = fileAt('CLAUDE.md')

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(true)
    expect(readFileSync(p, 'utf8')).toBe(`${BLOCK}\n`)
  })

  it('keeps a UTF-16 config file as UTF-16 when a config writer rewrites it', () => {
    // HAND-DERIVED: a UTF-16LE config file with its byte-order mark, built from the text by hand.
    const p = fileAt('config.toml')
    writeFileSync(p, Buffer.concat([BOM16, Buffer.from('model = "x"\n', 'utf16le')]))

    writeConfigText(p, 'model = "y"\n')
    expect(readFileSync(p)).toEqual(Buffer.concat([BOM16, Buffer.from('model = "y"\n', 'utf16le')]))
  })

  it('keeps a UTF-16 settings file as UTF-16 when a JSON writer rewrites it', () => {
    // HAND-DERIVED: a UTF-16LE settings file with its byte-order mark, built from the text by hand.
    const p = fileAt('settings.json')
    writeFileSync(p, Buffer.concat([BOM16, Buffer.from('{"a":0}\n', 'utf16le')]))

    writeJsonSettings(p, { a: 1 })
    expect(readFileSync(p)).toEqual(Buffer.concat([BOM16, Buffer.from('{\n  "a": 1\n}\n', 'utf16le')]))
  })
})

describe('delimited block markers match whole lines and pair with their nearest partner', () => {
  it('keeps user text after a lone begin marker through a second install', () => {
    // HAND-DERIVED: a user file holding only a begin marker, the way a hand edit or a partial paste leaves it.
    const userText = `${BEGIN}\nMy own notes, kept below the stray marker.\n`
    const p = fileAt('AGENTS.md')
    writeFileSync(p, userText)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(true)
    const installed = readFileSync(p, 'utf8')
    expect(installed.startsWith(userText)).toBe(true)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(false)
    expect(readFileSync(p, 'utf8')).toBe(installed)
  })

  it('adds one block when a stray end marker sits above the install', () => {
    // HAND-DERIVED: a stray end marker left above where the block goes.
    const p = fileAt('AGENTS.md')
    writeFileSync(p, `Keep this line.\n${END}\n`)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(true)
    const installed = readFileSync(p, 'utf8')
    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(false)
    expect(readFileSync(p, 'utf8')).toBe(installed)
    expect(installed.split(BEGIN).length - 1).toBe(1)
  })

  it('strips only our block when a stray end marker sits above it', () => {
    // HAND-DERIVED: a stray end marker above our block; the stray marker is user text and stays.
    const p = fileAt('AGENTS.md')
    writeFileSync(p, `${END}\n\n${BLOCK}\n`)

    expect(stripDelimitedBlock(p, BEGIN, END)).toBe(true)
    expect(readFileSync(p, 'utf8')).toBe(`${END}\n`)
  })

  it('ignores a marker quoted inside a sentence of user text', () => {
    // HAND-DERIVED: user prose that names the marker mid-line; it is not a marker line.
    const userText = `Remove the ${BEGIN} line before editing.\n`
    const p = fileAt('AGENTS.md')
    writeFileSync(p, userText)

    expect(upsertDelimitedBlock(p, BEGIN, END, BLOCK)).toBe(true)
    expect(stripDelimitedBlock(p, BEGIN, END)).toBe(true)
    expect(readFileSync(p, 'utf8')).toBe(userText)
  })
})
