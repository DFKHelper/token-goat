/** `exports` and `imports` take a file list split at commas; a file whose own name holds a comma is still one file when it exists. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runExports, runImports } from '../src/read_inspect.js'
import { captureStdout } from './helpers/capture-stdout.js'

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-comma-name-')))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

// HAND-DERIVED: a comma is a legal file name character on Windows, macOS and Linux; the text is plain TypeScript.
const SOURCE = "import { helper } from './helper-module'\nexport function widget(): number { return helper() }\n"

function write(name: string, text: string = SOURCE): string {
  const abs = path.join(root, name)
  fs.writeFileSync(abs, text)
  return abs
}

function run(fn: () => number): { code: number; out: string } {
  let code = -1
  const out = captureStdout(() => {
    code = fn()
  })
  return { code, out }
}

describe('a file name that holds a comma', () => {
  it('imports reads an existing file named a,b.ts whole', () => {
    const abs = write('a,b.ts')
    const { code, out } = run(() => runImports({ file: abs, projectRoot: root }))
    expect(out).toContain('./helper-module')
    expect(out).not.toContain('# Imports:')
    expect(code).toBe(0)
  })

  it('imports reads it whole when the path is relative to the project root', () => {
    write('a,b.ts')
    const { code, out } = run(() => runImports({ file: 'a,b.ts', projectRoot: root }))
    expect(out).toContain('./helper-module')
    expect(code).toBe(0)
  })

  it('exports reads an existing file named a,b.ts whole', () => {
    const abs = write('a,b.ts')
    indexFileSync(normalizePath(abs), globalDbPath())
    const { code, out } = run(() => runExports({ file: abs, json: true, projectRoot: root }))
    expect((JSON.parse(out) as Array<{ name: string }>).map((r) => r.name)).toEqual(['widget'])
    expect(code).toBe(0)
  })

  it('a list of two real files is still answered per file', () => {
    const first = write('one.ts')
    const second = write('two.ts')
    const { code, out } = run(() => runImports({ file: `${first},${second}`, projectRoot: root }))
    expect(out).toContain(`# Imports: ${first}`)
    expect(out).toContain(`# Imports: ${second}`)
    expect(code).toBe(0)
  })

  it('a list that mixes a real comma-named file with others is still split', () => {
    const comma = write('a,b.ts')
    const other = write('two.ts')
    const { out } = run(() => runImports({ file: `${comma},${other}`, projectRoot: root }))
    expect(out).toContain(`# Imports: ${other}`)
    expect(out).toContain('# Imports: ')
  })
})
