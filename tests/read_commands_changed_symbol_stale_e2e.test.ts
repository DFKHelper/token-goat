/** End-to-end regression for `token-goat changed --symbol`: a file edited on disk after it was indexed must be healed before its indexed symbols are scoped against the changed hunks, or the rows still carry the old line numbers. Drives the real runChanged on a real git repo and a real index, with no injected callbacks, so the stale-row path is the one production takes. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runChanged } from '../src/read_git.js'

/** Capture stdout/stderr for a function call, same pattern as read_commands_diff_e2e.test.ts. */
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

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

describe('runChanged --symbol (real git repo + real index, no injected callbacks)', () => {
  function makeRepo(): string {
    const root = mkdtempSync(join(tmpdir(), 'tg-changed-stale-e2e-'))
    git(['init'], root)
    git(['config', 'user.email', 'test@example.com'], root)
    git(['config', 'user.name', 'Test'], root)
    return root
  }

  it('heals a file edited after indexing, so its symbol is scoped to the hunk at its new lines', () => {
    const root = makeRepo()
    try {
      const file = join(root, 'stale.ts')
      // Committed with 18 pad lines above movedFn, so the index is built with movedFn at lines 19-21.
      const pad = Array.from({ length: 18 }, (_, i) => `// pad ${i}`)
      writeFileSync(file, [...pad, 'export function movedFn(): number {', '  return 1', '}', ''].join('\n'))
      git(['add', 'stale.ts'], root)
      git(['commit', '-m', 'initial'], root)

      indexFileSync(normalizePath(file))

      // Edit on disk without reindexing: the pad goes and movedFn's body changes, so it now sits at lines 1-3 with its changed line at 2. The index still says lines 19-21, which miss the only hunk.
      writeFileSync(file, 'export function movedFn(): number {\n  return 2\n}\n')

      const { stdout, stderr } = capture(() => {
        expect(runChanged({ ref: 'HEAD', symbolMode: true, projectRoot: root })).toBe(0)
      })
      expect(stderr).toBe('')
      expect(stdout).toContain('movedFn')
      expect(stdout).not.toContain('No symbols changed')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
