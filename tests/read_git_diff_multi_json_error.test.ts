/** A failing git behind `diff "file::a,b" --json` prints the same error the text form prints, with exit 1. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runDiff } from '../src/read_git.js'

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

describe('runDiff with several symbols and a git that fails', () => {
  it('--json prints the git error the text form prints, and exits 1', () => {
    // PROVENANCE: HAND-DERIVED. The ref names no commit, so git diff exits non-zero in a real repo.
    const root = mkdtempSync(join(tmpdir(), 'tg-diff-multi-json-'))
    try {
      git(['init'], root)
      git(['config', 'user.email', 'test@example.com'], root)
      git(['config', 'user.name', 'Test'], root)
      const file = join(root, 'multi.ts')
      writeFileSync(file, ['export function fnA(): number { return 1 }', 'export function fnB(): number { return 2 }'].join('\n') + '\n')
      git(['add', 'multi.ts'], root)
      git(['commit', '-m', 'init'], root)
      indexFileSync(normalizePath(file))

      let textCode = 0
      const text = capture(() => { textCode = runDiff({ spec: `${file}::fnA,fnB`, projectRoot: root, ref: 'nosuchref' }) })
      let jsonCode = 0
      const json = capture(() => { jsonCode = runDiff({ spec: `${file}::fnA,fnB`, projectRoot: root, ref: 'nosuchref', json: true }) })
      expect(textCode).toBe(1)
      expect(text.stderr).not.toBe('')
      expect(jsonCode).toBe(1)
      expect(json.stderr).toBe(text.stderr)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
