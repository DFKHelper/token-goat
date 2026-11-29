/** Guard against the docs' OCR language count drifting from the shipped list. src/ocr_languages.ts owns SUPPORTED_OCR_LANG_CODES, and README.md and docs/ state how many languages OCR supports; nothing tied those numbers to the list until this test. It collects every "NN languages" or "NN pinned models" claim on a line that names OCR or tesseract in README.md and in every .md file under docs/, and requires each to equal the array's length exactly. It fails when it finds no claim at all, so a reworded doc cannot pass by dropping the number. CHANGELOG.md is history and is not scanned. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { SUPPORTED_OCR_LANG_CODES } from '../../src/ocr_languages.js'
import { pinnedPopulation } from './population.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** A line that names OCR or tesseract is the only kind of line whose counts are OCR language counts. */
const OCR_LINE_RE = /ocr|tesseract/i

/** The count and its noun: "16 languages", "16 OCR languages" or "16 pinned models". */
const COUNT_RE = /\b(\d+)\s+(?:pinned\s+|OCR\s+)?(?:languages|models)\b/gi

const SHIPPED_COUNT = SUPPORTED_OCR_LANG_CODES.length

interface Claim {
  readonly file: string
  readonly line: number
  readonly count: number
}

function scannedDocs(): string[] {
  const docs = fs
    .readdirSync(path.join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' })
    .filter((rel) => rel.endsWith('.md'))
    .map((rel) => `docs/${rel.split(path.sep).join('/')}`)
    .sort()
  return ['README.md', ...docs]
}

/** The claims in one file's lines, read paragraph by paragraph: a paragraph is a run of lines up to a blank line. */
function claimsIn(file: string, lines: readonly string[]): Claim[] {
  const claims: Claim[] = []
  let first = 0
  while (first < lines.length) {
    if (lines[first]!.trim() === '') {
      first++
      continue
    }
    let last = first
    while (last + 1 < lines.length && lines[last + 1]!.trim() !== '') last++
    claims.push(...claimsInParagraph(file, lines.slice(first, last + 1), first))
    first = last + 1
  }
  return claims
}

/** The claims that start in one paragraph, counted once on the line they start; a claim that crosses a break is read against the whole paragraph. */
function claimsInParagraph(file: string, paragraph: readonly string[], offset: number): Claim[] {
  const joined = paragraph.join(' ')
  const starts: number[] = []
  let at = 0
  for (const text of paragraph) {
    starts.push(at)
    at += text.length + 1
  }
  const claims: Claim[] = []
  for (const match of joined.matchAll(COUNT_RE)) {
    const start = match.index!
    const end = start + match[0].length
    let line = 0
    while (line + 1 < starts.length && starts[line + 1]! <= start) line++
    const text = paragraph[line]!
    if (!OCR_LINE_RE.test(end <= starts[line]! + text.length ? text : joined)) continue
    claims.push({ file, line: offset + line + 1, count: Number(match[1]) })
  }
  return claims
}

function findClaims(): Claim[] {
  const claims: Claim[] = []
  const docs = pinnedPopulation({
    what: 'OCR language claim docs',
    items: scannedDocs(),
    floor: 2,
    mustIncludeExact: ['README.md', 'docs/security.md'],
  })
  for (const file of docs) {
    claims.push(...claimsIn(file, fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/)))
  }
  return claims
}

const CLAIMS = findClaims()

describe('OCR language count / docs sync', () => {
  it('finds at least one OCR language count claim in README.md or docs/', () => {
    expect(
      CLAIMS.length,
      'No "NN languages" or "NN pinned models" claim on an OCR line in README.md or docs/. The wording changed ' +
      '(update COUNT_RE in tests/guards/ocr_language_claim_sync.test.ts) or the claim was removed (then delete this guard).'
    ).toBeGreaterThan(0)
  })

  it('states the shipped OCR language count at every claim', () => {
    for (const { file, line, count } of CLAIMS) {
      expect.soft(
        count,
        `${file}:${line} claims ${count} OCR languages, but src/ocr_languages.ts SUPPORTED_OCR_LANG_CODES lists ` +
        `${SHIPPED_COUNT}. Change the number on that line to ${SHIPPED_COUNT}, or add or remove the language in the source.`
      ).toBe(SHIPPED_COUNT)
    }
  })
})

describe('claimsIn reads a claim wrapped onto the next line', () => {
  it('counts a wrapped OCR claim once, on the line it starts', () => {
    // HAND-DERIVED: the wrap is written from the rule (number, line break, noun), not from the matcher.
    expect(claimsIn('docs/x.md', ['OCR runs through tesseract and supports 16', 'languages in this build.'])).toEqual([
      { file: 'docs/x.md', line: 1, count: 16 },
    ])
  })
  it('reads a wrapped claim whose OCR noun sits on the second line', () => {
    // HAND-DERIVED: the OCR word is on the line after the number, as the rule allows.
    expect(claimsIn('docs/x.md', ['Text recognition supports 9', 'OCR languages.'])).toEqual([
      { file: 'docs/x.md', line: 1, count: 9 },
    ])
  })
  it('does not count a wrapped claim whose pair names no OCR', () => {
    // HAND-DERIVED: a non-OCR figure split across a break is not an OCR claim.
    expect(claimsIn('docs/x.md', ['The parser knows 12', 'languages of its own.'])).toEqual([])
  })
  it('reads a claim wrapped over three lines of one paragraph, counted on the line it starts', () => {
    // HAND-DERIVED: the number starts the second line, the OCR word sits on the first, and no blank line separates them.
    expect(claimsIn('docs/x.md', ['Text recognition runs on tesseract and', 'supports 16', 'languages for each build.'])).toEqual([
      { file: 'docs/x.md', line: 2, count: 16 },
    ])
  })
  it('does not read a claim across a blank line', () => {
    // HAND-DERIVED: the blank line ends the paragraph, so the OCR word above it does not reach the claim below.
    expect(claimsIn('docs/x.md', ['Text recognition runs on tesseract.', '', 'It supports 16', 'languages.'])).toEqual([])
  })
  it('does not borrow OCR from the next line for a claim that ends on its own line', () => {
    // HAND-DERIVED: the claim ends on line one, which names no OCR, so the next line's OCR does not count it.
    expect(claimsIn('docs/x.md', ['The parser knows 12 languages', 'OCR is optional.'])).toEqual([])
  })
})
