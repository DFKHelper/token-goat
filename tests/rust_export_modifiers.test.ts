/** A Rust export names the item, not the modifier written before the item word. */
// Provenance: FORMAT-DERIVED. The modifier order (const, async, unsafe, extern "ABI", then fn) is from https://doc.rust-lang.org/reference/items/functions.html; the expected names are written by hand.
import { describe, expect, it } from 'vitest'

import { extractExportNames } from '../src/import_export_extract.js'

describe('extractExportNames on Rust modifiers', () => {
  it.each([
    ['pub const fn new() {}', 'new'],
    ['pub async fn fetch() {}', 'fetch'],
    ['pub unsafe fn raw() {}', 'raw'],
    ['pub const unsafe fn raw_const() {}', 'raw_const'],
    ['pub async unsafe fn both() {}', 'both'],
    ['pub extern "C" fn callback() {}', 'callback'],
    ['pub unsafe extern "C" fn ffi() {}', 'ffi'],
    ['pub const unsafe extern "C" fn all_of_them() {}', 'all_of_them'],
    ['pub static mut COUNTER: u32 = 0;', 'COUNTER'],
    ['pub static NAME: &str = "x";', 'NAME'],
    ['pub const MAX: u32 = 1;', 'MAX'],
    ['pub(crate) const fn scoped() {}', 'scoped'],
  ])('%s exports %s', (line, name) => {
    expect(extractExportNames(line, '.rs')).toEqual([name])
  })
})
