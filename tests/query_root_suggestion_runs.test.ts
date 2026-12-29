// PROVENANCE: HAND-DERIVED. The file is a JSON object bigger than the print limit, written below; the expected answer is the one value typed into it. The suggestion text is read off the command's own stderr, then run with a real key put in.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { runJsonQuery } from '../src/read_structured_data.js'

const PRINT_LIMIT_BYTES = 16 * 1024

function run(file: string, p: string): { code: number; out: string; err: string } {
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err += s; return true }) as typeof process.stderr.write)
  const code = runJsonQuery({ file, path: p })
  vi.restoreAllMocks()
  return { code, out, err }
}

afterEach(() => vi.restoreAllMocks())

describe('the path suggested after querying the root', () => {
  it('answers once a real key is put in', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rootsug-'))
    try {
      const file = path.join(dir, 'big.json')
      const doc: Record<string, string> = { target: 'found-it' }
      for (let i = 0; i < PRINT_LIMIT_BYTES / 20; i++) doc[`filler_${i}`] = 'x'.repeat(20)
      fs.writeFileSync(file, JSON.stringify(doc), 'utf-8')
      const first = run(file, '$')
      expect(first.code).toBe(0)
      const m = /query one key with token-goat \S+ \S+ (\S+)/.exec(first.err + first.out)
      expect(m).not.toBeNull()
      const suggested = (m as RegExpExecArray)[1] as string
      const real = suggested.replace(/^['"]|['"]$/g, '').replace('<key>', 'target')
      expect(real).not.toContain('<key>')
      const second = run(file, real)
      expect(second.code).toBe(0)
      expect(second.out).toContain('found-it')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
