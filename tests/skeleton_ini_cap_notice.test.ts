/** The skeleton of an ini or env file past the index cap printed the 200 kept entries and said nothing, as the outline once did. Real pipeline: real indexFileSync, real runSkeleton. Fixtures are HAND-DERIVED: N generated `[sec_i]` headers or `KEY_i=v` lines, counted by the test itself; the UTF-16 file is the same text encoded with a BOM, which the indexer decodes. */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runSkeleton } from '../src/read_outline.js'

function withFile<T>(name: string, content: string | Buffer, fn: (file: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'tg-skel-cap-'))
  try {
    const file = join(root, name)
    writeFileSync(file, content)
    indexFileSync(normalizePath(file))
    return fn(file)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const iniOf = (n: number): string => Array.from({ length: n }, (_, i) => `[sec_${i}]\nk=${i}\n`).join('')
const envOf = (n: number): string => Array.from({ length: n }, (_, i) => `KEY_${i}=v\n`).join('')
const utf16 = (s: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])

describe('skeleton of an ini or env file past the index cap', () => {
  it('text names the entries left out and the command that shows them', () => {
    withFile('big.ini', iniOf(250), (file) => {
      const { text, code } = runSkeleton({ file })
      expect(code).toBe(0)
      expect(text).toMatch(/Not listed: 50 ini_sections, because the index keeps the first 200 of 250/)
      expect(text).toContain('token-goat read')
    })
  })

  it('json says it is truncated, carries the true total and the command', () => {
    withFile('big.ini', iniOf(250), (file) => {
      const parsed = JSON.parse(runSkeleton({ file, json: true }).text) as { items: unknown[]; truncated: boolean; totalCount: number; leftOut?: { count: number; command: string } }
      expect(parsed.items).toHaveLength(200)
      expect(parsed.truncated).toBe(true)
      expect(parsed.totalCount).toBe(250)
      expect(parsed.leftOut?.count).toBe(50)
      expect(parsed.leftOut?.command).toContain('token-goat read')
    })
  })

  it('an env file with more than 200 keys says so too', () => {
    withFile('big.env', envOf(230), (file) => {
      expect(runSkeleton({ file }).text).toMatch(/Not listed: 30 env_keys/)
    })
  })

  it('a UTF-16 ini file past the cap gets the notice too', () => {
    withFile('wide.ini', utf16(iniOf(250)), (file) => {
      expect(runSkeleton({ file }).text).toMatch(/Not listed: 50 ini_sections/)
    })
  })

  it('a file under the cap, and one of exactly the cap, print no notice', () => {
    withFile('small.ini', iniOf(5), (file) => {
      expect(runSkeleton({ file }).text).not.toMatch(/Not listed/)
    })
    withFile('edge.ini', iniOf(200), (file) => {
      expect(runSkeleton({ file }).text).not.toMatch(/Not listed/)
      expect(JSON.parse(runSkeleton({ file, json: true }).text)).toMatchObject({ truncated: false, totalCount: 200 })
    })
  })
})
