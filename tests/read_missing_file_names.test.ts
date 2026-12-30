/** `read` and `brief` on a `file::symbol` whose file does not exist say so and name the near paths, with no unrelated symbol names; `brief` also names the near symbols of an existing file and shows the doc comment. Fixture provenance: HAND-DERIVED (small TypeScript files written here; names and line numbers set by hand). */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRead } from '../src/read_commands.js'
import { runBriefCore } from '../src/read_brief.js'

let root: string
let origCwd: string

function write(name: string, text: string): void {
  const file = join(root, name)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text, 'utf-8')
  indexFileSync(normalizePath(file))
}

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-missing-file-')))
  origCwd = process.cwd()
  process.chdir(root)
  write('src/server.ts', 'export function handleRequest(): number {\n  return 1\n}\n')
  // Names close to `handleRequest`, in another file: the unrelated names a missing path must not be answered with.
  write('src/other.ts', 'export function handleRequests(): number {\n  return 2\n}\nexport function handleRequestX(): number {\n  return 3\n}\n')
  write(
    'src/doc.ts',
    '/**\n * Adds one to the input.\n */\nexport function addOne(n: number): number {\n  return n + 1\n}\nexport function addTwo(n: number): number {\n  return n + 2\n}\n',
  )
})

afterAll(() => {
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('a missing file part is reported as a missing file', () => {
  it('read says File not found, names the near path and no unrelated symbols', () => {
    const r = runRead({ spec: 'src/sever.ts::handleRequest' })
    expect(r.code).toBe(1)
    expect(r.text.split('\n')[0]).toContain('File not found')
    expect(r.text).toContain('src/server.ts')
    expect(r.text).not.toContain('handleRequests')
    expect(r.text).not.toContain('handleRequestX')
  })

  it('brief says File not found, names the near path and no unrelated symbols', () => {
    const r = runBriefCore({ spec: 'src/sever.ts::handleRequest' })
    expect(r.code).toBe(1)
    expect(r.text.split('\n')[0]).toContain('File not found')
    expect(r.text).toContain('src/server.ts')
    expect(r.text).not.toContain('handleRequests')
    expect(r.text).not.toContain('handleRequestX')
  })
})

describe('brief on an existing file', () => {
  it('names the near symbols of the file when the symbol is misspelt, as read does', () => {
    const asRead = runRead({ spec: 'src/doc.ts::addOn' })
    expect(asRead.text).toContain('addOne')
    const r = runBriefCore({ spec: 'src/doc.ts::addOn' })
    expect(r.code).toBe(1)
    expect(r.text).toContain('Did you mean')
    expect(r.text).toContain('addOne')
  })

  it('shows the doc comment above the symbol', () => {
    const r = runBriefCore({ spec: 'src/doc.ts::addOne' })
    expect(r.code).toBe(0)
    expect(r.text).toContain('Adds one to the input.')
    expect(r.text).toContain('doc comment')
  })
})
