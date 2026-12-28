/** `section "f::A,B,C"` and `section "f::A,f::B"` read and masked the file again for every heading (twice each: once to find the range, once to print it). Provenance: HAND-DERIVED. The reads are counted at the read_commands seam, never timed; the fingerprint is computed here from the raw bytes on disk. */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ReadCommands from '../src/read_commands.js'

const reads = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('../src/read_commands.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ReadCommands>()
  return {
    ...actual,
    readFileText: (p: string, ...rest: unknown[]) => {
      reads.paths.push(p)
      return (actual.readFileText as (...a: unknown[]) => string | null)(p, ...rest)
    },
    readRedactedFileText: (p: string) => {
      reads.paths.push(p)
      return actual.readRedactedFileText(p)
    },
  }
})

import { fingerprintContent } from '../src/fingerprint.js'
import { runSection } from '../src/read_section.js'
import type { SectionReadEvidence } from '../src/served_extent.js'

let root: string
let doc: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-section-once-')))
  doc = join(root, 'guide.md')
  writeFileSync(doc, '# Top\n\n## Alpha\nalpha body\n\n## Beta\nbeta body\n\n## Gamma\ngamma body\n')
  reads.paths = []
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function readsOfDoc(): number {
  return reads.paths.filter((p) => p === doc).length
}

describe('a section call with several headings reads the file once', () => {
  it('one file, three headings', () => {
    const r = runSection({ spec: `${doc}::Alpha,Beta,Gamma` })
    expect(r.code).toBe(0)
    expect(r.text).toContain('alpha body')
    expect(r.text).toContain('beta body')
    expect(r.text).toContain('gamma body')
    expect(readsOfDoc()).toBe(1)
  })

  it('a single heading still reports the fingerprint of the raw bytes', () => {
    const evidence: SectionReadEvidence[] = []
    const r = runSection({ spec: `${doc}::Beta`, onServedSection: (e) => evidence.push(e) })
    expect(r.code).toBe(0)
    expect(evidence.length).toBe(1)
    expect(evidence[0]?.sourceSha).toBe(fingerprintContent(readFileSync(doc)))
  })

  it('the cross-file form with one file named twice', () => {
    const r = runSection({ spec: `${doc}::Alpha,${doc}::Beta` })
    expect(r.code).toBe(0)
    expect(r.text).toContain('alpha body')
    expect(r.text).toContain('beta body')
    expect(readsOfDoc()).toBe(1)
  })
})
