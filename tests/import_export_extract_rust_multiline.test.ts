/** A Rust `use` group spread over several lines names every module in it. */
// Provenance: FORMAT-DERIVED. The use-declaration forms are from https://doc.rust-lang.org/reference/items/use-declarations.html (nested groups, `self`, `as` renames, comments between items); the expected targets are written by hand.
import { describe, expect, it } from 'vitest'

import { extractImports } from '../src/import_export_extract.js'

describe('extractImports on a multi-line Rust use group', () => {
  it('lists every name of a group written one item per line', () => {
    const src = ['use std::{', '    fs,', '    io::{self, Read},', '    path::Path as P,', '};', 'use crate::util;', ''].join('\n')
    expect(extractImports(src, '.rs')).toEqual(['std::fs', 'std::io', 'std::io::Read', 'std::path::Path', 'crate::util'])
  })

  it('skips a comment between items and keeps a visibility prefix', () => {
    const src = ['pub use a::b::{', '    // the first', '    c,', '    d, // second', '};', ''].join('\n')
    expect(extractImports(src, '.rs')).toEqual(['a::b::c', 'a::b::d'])
  })

  it('still reads a single-line group and a plain use', () => {
    expect(extractImports('use std::{fs, io};\nuse a::b;\n', '.rs')).toEqual(['std::fs', 'std::io', 'a::b'])
  })

  it('does not swallow the lines after an unclosed group', () => {
    const src = ['use broken::{', '    a,', 'use after::ok;', ''].join('\n')
    expect(extractImports(src, '.rs')).toContain('after::ok')
  })
})
