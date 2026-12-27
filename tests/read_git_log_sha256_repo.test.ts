/** `log "file::symbol" --json` keeps a whole 64-character commit id from a sha256 repository. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runLog } from '../src/read_git.js'

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

function capture(fn: () => void): string {
  let stdout = ''
  const origOut = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  try {
    fn()
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = origOut
  }
  return stdout
}

describe('runLog in a sha256 repository', () => {
  it('reports each commit id whole, 64 hex characters', () => {
    // PROVENANCE: CAPTURE. `git init --object-format=sha256` (git 2.53.0) makes `git log` print a 64-hex `commit <id>` header.
    const root = mkdtempSync(join(tmpdir(), 'tg-log-sha256-'))
    try {
      git(['init', '--object-format=sha256'], root)
      git(['config', 'user.email', 'test@example.com'], root)
      git(['config', 'user.name', 'Test'], root)
      const file = join(root, 'f.ts')
      writeFileSync(file, 'export function shaFn(): number {\n  return 1\n}\n')
      git(['add', 'f.ts'], root)
      git(['commit', '-m', 'add shaFn'], root)
      writeFileSync(file, 'export function shaFn(): number {\n  return 2 // v2\n}\n')
      git(['add', 'f.ts'], root)
      git(['commit', '-m', 'bump shaFn'], root)
      indexFileSync(normalizePath(file))

      const stdout = capture(() => {
        expect(runLog({ spec: `${file}::shaFn`, projectRoot: root, json: true })).toBe(0)
      })
      const parsed = JSON.parse(stdout) as { commits: Array<{ hash: string; message: string }> }
      expect(parsed.commits).toHaveLength(2)
      for (const entry of parsed.commits) expect(entry.hash).toMatch(/^[0-9a-f]{64}$/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
