// Provenance: HAND-DERIVED from the read fallback in tests/read_named_file_fallback.test.ts: refs and callers must name the file that answered, once.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runCallers } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { runRefs } from '../src/read_refs.js'
import { fallbackFileNotice } from '../src/read_spec.js'
import type { SymbolEntry } from '../src/parser_types.js'

let dir = ''
let cwdSpy: ReturnType<typeof vi.spyOn>

function capture(fn: () => number): { code: number; out: string; err: string } {
  let out = ''
  let err = ''
  const o = process.stdout.write.bind(process.stdout)
  const e = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((out += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((err += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), out, err }
  } finally {
    process.stdout.write = o
    process.stderr.write = e
  }
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refs-fallback-')))
  fs.mkdirSync(path.join(dir, 'pkg', 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  const lib = path.join(dir, 'pkg', 'src', 'utils.ts')
  fs.writeFileSync(lib, 'export function formatDateQ9(d: Date): string {\n  return d.toISOString()\n}\n')
  const user = path.join(dir, 'pkg', 'src', 'user.ts')
  fs.writeFileSync(user, "import { formatDateQ9 } from './utils.js'\nexport const x = formatDateQ9(new Date())\n")
  indexFileSync(lib)
  indexFileSync(user)
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir)
})
afterEach(() => {
  cwdSpy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('refs and callers name the file that answered', () => {
  it('refs prints the notice once', () => {
    const r = capture(() => runRefs({ spec: 'src/utils.ts::formatDateQ9', projectRoot: dir }))
    const all = r.out + r.err
    expect(all.split('does not exist in this project')).toHaveLength(2)
    expect(all).toContain('pkg/src/utils.ts')
  })

  it('refs --json keeps the notice off stdout', () => {
    const r = capture(() => runRefs({ spec: 'src/utils.ts::formatDateQ9', projectRoot: dir, json: true }))
    expect(r.out).not.toContain('does not exist in this project')
    expect(() => JSON.parse(r.out)).not.toThrow()
    expect(r.err).toContain('does not exist in this project')
  })

  it('callers prints the notice once', () => {
    const r = capture(() => runCallers({ symbol: 'src/utils.ts::formatDateQ9' }))
    const all = r.out + r.err
    expect(all.split('does not exist in this project')).toHaveLength(2)
  })

  it('callers looks the symbol up in the file that answered and lists its caller', () => {
    const r = capture(() => runCallers({ symbol: 'src/utils.ts::formatDateQ9' }))
    expect(r.err).not.toContain('not found in')
    expect(r.code).toBe(0)
    expect(r.out).toContain('user.ts')
  })

  it('a spec typed inside the sub-folder names that folder file, so no false does-not-exist notice', () => {
    const sub = path.join(dir, 'pkg')
    cwdSpy.mockReturnValue(sub)
    const entry = { filePath: path.join(sub, 'src', 'utils.ts').split(path.sep).join('/') } as SymbolEntry
    expect(fallbackFileNotice('src/utils.ts', entry, dir)).toBeNull()
  })

  it('refs --top --json gives a missing name the same reason as without --top', () => {
    const plain = capture(() => runRefs({ spec: 'noSuchNameQ9,formatDateQ9', json: true, projectRoot: dir }))
    const top = capture(() => runRefs({ spec: 'noSuchNameQ9,formatDateQ9', json: true, top: 3, projectRoot: dir }))
    const reasonOf = (s: string): unknown => (JSON.parse(s) as Record<string, { reason?: unknown }>).noSuchNameQ9?.reason
    expect(reasonOf(plain.out)).toBeDefined()
    expect(reasonOf(top.out)).toEqual(reasonOf(plain.out))
  })
})
