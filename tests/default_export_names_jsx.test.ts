/** Regression: a .tsx or .jsx file was read as plain script for its default export, so JSX text such as `image/*` or a lone backtick hid `export default App`. Provenance: HAND-DERIVED, the sources are written from the JSX grammar (text between tags is not code) and the expected names are read off them, not off the extractor. */
import { describe, expect, it } from 'vitest'

import { defaultExportNames } from '../src/import_export_extract.js'

const WITH_SLASH_STAR = ['export function Upload() {', '  return <input accept="x"><b>image/*</b></input>', '}', 'export default Upload', '/** The page. */', ''].join('\n')
const WITH_BACKTICK = ['export function Note() {', '  return <p>it`s here</p>', '}', 'export default Note', 'const tag = `x`', ''].join('\n')

describe('defaultExportNames in a JSX file', () => {
  it.each(['.tsx', '.jsx', '.TSX'])('finds the default export after JSX text holding image/* in %s', (ext) => {
    expect(defaultExportNames(WITH_SLASH_STAR, ext)).toEqual(['Upload'])
  })

  it.each(['.tsx', '.jsx'])('finds the default export after JSX text holding a lone backtick in %s', (ext) => {
    expect(defaultExportNames(WITH_BACKTICK, ext)).toEqual(['Note'])
  })

  it('still reads a plain .ts file as script', () => {
    expect(defaultExportNames('export default function App() {}\n', '.ts')).toEqual(['App'])
  })
})
