import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runSection } from '../src/read_section.js'

// HAND-DERIVED: a code file has symbols and no headings, so `section file::name` misses; when the name is a symbol of that file the miss names the `read` command that serves it, and a name that is no symbol keeps the old miss text.
let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-section-sym-')))
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"p"}\n')
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  const file = path.join(root, 'src', 'calc.ts')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'export function computeTotal(): number {\n  return 1\n}\n')
  indexFileSync(normalizePath(file), globalDbPath())
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('section miss on a code symbol', () => {
  it('names the read command for a symbol of that exact name', () => {
    const r = runSection({ spec: 'src/calc.ts::computeTotal', projectRoot: root })
    expect(r.code).toBe(1)
    expect(r.text).toContain('Section "computeTotal" not found')
    expect(r.text).toContain('token-goat read "src/calc.ts::computeTotal"')
  })

  it('does not name a read command for a name that is not a symbol', () => {
    const r = runSection({ spec: 'src/calc.ts::computeTotals', projectRoot: root })
    expect(r.code).toBe(1)
    expect(r.text).not.toContain('token-goat read')
  })
})
