/** `conflicts` says so when it could not read a file, instead of reporting "no conflicts". */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'
import type * as Fs from 'node:fs'

// PROVENANCE: HAND-DERIVED. Reading a file named `unreadable.ts` fails with EACCES, the error a permission-denied read raises; every other path reads for real.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>()
  const readFileSync = ((p: unknown, ...rest: unknown[]) => {
    if (String(p).endsWith('unreadable.ts')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof real.readFileSync
  const wrapped = { ...real, readFileSync }
  return { ...wrapped, default: wrapped }
})

const { runConflicts } = await import('../src/read_git.js')

function capture(fn: () => void): { stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = (s: string) => { stderr += s; return true }
  try {
    fn()
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = origOut
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stderr as any).write = origErr
  }
  return { stdout, stderr }
}

describe('runConflicts with a file it cannot read', () => {
  it('a named file prints the could-not-read error and exits 1', () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-conflicts-unreadable-'))
    try {
      const file = join(root, 'unreadable.ts')
      writeFileSync(file, 'x\n')
      let code = 0
      const out = capture(() => { code = runConflicts({ path: file }) })
      expect(code).toBe(1)
      expect(out.stderr).toContain('unreadable.ts')
      expect(out.stdout).not.toContain('No conflict')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a tree counts the files it skipped and says so', () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-conflicts-unreadable-'))
    try {
      writeFileSync(join(root, 'unreadable.ts'), 'x\n')
      writeFileSync(join(root, 'ok.ts'), 'y\n')
      let code = 0
      const out = capture(() => { code = runConflicts({ path: root }) })
      expect(code).toBe(0)
      expect(out.stderr).toMatch(/1 file could not be read/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
