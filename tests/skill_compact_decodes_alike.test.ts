/** skill-compact must decode a skill file the same way for --all, --path and the name form, so one file gives one source hash. PROVENANCE: HAND-DERIVED. The byte orders are the published encodings: a UTF-8 mark is EF BB BF, UTF-16 LE is FF FE then two bytes per unit. The body is ours. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdSkillCompact } from '../src/cli_skills.js'
import {
  contentHash,
  extractSourceShaFromCompact,
  getCompactAnySessionSync,
  setSkillOutputsDirForTesting,
  setSkillsSourceDirForTesting,
} from '../src/skill_cache.js'

const BODY = '# Café skill\nBrief line with é and 日本.\n<!-- COMPACT_END -->\nLong part.\n'
const ENCODINGS: Array<[string, () => Buffer]> = [
  ['UTF-8', () => Buffer.from(BODY, 'utf8')],
  ['UTF-8 with a byte-order mark', () => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(BODY, 'utf8')])],
  ['UTF-16 LE', () => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(BODY, 'utf16le')])],
]

describe('skill-compact decodes every way alike', () => {
  let outDir = ''
  let srcDir = ''
  beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skc-out-'))
    srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skc-src-'))
    setSkillOutputsDirForTesting(outDir)
    setSkillsSourceDirForTesting(srcDir)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    setSkillOutputsDirForTesting(null)
    setSkillsSourceDirForTesting(null)
    fs.rmSync(outDir, { recursive: true, force: true })
    fs.rmSync(srcDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function shaOf(name: string): string | null {
    const compact = getCompactAnySessionSync(name)
    return compact === null ? null : extractSourceShaFromCompact(compact)
  }

  for (const [label, make] of ENCODINGS) {
    it(`gives the same hash from --all, --path and the name for ${label}`, async () => {
      const want = contentHash(BODY).slice(0, 12)
      const dir = path.join(srcDir, 'alike')
      fs.mkdirSync(dir)
      const file = path.join(dir, 'SKILL.md')
      fs.writeFileSync(file, make())

      await cmdSkillCompact('alike', {})
      expect(shaOf('alike')).toBe(want)

      fs.rmSync(outDir, { recursive: true, force: true })
      fs.mkdirSync(outDir)
      await cmdSkillCompact('alike', { path: file })
      expect(shaOf('alike')).toBe(want)

      for (const f of fs.readdirSync(outDir)) if (f.endsWith('@compact')) fs.rmSync(path.join(outDir, f), { recursive: true, force: true })
      expect(shaOf('alike')).toBeNull()
      await cmdSkillCompact(undefined, { all: true })
      expect(shaOf('alike')).toBe(want)
    })
  }
})
