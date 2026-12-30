/** `run --cwd C:/x npm test` must fence at `npm`, not at the folder the program flag names: the fence went before `C:/x`, so the wrapper tried to run the folder as a command. Provenance: HAND-DERIVED argv lists from the option table in src/cli.ts (PROGRAM_VALUE_OPTIONS, WRAPPER_VALUE_FLAGS); the argv is the same on Claude Code, Codex and Copilot CLI because the fence runs in the CLI after the host hook has rewritten the line. */
import { describe, expect, it } from 'vitest'

import { fenceWrappedCommand } from '../src/cli.js'

const head = ['node', 'token-goat']

describe('fenceWrappedCommand skips the value of a program flag given after the verb', () => {
  it.each([
    [['run', '--cwd', 'C:/x', 'npm', 'test'], ['run', '--cwd', 'C:/x', '--', 'npm', 'test']],
    [['run', '--notice', 'hello', 'npm', 'test'], ['run', '--notice', 'hello', '--', 'npm', 'test']],
    [['bash', '--cwd', 'C:/x', '-f', 'tests', 'pytest', '-v'], ['bash', '--cwd', 'C:/x', '-f', 'tests', '--', 'pytest', '-v']],
    [['compress', '--timeout', '30', '--cwd', 'C:/x', 'pytest', '-v'], ['compress', '--timeout', '30', '--cwd', 'C:/x', '--', 'pytest', '-v']],
  ])('%j', (tail, fenced) => {
    expect(fenceWrappedCommand([...head, ...tail])).toEqual([...head, ...fenced])
  })

  it.each([
    [['run', '--cwd=C:/x', 'npm', 'test'], ['run', '--cwd=C:/x', '--', 'npm', 'test']],
    [['--cwd', 'C:/x', 'run', 'npm', 'test'], ['--cwd', 'C:/x', 'run', '--', 'npm', 'test']],
    [['run', 'npm', 'test', '--cwd', 'C:/x'], ['run', '--', 'npm', 'test', '--cwd', 'C:/x']],
    [['run', '--', 'npm', 'test'], ['run', '--', 'npm', 'test']],
    [['stats', '--cwd', 'C:/x'], ['stats', '--cwd', 'C:/x']],
  ])('%j keeps its earlier result', (tail, fenced) => {
    expect(fenceWrappedCommand([...head, ...tail])).toEqual([...head, ...fenced])
  })
})
