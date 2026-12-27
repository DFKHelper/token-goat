/** Case 5: pythonSyntaxIssue sent the source to python on stdin and Python read it with the locale code page, so a valid UTF-8 identifier (café) was decoded as cp1252 and reported as a syntax error. Fixture provenance: HAND-DERIVED. The source text is written in the test and is valid Python 3 (a non-ASCII identifier is legal under PEP 3131); the broken control has no ambiguity. The assertion is on the verdict for the file, not on the decoder. */
import { describe, expect, it } from 'vitest'
import { findSyntaxError } from '../src/write_guards.js'

describe('python syntax check reads UTF-8 source (Case 5)', () => {
  it('accepts a valid file whose identifier is non-ASCII', () => {
    expect(findSyntaxError('/scratch/case5_valid.py', 'caf\u00e9 = 1\nprint(caf\u00e9)\n')).toBeNull()
  })

  it('still reports a genuinely broken file, so the interpreter ran', () => {
    const issue = findSyntaxError('/scratch/case5_broken.py', 'caf\u00e9 = = 1\n')
    expect(issue).not.toBeNull()
    expect(issue?.line, 'the error is on the only line of the file').toBe(1)
  })
})
