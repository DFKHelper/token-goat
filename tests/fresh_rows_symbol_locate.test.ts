/** `symbol` and `locate` refresh the files whose rows they print, not the first 25 files their scan happened to visit, and `locate` obeys `indexing.cross_project_symbols = false` for a file of another project. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runLocate } from '../src/read_inspect.js'
import { runSymbol } from '../src/read_symbol.js'
import { captureStdout } from './helpers/capture-stdout.js'

// HAND-DERIVED: a project of one target file plus 30 filler files, and a second project whose 30 files define the same name and sort ahead of the first; the checks only need the file counts to pass the 25-file refresh cap.
const FILLER_FILES = 30

let ownRoot: string
let otherRoot: string
let cwdSpy: ReturnType<typeof vi.spyOn>
let errText: string

function makeRoot(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

function writeIndexed(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  indexFileSync(normalizePath(file), globalDbPath())
}

function fnSource(name: string, lead: number, marker: string): string {
  return `${'// pad\n'.repeat(lead)}export function ${name}(): string {\n  return '${marker}'\n}\n`
}

beforeEach(() => {
  // `a` sorts ahead of `z`, so the other project's rows come first in the machine-wide path order.
  otherRoot = makeRoot('tg-fresh-a-')
  ownRoot = makeRoot('tg-fresh-z-')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(ownRoot)
  errText = ''
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    errText += String(chunk)
    return true
  }) as typeof process.stderr.write)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  delete process.env['TOKEN_GOAT_CROSS_PROJECT_SYMBOLS']
  invalidateConfigCache()
  vi.restoreAllMocks()
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(ownRoot, { recursive: true, force: true })
  fs.rmSync(otherRoot, { recursive: true, force: true })
})

describe('symbol refreshes the files of the rows it prints', () => {
  it('prints the current body of this project when other projects sort first', () => {
    for (let i = 0; i < FILLER_FILES; i++) writeIndexed(path.join(otherRoot, `f${String(i).padStart(2, '0')}.ts`), fnSource('freshSymShared', 0, `other-${i}`))
    const own = path.join(ownRoot, 'src', 'target.ts')
    writeIndexed(own, fnSource('freshSymShared', 0, 'OLD-BODY'))
    fs.writeFileSync(own, fnSource('freshSymShared', 2, 'NEW-BODY'))
    const { text, code } = runSymbol({ name: 'freshSymShared' })
    expect(code, text).toBe(0)
    expect(text).toContain('NEW-BODY')
    expect(text).not.toContain('OLD-BODY')
  })

  it('prints the current body of this project under a --grep filter too', () => {
    for (let i = 0; i < FILLER_FILES; i++) writeIndexed(path.join(otherRoot, `g${String(i).padStart(2, '0')}.ts`), fnSource('freshSymGrep', 0, `other-${i}`))
    const own = path.join(ownRoot, 'src', 'target.ts')
    writeIndexed(own, fnSource('freshSymGrep', 0, 'OLD-BODY'))
    fs.writeFileSync(own, fnSource('freshSymGrep', 2, 'NEW-BODY'))
    const { text, code } = runSymbol({ grep: '^freshSymGrep$' })
    expect(code, text).toBe(0)
    expect(text).toContain('NEW-BODY')
    expect(text).not.toContain('OLD-BODY')
  })
})

describe('locate refreshes the files of the rows it prints', () => {
  it('prints the current span when the matching file is not among the first 25 files', () => {
    for (let i = 0; i < FILLER_FILES; i++) writeIndexed(path.join(ownRoot, `a${String(i).padStart(2, '0')}.ts`), fnSource(`freshLocFiller${i}`, 0, 'x'))
    const own = path.join(ownRoot, 'z_target.ts')
    writeIndexed(own, fnSource('freshLocTarget', 0, 'x'))
    fs.writeFileSync(own, fnSource('freshLocTarget', 2, 'x'))
    let code = -1
    const out = captureStdout(() => {
      code = runLocate({ spec: 'freshLocTarget', projectRoot: ownRoot })
    })
    expect(code).toBe(0)
    expect(out).toContain('z_target.ts:3-5 [function] freshLocTarget')
  })

  it('still lists the nearest names when nothing matched', () => {
    writeIndexed(path.join(ownRoot, 'near.ts'), fnSource('freshLocNearName', 0, 'x'))
    let code = -1
    const out = captureStdout(() => {
      code = runLocate({ spec: 'freshLocNearNam', projectRoot: ownRoot })
    })
    expect(code).toBe(0)
    expect(out).toContain('near.ts:1-3 [function] freshLocNearName')
  })
})

describe('locate with a file of another project', () => {
  function seedOther(): string {
    const file = path.join(otherRoot, 'src', 'thing.ts')
    writeIndexed(file, fnSource('freshLocSecret', 0, 'OTHER-PROJECT-SECRET'))
    return file
  }

  it('answers from the other project while indexing.cross_project_symbols is true', () => {
    const file = seedOther()
    let code = -1
    const out = captureStdout(() => {
      code = runLocate({ spec: 'freshLocSecret', file, projectRoot: ownRoot })
    })
    expect(code).toBe(0)
    expect(out).toContain('freshLocSecret')
  })

  it.each([
    ['--file', (file: string) => ({ spec: 'freshLocSecret', file })],
    ['file::name', (file: string) => ({ spec: `${file}::freshLocSecret` })],
  ])('refuses it with %s when indexing.cross_project_symbols is false', (_label, build) => {
    const file = seedOther()
    process.env['TOKEN_GOAT_CROSS_PROJECT_SYMBOLS'] = 'false'
    invalidateConfigCache()
    let code = -1
    const out = captureStdout(() => {
      code = runLocate({ ...build(file), projectRoot: ownRoot })
    })
    expect(code).toBe(1)
    expect(out).not.toContain('freshLocSecret')
    expect(errText).toContain('outside this project root')
    expect(errText).toContain('indexing.cross_project_symbols = false')
  })

  it('still answers for a file inside this project when confined', () => {
    const own = path.join(ownRoot, 'src', 'mine.ts')
    writeIndexed(own, fnSource('freshLocMine', 0, 'x'))
    process.env['TOKEN_GOAT_CROSS_PROJECT_SYMBOLS'] = 'false'
    invalidateConfigCache()
    let code = -1
    const out = captureStdout(() => {
      code = runLocate({ spec: 'freshLocMine', file: own, projectRoot: ownRoot })
    })
    expect(code).toBe(0)
    expect(out).toContain('freshLocMine')
  })
})
