import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { indexFileSync } from '../src/parser.js'
import { runRead } from '../src/read_commands.js'

// Expected strings are HAND-DERIVED from the w203 brief's end state, not computed from the implementation.
describe('a spec whose named file does not exist in the project', () => {
  let dir = ''

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-named-file-'))
    fs.mkdirSync(path.join(dir, 'pkg', 'src'), { recursive: true })
    const indexed = path.join(dir, 'pkg', 'src', 'utils.ts')
    fs.writeFileSync(indexed, 'export function formatDate(d: Date): string {\n  return d.toISOString()\n}\nexport function parseDate(s: string): Date {\n  return new Date(s)\n}\n')
    indexFileSync(indexed)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('reads the symbol from the file that answered and names that file once', () => {
    const res = runRead({ spec: 'src/utils.ts::formatDate', projectRoot: dir })
    expect(res.code).toBe(0)
    expect(res.text).toContain('does not exist in this project')
    expect(res.text).toContain('pkg/src/utils.ts')
    expect(res.text.split('does not exist in this project')).toHaveLength(2)
  })

  it('lists where the name is defined when the named file exists without indexed rows', () => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'src', 'utils.ts'), 'export const other = 1\n')
    const res = runRead({ spec: 'src/utils.ts::formatDate', projectRoot: dir })
    expect(res.code).toBe(1)
    expect(res.text).not.toContain('does not exist in this project')
    expect(res.text).toContain('"formatDate" is defined in pkg/src/utils.ts')
  })

  it('names the file that answered once across a multi-symbol read', () => {
    const res = runRead({ spec: 'src/utils.ts::formatDate,parseDate', projectRoot: dir })
    expect(res.code).toBe(0)
    expect(res.text.split('does not exist in this project')).toHaveLength(2)
  })

  it('keeps the notice out of --json output and writes it to stderr', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const res = runRead({ spec: 'src/utils.ts::formatDate', projectRoot: dir, json: true })
      expect(res.code).toBe(0)
      expect(JSON.parse(res.text)).toMatchObject({ name: 'formatDate' })
      expect(res.text).not.toContain('does not exist in this project')
      expect(write.mock.calls.map((c) => String(c[0])).join('')).toContain('pkg/src/utils.ts')
    } finally {
      write.mockRestore()
    }
  })
})
