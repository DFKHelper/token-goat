import { describe, expect, it } from 'vitest'

import { extractExportNames } from '../src/import_export_extract.js'

// Provenance: HAND-DERIVED. Each source is written out here and the expected names are read off it by hand, not off the extractor.
const TICK = String.fromCharCode(96)

describe('exports after JSX text', () => {
  it.each([
    ['one odd backtick', `export const A = () => <p>odd ${TICK} one</p>\nexport const B = 1\n`],
    ['a glob', `export const A = () => <p>src/*.ts</p>\nexport const B = 1\n`],
    ['a glob followed by a doc comment', `export const A = () => <p>src/*.ts</p>\nexport const B = 1\n/** doc */\nexport const C = 2\n`],
    ['an apostrophe', `export const A = () => <p>don't</p>\nexport const B = 1\n`],
    ['a URL', `export const A = () => <p>http://x.test</p>\nexport const B = 1\n`],
  ])('keeps the exports after %s in a .tsx file', (_name, src) => {
    const names = extractExportNames(src, '.tsx')
    expect(names.slice(0, 2)).toEqual(['A', 'B'])
    expect(extractExportNames(src, '.jsx').slice(0, 2)).toEqual(['A', 'B'])
  })

  it('keeps the export after a glob followed by a doc comment, including C', () => {
    const src = `export const A = () => <p>src/*.ts</p>\nexport const B = 1\n/** doc */\nexport const C = 2\n`
    expect(extractExportNames(src, '.tsx')).toEqual(['A', 'B', 'C'])
  })

  it('still gives no name for text inside a real multi-line template', () => {
    const src = `export const A = ${TICK}\nexport const X = 1\n${TICK}\nexport const B = 1\n`
    expect(extractExportNames(src, '.tsx')).toEqual(['A', 'B'])
    expect(extractExportNames(src, '.ts')).toEqual(['A', 'B'])
  })

  it('still gives no name for text inside a real multi-line comment', () => {
    const src = `/*\nexport const X = 1\n*/\nexport const A = 1\n`
    expect(extractExportNames(src, '.tsx')).toEqual(['A'])
    expect(extractExportNames(src, '.ts')).toEqual(['A'])
  })
})

describe('comments inside an export list', () => {
  it('reads a name after a // comment on a line of the list', () => {
    expect(extractExportNames('export { a, // old, b\n  c }\n', '.ts')).toEqual(['a', 'c'])
  })

  it('reads a name after a block comment inside the list', () => {
    expect(extractExportNames('export { a, /* old, b */ c }\n', '.ts')).toEqual(['a', 'c'])
  })

  it('reads a name after a multi-line block comment inside the list', () => {
    expect(extractExportNames('export { a, /* old,\n b */\n c }\n', '.ts')).toEqual(['a', 'c'])
  })

  it('still reads a quoted export name', () => {
    expect(extractExportNames('export { a as "b-c", d }\n', '.ts')).toEqual(['"b-c"', 'd'])
  })
})
