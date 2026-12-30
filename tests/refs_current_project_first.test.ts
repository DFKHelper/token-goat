/** `refs <name>` over a machine-wide index listed rows in path order, so a project whose folder sorts late had its own uses buried under (or cut off behind) another project's. Provenance: HAND-DERIVED. The two projects and their calls are written here from the report's description, not read off the sort. The rows index through the real indexer (`indexFileSync` -> the `refs` table in `global.db`) and are read back through the real `runRefs`; nothing is injected. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'

import { captureStdout } from './helpers/capture-stdout.js'

let rootA: string
let rootB: string
let cwdSpy: ReturnType<typeof vi.spyOn>
let name = ''
let solo = ''
let counter = 0

function seed(root: string, rel: string, body: string): void {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  indexFileSync(normalizePath(file), globalDbPath())
}

function refs(spec: string, flags: { limit?: number; json?: boolean; projectRoot?: string } = {}): { code: number; out: string } {
  let code = -1
  const out = captureStdout(() => {
    code = runRefs({ spec, ...flags })
  })
  return { code, out }
}

const NOTE = /1 reference in this project listed first/

beforeEach(() => {
  counter += 1
  name = `store${process.pid}x${counter}`
  solo = `solo${process.pid}x${counter}`
  rootA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refsfirst-a-')))
  rootB = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refsfirst-b-')))
  fs.mkdirSync(path.join(rootA, '.git'))
  fs.mkdirSync(path.join(rootB, '.git'))
  seed(rootA, 'a.ts', `export function useA(): number {\n  ${name}(1)\n  ${name}(2)\n  return ${name}(3)\n}\n`)
  seed(rootB, 'b.ts', `export function useB(): number {\n  return ${name}(9)\n}\n\nexport function lone(): number {\n  return ${solo}(1)\n}\n`)
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(rootB)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  fs.rmSync(rootB, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('refs <name> across projects', () => {
  it('lists this project first, says so, and still lists the others', () => {
    const { code, out } = refs(name)
    expect(code, out).toBe(0)
    const rows = out.split('\n').filter((l) => /b\.ts:|a\.ts:/.test(l))
    expect(rows[0]).toContain('b.ts')
    expect(rows.filter((l) => l.includes('a.ts'))).toHaveLength(3)
    expect(out).toMatch(NOTE)
  })

  it('a one-row page holds this project row, not the first row in path order', () => {
    const { code, out } = refs(name, { limit: 1 })
    expect(code, out).toBe(0)
    expect(out).toContain('b.ts')
    expect(out).not.toContain('a.ts')
    expect(out).toContain('4')
  })

  it('--json keeps the envelope, with this project first and the same total', () => {
    const { code, out } = refs(name, { json: true })
    expect(code, out).toBe(0)
    const parsed = JSON.parse(out) as { items: Array<{ filePath: string }>; totalCount: number }
    expect(parsed.totalCount).toBe(4)
    expect(parsed.items[0]?.filePath).toContain('b.ts')
    expect(parsed.items).toHaveLength(4)
  })

  it('says nothing when every row is this project', () => {
    const { code, out } = refs(solo)
    expect(code, out).toBe(0)
    expect(out).not.toMatch(/listed first/)
  })

  it('an explicit project stays confined and carries no note', () => {
    const { code, out } = refs(name, { projectRoot: rootB })
    expect(code, out).toBe(0)
    expect(out).toContain('b.ts')
    expect(out).not.toContain('a.ts')
    expect(out).not.toMatch(/listed first/)
  })
})
