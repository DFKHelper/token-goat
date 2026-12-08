import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { ARCH_DOC, ARCH_OWNED_PATHS } from '../../src/edit_callers_hint.js'

// Reads the live CLAUDE.arch.md and the live tree: the repo is the source of truth, not a fixture.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const docText = fs.readFileSync(path.join(repoRoot, ARCH_DOC), 'utf8')
const docLines = docText.split(/\r?\n/)

describe('arch section owners name real headings and paths', () => {
  for (const [heading, paths] of Object.entries(ARCH_OWNED_PATHS)) {
    it(`"${heading}" is a level-2 heading in ${ARCH_DOC}`, () => {
      expect(docLines).toContain('## ' + heading)
    })
    for (const rel of paths) {
      it(`${rel} exists on disk and is named in ${ARCH_DOC}`, () => {
        expect(fs.existsSync(path.join(repoRoot, rel))).toBe(true)
        expect(docText).toContain(rel)
      })
    }
  }
})
