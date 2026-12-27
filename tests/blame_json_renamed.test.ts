import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { runBlame } from '../src/graph_analysis.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

// Provenance: FORMAT-DERIVED. Plain `git blame` prints `<sha> <old-path> (<author> <date> <line>) <text>` for a line that came from another path, which the --json parser did not match; `git blame --line-porcelain` (git-blame docs, "THE PORCELAIN FORMAT") gives `author`, `author-time`, `author-tz` and `filename` header lines for every line.
describe('blame --json on a renamed file', () => {
  it('returns commit, author, date, line and content for each line', () => {
    const repo = mkdtempSync(join(tmpdir(), 'tg-blame-rename-'))
    try {
      writeFileSync(join(repo, 'package.json'), '{"name":"tg-blame-rename-fixture"}\n')
      mkdirSync(join(repo, 'old'))
      writeFileSync(join(repo, 'old', 'moved.ts'), ['export function target(): number {', '  return 1', '}', ''].join('\n'))
      const git = (...args: string[]): void => {
        execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=Test Author', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, stdio: 'ignore' })
      }
      git('init')
      git('add', '.')
      git('commit', '-m', 'init')
      mkdirSync(join(repo, 'new'))
      renameSync(join(repo, 'old', 'moved.ts'), join(repo, 'new', 'moved.ts'))
      git('add', '-A')
      git('commit', '-m', 'move')
      const file = normalizePath(join(repo, 'new', 'moved.ts'))
      indexFileSync(file)

      let captured = ''
      const origWrite = process.stdout.write.bind(process.stdout)
      let code: number
      try {
        process.stdout.write = (chunk: unknown) => { captured += String(chunk); return true }
        code = runBlame({ spec: `${file}::target`, cwd: repo, json: true })
      } finally {
        process.stdout.write = origWrite
      }
      expect(code).toBe(0)
      const lines = JSON.parse(captured).lines as Array<Record<string, unknown>>
      expect(lines.length).toBe(3)
      for (const l of lines) {
        expect(l).not.toHaveProperty('raw')
        expect(l['author']).toBe('Test Author')
        expect(String(l['commit'])).toMatch(/^[0-9a-f]{7,}$/)
        expect(String(l['date'])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}$/)
      }
      expect(lines.map((l) => l['line'])).toEqual([1, 2, 3])
      expect(lines[1]!['content']).toBe('  return 1')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
