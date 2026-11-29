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

function findClaims(): Claim[] {
  const claims: Claim[] = []
  const docs = pinnedPopulation({
    what: 'OCR language claim docs',
    items: scannedDocs(),
    floor: 2,
    mustIncludeExact: ['README.md', 'docs/security.md'],
  })
  for (const file of docs) {
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/)
    lines.forEach((text, index) => {
      if (!OCR_LINE_RE.test(text)) return
      for (const match of text.matchAll(COUNT_RE)) {
        claims.push({ file, line: index + 1, count: Number(match[1]) })
      }
    })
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
