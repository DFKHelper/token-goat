/** scope --json lists each enclosing symbol's name, kind, file and lines, and leaves the function body out. */
// Provenance: HAND-DERIVED. The fixture is one TypeScript file; the keys expected are the fields of the SymbolEntry in src/parser_types.ts minus body.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runScope } from '../src/graph_inspection.js'
import { indexFileSync } from '../src/parser.js'

let home: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function run(fn: () => number): { code: number; stdout: string } {
  let stdout = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    return { code: fn(), stdout }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-scope-body-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
  const full = path.join(home, 'src', 'big.ts')
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, 'export function bigScopeFnQ5(): number {\n  const marker = "BODYMARKERQ5"\n  return marker.length\n}\n')
  indexFileSync(full, globalDbPath())
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('scope --json', () => {
  it('names the enclosing symbol and carries no body', () => {
    const r = run(() => runScope({ spec: 'src/big.ts:2', json: true, projectRoot: home }))
    expect(r.code).toBe(0)
    const rows = JSON.parse(r.stdout) as Array<Record<string, unknown>>
    expect(rows.map((s) => s['name'])).toEqual(['bigScopeFnQ5'])
    expect(rows[0]).toMatchObject({ kind: 'function', filePath: 'src/big.ts', lineStart: 1, lineEnd: 4 })
    expect(rows[0]).not.toHaveProperty('body')
    expect(r.stdout).not.toContain('BODYMARKERQ5')
  })

  it('prints the same text as before', () => {
    const r = run(() => runScope({ spec: 'src/big.ts:2', projectRoot: home }))
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('bigScopeFnQ5\tfunction\tsrc/big.ts:1-4\n')
  })
})
