/** Case 5: pythonSyntaxIssue sent the source to python on stdin and Python read it with the locale code page, so a valid UTF-8 identifier (café) was decoded as cp1252 and reported as a syntax error. Fixture provenance: HAND-DERIVED. The source text is written in the test and is valid Python 3 (a non-ASCII identifier is legal under PEP 3131); the broken control has no ambiguity. The assertion is on the verdict for the file, not on the decoder. */
import type * as ChildProcessModule from 'node:child_process'
import type { SpawnSyncOptions } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { checkWithRealPython, seamSpawnSync } from './helpers/python_interpreter_seam.js'
import { findSyntaxError } from '../src/write_guards.js'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>()
  return {
    ...actual,
    spawnSync: (command: string, args: readonly string[], options: SpawnSyncOptions) =>
      seamSpawnSync(actual.spawnSync, command, args, options),
  }
})

describe('python syntax check reads UTF-8 source (Case 5)', () => {
  it('accepts a valid file whose identifier is non-ASCII', () => {
    // Provenance: CAPTURE -- status 0 comes from the real interpreter compiling the file; null is trusted only with that answer.
    const { value, answers } = checkWithRealPython(() => findSyntaxError('/scratch/case5_valid.py', 'caf\u00e9 = 1\nprint(caf\u00e9)\n'))
    expect(answers.some((answer) => answer.status === 0), 'an interpreter answered 0').toBe(true)
    expect(value).toBeNull()
  })

  it('still reports a genuinely broken file, so the interpreter ran', () => {
    // Provenance: CAPTURE -- the verdict comes from a real interpreter's answer; the row fails unless one answered.
    const { value: issue, answers } = checkWithRealPython(() => findSyntaxError('/scratch/case5_broken.py', 'caf\u00e9 = = 1\n'))
    expect(answers.some((answer) => answer.errorCode === undefined && answer.status !== null), 'an interpreter answered').toBe(true)
    expect(issue).not.toBeNull()
    expect(issue?.line, 'the error is on the only line of the file').toBe(1)
  })
})
