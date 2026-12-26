// Checks which paths `isPathUnderRoot` counts as inside a root, for drive roots and plain roots.

// Fixture provenance: HAND-DERIVED, computed from the path rules alone (no producer output involved).

import { describe, expect, it } from 'vitest'

import { isPathUnderRoot } from '../src/text_trace.js'

describe('isPathUnderRoot', () => {
  it('counts a frame below a Windows drive root as inside it', () => {
    expect(isPathUnderRoot('C:\\proj\\x', 'C:\\')).toBe(true)
    expect(isPathUnderRoot('C:\\', 'C:\\')).toBe(true)
  })

  it('counts a frame below a POSIX root as inside it', () => {
    expect(isPathUnderRoot('/src/x', '/')).toBe(true)
  })

  it('counts a frame below a root that ends in a separator as inside it', () => {
    expect(isPathUnderRoot('/proj/x', '/proj/')).toBe(true)
  })

  it('does not count a sibling that shares the root prefix', () => {
    expect(isPathUnderRoot('C:\\proj2\\x', 'C:\\proj')).toBe(false)
    expect(isPathUnderRoot('/proj2/x', '/proj')).toBe(false)
  })

  it('counts a frame below an ordinary root as inside it', () => {
    expect(isPathUnderRoot('C:\\proj\\x', 'C:\\proj')).toBe(true)
    expect(isPathUnderRoot('/proj/x', '/proj')).toBe(true)
  })
})
