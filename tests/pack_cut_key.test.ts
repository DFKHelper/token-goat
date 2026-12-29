// Regression: `token-goat pack` sent the finished bundle through redactReadText as ONE text, so a lone private-key marker quoted in one file hid every file after it (a lone start marker) or before it (a lone end marker) while the command reported success. Each file and the instruction text are now redacted alone, and the header token count describes what is printed. Provenance: HAND-DERIVED. The marker lines follow RFC 7468 and are built from parts at run time; the file contents and expected survivors are written by hand, independent of the redactor.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdPack } from '../src/cli_diagnostics.js'
import { estimateTokens } from '../src/overflow_guard.js'

const BEGIN = '-----BEGIN RSA PRIVATE ' + 'KEY-----'
const END = '-----END RSA PRIVATE ' + 'KEY-----'
const body = (name: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${name}${i}`.padEnd(64, 'A'))

function capture(fn: () => void): string {
  let stdout = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = () => true
  try {
    fn()
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
  return stdout
}

let dir: string
let cwd: string

beforeEach(() => {
  cwd = process.cwd()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-cut-'))
  process.chdir(dir)
})

afterEach(() => {
  process.chdir(cwd)
  fs.rmSync(dir, { recursive: true, force: true })
})

function write(name: string, lines: string[]): void {
  fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n')
}

function pack(format: string | undefined, extra: { instruction?: string[] } = {}): string {
  const opts: Parameters<typeof cmdPack>[1] = {}
  if (format !== undefined) opts.format = format
  if (extra.instruction !== undefined) {
    write('instr.md', extra.instruction)
    opts.instructionFile = path.join(dir, 'instr.md')
  }
  return capture(() => cmdPack(['one.txt', 'two.txt', 'three.txt'], opts))
}

const FORMATS: Array<string | undefined> = [undefined, 'xml', 'text']

describe('pack: a cut key in one file stays in that file', () => {
  for (const format of FORMATS) {
    const label = format ?? 'markdown'

    it(`${label}: a lone start marker hides that file from the marker on, the others stay whole`, () => {
      write('one.txt', ['FIRSTFILE_LINE'])
      write('two.txt', ['before_marker', BEGIN, ...body('CUTSTART', 3)])
      write('three.txt', ['THIRDFILE_LINE'])
      const text = pack(format)
      expect(text).toContain('FIRSTFILE_LINE')
      expect(text).toContain('THIRDFILE_LINE')
      expect(text).toContain('before_marker')
      expect(text).not.toContain('CUTSTART')
      expect(text).not.toContain(BEGIN)
    })

    it(`${label}: a lone end marker hides that file up to the marker, the others stay whole`, () => {
      write('one.txt', ['FIRSTFILE_LINE'])
      write('two.txt', [...body('CUTEND', 3), END, 'after_marker'])
      write('three.txt', ['THIRDFILE_LINE'])
      const text = pack(format)
      expect(text).toContain('FIRSTFILE_LINE')
      expect(text).toContain('THIRDFILE_LINE')
      expect(text).toContain('after_marker')
      expect(text).not.toContain('CUTEND')
      expect(text).not.toContain(END)
    })

    it(`${label}: a whole key in one file is still hidden`, () => {
      write('one.txt', ['FIRSTFILE_LINE'])
      write('two.txt', ['x', BEGIN, ...body('WHOLEKEY', 3), END, 'y'])
      write('three.txt', ['THIRDFILE_LINE'])
      const text = pack(format)
      expect(text).toContain('FIRSTFILE_LINE')
      expect(text).toContain('THIRDFILE_LINE')
      expect(text).not.toContain('WHOLEKEY')
    })

    it(`${label}: a key cut at the end of a file by its size is hidden and the next file stays readable`, () => {
      write('one.txt', ['FIRSTFILE_LINE', BEGIN, ...body('TAILCUT', 2)])
      write('two.txt', ['SECONDFILE_LINE'])
      write('three.txt', ['THIRDFILE_LINE'])
      const text = pack(format)
      expect(text).toContain('SECONDFILE_LINE')
      expect(text).toContain('THIRDFILE_LINE')
      expect(text).not.toContain('TAILCUT')
    })

    it(`${label}: a lone end marker in the instruction text leaves every file readable`, () => {
      write('one.txt', ['FIRSTFILE_LINE'])
      write('two.txt', ['SECONDFILE_LINE'])
      write('three.txt', ['THIRDFILE_LINE'])
      const text = pack(format, { instruction: ['say hello', ...body('INSTRCUT', 2), END, 'then stop'] })
      expect(text).toContain('FIRSTFILE_LINE')
      expect(text).toContain('SECONDFILE_LINE')
      expect(text).toContain('THIRDFILE_LINE')
      expect(text).toContain('then stop')
      expect(text).not.toContain('INSTRCUT')
    })

    it(`${label}: a text with no marker is unchanged`, () => {
      write('one.txt', ['FIRSTFILE_LINE'])
      write('two.txt', ['SECONDFILE_LINE'])
      write('three.txt', ['THIRDFILE_LINE'])
      const text = pack(format, { instruction: ['plain instruction'] })
      for (const word of ['FIRSTFILE_LINE', 'SECONDFILE_LINE', 'THIRDFILE_LINE', 'plain instruction']) expect(text).toContain(word)
    })
  }

  it('the header token count describes the printed files, not the hidden text', () => {
    write('one.txt', ['FIRSTFILE_LINE'])
    write('two.txt', ['x', BEGIN, ...body('BIGBODY', 400), END])
    write('three.txt', ['THIRDFILE_LINE'])
    const text = pack(undefined)
    const header = /~([\d,]+) tokens/.exec(text)
    expect(header).not.toBeNull()
    const total = Number((header as RegExpExecArray)[1]?.replace(/,/g, ''))
    const rows = [...text.matchAll(/^> \| \d+ \| `[^`]+` \| [\d,]+ \| ([\d,]+) \|$/gm)].map((m) => Number(m[1]?.replace(/,/g, '')))
    expect(rows).toHaveLength(3)
    expect(total).toBe(rows.reduce((a, b) => a + b, 0))
    // One placeholder per key line (BEGIN, 400 body lines, END) replaces the raw lines, so the middle file costs exactly what its printed text costs.
    const printed = ['x', ...Array.from({ length: 402 }, () => '[REDACTED:private_key_block]')].join('\n') + '\n'
    expect(rows[1]).toBe(estimateTokens(printed))
  })
})
