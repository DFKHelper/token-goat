/** planMarkdownOutline reads and parses the document once, however many runs it withholds. */
import type * as NodeFs from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const readCalls: string[] = []

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      readCalls.push(String(args[0]))
      return actual.readFileSync(...args)
    },
  }
})

const { planMarkdownOutline } = await import('../src/fold_structure.js')
type FoldRowT = { no: number; text: string; raw: string }

/** One withheld run per section; the H1 is the sixth heading OUTLINE_MIN_HEADINGS needs at 5 sections. */
function documentLines(sections: number): string[] {
  const lines: string[] = ['# Guide', '', 'Lead-in paragraph before the first section.', '']
  for (let i = 1; i <= sections; i++) {
    lines.push(`## Section ${i}`, '', `Body of section ${i}, first line of prose.`, `Body of section ${i}, second line of prose.`, '')
  }
  return lines
}

describe('planMarkdownOutline parses the document once however many runs it withholds', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tg-fold-locator-'))
  })
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function countDocumentReads(sections: number): { reads: number; folded: boolean } {
    const path = join(dir, `doc-${sections}.md`)
    const lines = documentLines(sections)
    writeFileSync(path, lines.join('\n'))
    const rows: FoldRowT[] = lines.map((text, i) => ({ no: i + 1, text, raw: `${i + 1}\t${text}` }))
    readCalls.length = 0
    const fold = planMarkdownOutline(rows, path, path, 100_000, 'aligned')
    const reads = readCalls.filter((p) => p === path).length
    return { reads, folded: fold !== null }
  }

  it('reads the document the same number of times for 5 and for 50 withheld runs', () => {
    const five = countDocumentReads(5)
    const fifty = countDocumentReads(50)
    expect(five.folded).toBe(true)
    expect(fifty.folded).toBe(true)
    expect(five.reads).toBeGreaterThan(0)
    expect(fifty.reads).toBe(five.reads)
  })
})
