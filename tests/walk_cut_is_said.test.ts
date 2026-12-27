/** `todo` and `conflicts` say so when the file walk stopped at its ceiling, so a cut list does not read as complete. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as BaselineModule from '../src/baseline.js'

// PROVENANCE: FORMAT-DERIVED. WalkResult.truncated is read off the interface in src/baseline.ts (true when the walk stopped at its file or entry ceiling); the mock forces it on over the real walk, because a real 20000-file tree is too big for a test.
const forced = { truncated: true }
vi.mock('../src/baseline.js', async (importOriginal) => {
  const real = await importOriginal<typeof BaselineModule>()
  return { ...real, walkProject: (...a: Parameters<typeof real.walkProject>) => ({ ...real.walkProject(...a), truncated: forced.truncated }) }
})

const { cmdTodo } = await import('../src/text_todo.js')
const { runConflicts } = await import('../src/read_git.js')

function capture(fn: () => void): { stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((s: string) => { stdout += s; return true }) as typeof process.stdout.write
  process.stderr.write = ((s: string) => { stderr += s; return true }) as typeof process.stderr.write
  try {
    fn()
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
  return { stdout, stderr }
}

function tree(file: string, text: string): string {
  const root = mkdtempSync(join(tmpdir(), 'tg-walk-cut-'))
  writeFileSync(join(root, file), text)
  return root
}

afterEach(() => {
  forced.truncated = true
  process.exitCode = 0
})

describe('a cut file walk is said, not hidden', () => {
  it('todo --json carries truncated: true and stderr names the cut', () => {
    const root = tree('a.ts', '// TODO: x\n')
    try {
      const out = capture(() => cmdTodo([root], { json: true }))
      expect(JSON.parse(out.stdout)).toMatchObject({ truncated: true })
      expect(out.stderr).toMatch(/walk stopped/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('todo text with no markers does not read as a complete "none"', () => {
    const root = tree('a.ts', 'const x = 1\n')
    try {
      const out = capture(() => cmdTodo([root], {}))
      expect(out.stderr).toMatch(/walk stopped/)
      expect(out.stdout).not.toBe('No TODO markers found.\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('todo over a complete walk stays silent and adds no truncated field', () => {
    forced.truncated = false
    const root = tree('a.ts', '// TODO: x\n')
    try {
      const out = capture(() => cmdTodo([root], { json: true }))
      expect(JSON.parse(out.stdout)).not.toHaveProperty('truncated')
      expect(out.stderr).not.toMatch(/walk stopped/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('conflicts over a tree says the walk stopped, and stays silent for a named file', () => {
    const root = tree('a.ts', 'x\n')
    try {
      const cut = capture(() => { runConflicts({ path: root }) })
      expect(cut.stderr).toMatch(/walk stopped/)
      const one = capture(() => { runConflicts({ path: join(root, 'a.ts') }) })
      expect(one.stderr).not.toMatch(/walk stopped/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
