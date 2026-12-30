import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runBlame } from '../src/graph_analysis.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRead } from '../src/read_commands.js'

// HAND-DERIVED from the w408 brief: a prototype beside its one definition resolves to the definition, an ambiguous name whose bodies together fit 80 lines is answered with every body, and anything else keeps the refusal. Line numbers below are counted by hand from the strings. A made-up credential shaped like a GitHub token (ghp_ plus 36 characters), not a real one.
const FAKE_TOKEN = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'

const bigClass = (cls: string, name: string): string => `class ${cls} {\n  ${name}(): number {\n${'    const x = 1\n'.repeat(45)}    return 1\n  }\n}\n`

const FILES: Record<string, string> = {
  'src/wide.ts': `export class W {\n  dupWide(): string {\n    return '${'y'.repeat(4500)}'\n  }\n}\nexport function dupWide(): string {\n  return '${'y'.repeat(4500)}'\n}\n`,
  'src/m.c': 'int calc(int a);\nint calc(int a) {\n  return a * 2;\n}\n',
  'src/small.ts': 'class A {\n  dupSmall(): number {\n    return 11\n  }\n}\nclass B {\n  dupSmall(): number {\n    return 22\n  }\n}\n',
  'src/big.ts': bigClass('A', 'dupBig') + bigClass('B', 'dupBig'),
  'src/key.ts': `class A {\n  dupKey(): string {\n    return '${FAKE_TOKEN}'\n  }\n}\nclass B {\n  dupKey(): string {\n    return 'plain'\n  }\n}\n`,
}

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-amb-bodies-')))
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"p"}\n')
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  for (const [rel, text] of Object.entries(FILES)) {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    indexFileSync(normalizePath(file), globalDbPath())
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const read = (spec: string): { text: string; code: number } => runRead({ spec, projectRoot: root })

describe('read of an ambiguous name', () => {
  it('serves the definition, not the prototype, and names where the prototype is', () => {
    const r = read('src/m.c::calc')
    expect(r.code).toBe(0)
    expect(r.text).not.toContain('Ambiguous')
    expect(r.text).toContain('return a * 2')
    expect(r.text).toContain('declared at src/m.c:1')
  })

  it('prints every body under its own file::name@line when together they fit 80 lines', () => {
    const r = read('src/small.ts::dupSmall')
    expect(r.code).toBe(0)
    expect(r.text).toContain('src/small.ts::dupSmall@2')
    expect(r.text).toContain('src/small.ts::dupSmall@7')
    expect(r.text).toContain('return 11')
    expect(r.text).toContain('return 22')
  })

  it('refuses, naming the picks, when the bodies together are over 80 lines', () => {
    const r = read('src/big.ts::dupBig')
    expect(r.code).toBe(1)
    expect(r.text).toContain('Ambiguous symbol "dupBig"')
    expect(r.text).not.toContain('const x = 1')
  })

  it('refuses when a few very long lines make the bodies more than 8,000 characters', () => {
    const r = read('src/wide.ts::dupWide')
    expect(r.code).toBe(1)
    expect(r.text).toContain('Ambiguous symbol "dupWide"')
    expect(r.text).not.toContain('yyyy')
  })

  it('redacts a credential inside one of the printed bodies', () => {
    const r = read('src/key.ts::dupKey')
    expect(r.code).toBe(0)
    expect(r.text).toContain('return \'plain\'')
    expect(r.text).not.toContain(FAKE_TOKEN)
  })

  it('still picks one body by its qualified spelling', () => {
    const r = read('src/small.ts::A.dupSmall')
    expect(r.code).toBe(0)
    expect(r.text).toContain('return 11')
    expect(r.text).not.toContain('return 22')
  })
})

describe('a command that shares the refusing resolver', () => {
  it.each(['src/small.ts::dupSmall', 'src/m.c::calc'])('blame still refuses the ambiguous %s', (spec) => {
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as typeof process.stderr.write)
    expect(runBlame({ spec })).toBe(1)
    expect(written.join('')).toContain('Ambiguous symbol')
  })
})
