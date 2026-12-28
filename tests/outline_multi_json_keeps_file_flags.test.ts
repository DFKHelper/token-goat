/** `outline a,b --json` merged the per-file answers and dropped the `deleted` flag a single-file `outline b --json` carries, so a caller could not tell a listing of a file that is gone from a live one. Provenance: HAND-DERIVED. The single-file answer is the reference; the files are written by hand and indexed through the real parser. */
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runOutline } from '../src/read_outline.js'

let root: string
let live: string
let gone: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-outline-multi-')))
  live = join(root, 'liveMod7q.ts')
  gone = join(root, 'goneMod7q.ts')
  writeFileSync(live, 'export function liveFn7q(): number {\n  return 1\n}\n')
  writeFileSync(gone, 'export function goneFn7q(): number {\n  return 2\n}\n')
  indexFileSync(normalizePath(live))
  indexFileSync(normalizePath(gone))
  unlinkSync(gone)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('outline a,b --json keeps what each file reported', () => {
  it('reference: the single-file answer for the deleted file carries deleted', () => {
    const single = JSON.parse(runOutline({ file: gone, json: true }).text) as { deleted?: boolean }
    expect(single.deleted).toBe(true)
  })

  it('names the deleted file in the merged answer', () => {
    const r = runOutline({ file: `${live},${gone}`, json: true })
    const merged = JSON.parse(r.text) as { items: unknown[]; deleted?: string[]; stale?: string[] }
    expect(JSON.stringify(merged.items)).toContain('liveFn7q')
    expect(merged.deleted).toEqual([gone])
    expect(merged).not.toHaveProperty('stale')
  })

  it('adds no flag when every file is live', () => {
    const r = runOutline({ file: `${live},${live}`, json: true })
    const merged = JSON.parse(r.text) as Record<string, unknown>
    expect(merged).not.toHaveProperty('deleted')
    expect(merged).not.toHaveProperty('stale')
    expect(merged).not.toHaveProperty('leftOut')
  })
})
