/** The skeleton header named too many lines for a UTF-16 file, because fileLineCount decoded the bytes as UTF-8 and counted 0x0A bytes, and U+010A or U+0A05 hold one that is no line end. Fixture provenance: HAND-DERIVED. The source is written for this test: four lines, two of them holding U+010A and U+0A05, whose UTF-16LE encodings (UTF-16 code unit 0x010A, bytes 0A 01; 0x0A05, bytes 05 0A) carry a 0x0A byte (Unicode code charts, Latin Extended-A and Gurmukhi). The index is the real one: indexFileSync, then runSkeleton. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runSkeleton } from '../src/read_outline.js'

describe('skeleton line count of a UTF-16 file', () => {
  it('counts line ends in the decoded text, not 0x0A bytes inside characters', () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-skel-utf16-'))
    try {
      const file = join(root, 'wide.ts')
      const text = ['// \u010A\u010A\u010A', '// \u0A05\u0A05\u0A05', 'export function alpha(): number {', '  return 1', '}', ''].join('\n')
      writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))
      indexFileSync(normalizePath(file))
      const { text: out, code } = runSkeleton({ file })
      expect(code).toBe(0)
      expect(out).toContain('alpha')
      expect(out).toMatch(/\b5 lines\b/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
