// Fixture provenance: HAND-DERIVED -- a one-line Python file with a syntax error, typed by hand; the interpreter spawn is stubbed, so no Python runs.
import * as os from 'node:os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { findSyntaxError } from '../src/write_guards.js'

const spawned = vi.hoisted(() => [] as Array<{ command: string; cwd: string | undefined }>)

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    spawnSync: (command: string, _args: readonly string[], options: { cwd?: string }) => {
      spawned.push({ command, cwd: options.cwd })
      return { status: 0, stdout: '', error: undefined }
    },
  }
})

describe('findSyntaxError runs the Python checker from a neutral directory', () => {
  beforeEach(() => {
    spawned.length = 0
  })

  it('starts python with cwd set to the temp directory, so a bare python name cannot resolve to a binary planted in the project', () => {
    expect(findSyntaxError('/proj/a.py', 'def f(:\n')).toBeNull()
    expect(spawned.length).toBeGreaterThan(0)
    expect(spawned[0]?.cwd).toBe(os.tmpdir())
  })
})
