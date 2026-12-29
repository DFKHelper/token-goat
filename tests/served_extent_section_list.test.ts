import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { servedExtents } = await import('../src/served_extent.js')

// HAND-DERIVED: the `section` command splits "A,B" into two headings unless a heading with that exact text exists (read_section.ts, runSection), then prints each section it resolved. The hook must book those printed ranges, not whatever the whole text "A,B" matches loosely.
const DOC = ['# Guide', '', '## Installation', 'Install text.', '', '## Usage', 'Use text.', '', '## Installation and Usage', 'Both text.', '', '## Notes, Caveats', 'Notes text.', ''].join('\n')

let dir = ''
let doc = ''

beforeAll(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-served-list-')))
  doc = path.join(dir, 'doc.md').replace(/\\/g, '/')
  fs.writeFileSync(doc, DOC)
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

async function extents(heading: string): Promise<Array<{ start: number; end: number }>> {
  const spec = `${doc}::${heading}`
  const out = await servedExtents('section', spec, `token-goat section "${spec}"`, null)
  return out.map((e) => ({ start: e.start, end: e.end }))
}

describe('servedExtents books each section a comma list printed', () => {
  it('records both listed sections and not the loosely matching third one', async () => {
    const got = await extents('Installation,Usage')
    const one = await extents('Installation')
    const two = await extents('Usage')
    expect(one).toHaveLength(1)
    expect(two).toHaveLength(1)
    expect(got).toEqual([...one, ...two])
    expect(got.some((e) => e.start === 9)).toBe(false)
  })

  it('a list with a space after the comma and a missing name books the one that printed', async () => {
    const one = await extents('Usage')
    expect(await extents('Usage, Nowhere')).toEqual(one)
  })

  it('a single heading is booked as before', async () => {
    const got = await extents('Usage')
    expect(got).toHaveLength(1)
    expect(got[0]!.start).toBe(6)
  })

  it('a single heading found by a loose match is booked as before', async () => {
    const got = await extents('Installation and')
    expect(got).toHaveLength(1)
    expect(got[0]!.start).toBe(9)
  })

  it('a heading that contains a comma is booked as one section', async () => {
    const got = await extents('Notes, Caveats')
    expect(got).toHaveLength(1)
    expect(got[0]!.start).toBe(12)
  })
})
