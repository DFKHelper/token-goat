import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { runTestFor } from '../src/graph_analysis.js'
import { normalizePath } from '../src/paths.js'

// Provenance: HAND-DERIVED. A file made only of comments has no symbols for the indexer to record, so a test-for answer of "no test files found" would read as "nothing tests it" when the truth is "nothing was looked up".
describe('test-for on a file with no indexed symbols', () => {
  it('says there were no symbols to match and names what to run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-testfor-nosym-'))
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"tg-testfor-nosym-fixture"}\n')
      const srcFile = normalizePath(join(dir, 'only_comments_8f2a.ts'))
      writeFileSync(srcFile, '// nothing but a comment\n', 'utf-8')
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir)
      let captured = ''
      const origWrite = process.stdout.write.bind(process.stdout)
      let code: number
      try {
        process.stdout.write = (chunk: unknown) => { captured += String(chunk); return true }
        code = runTestFor({ file: srcFile })
      } finally {
        process.stdout.write = origWrite
        cwdSpy.mockRestore()
      }
      expect(code).toBe(0)
      expect(captured).toContain('No indexed symbols')
      expect(captured).toContain('token-goat search')
      expect(captured).not.toContain('No test files found')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
