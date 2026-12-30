/** Graph commands print file and symbol names with control and format characters escaped, and leave ordinary names byte for byte. Provenance: HAND-DERIVED. The fixtures are small projects whose imports and calls follow from the source text; the escape forms (`\x1b`, `\u202e`, `\u200d`) are the ones src/paths.ts::displaySafeText writes. Names carry U+202E (a bidi override) and U+200D (a zero-width joiner, legal inside an identifier), because Windows forbids an ESC or newline in a file name. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallChain, runImpact } from '../src/graph_commands.js'
import { runArch, runTestFor } from '../src/graph_analysis.js'
import { runDeps } from '../src/graph_inspection.js'
import { indexFileSync } from '../src/parser.js'

const BIDI = String.fromCharCode(0x202e)
const ZWJ = String.fromCharCode(0x200d)
const ESC = String.fromCharCode(27)

let home: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function run(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

function put(rel: string, text: string, index = true): void {
  const full = path.join(home, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  if (index) indexFileSync(full, globalDbPath())
}

function gitTrack(): void {
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: home, stdio: 'ignore' }) }
  git('init')
  git('add', '-A')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'x')
}

function noRaw(text: string): void {
  expect(text).not.toContain(BIDI)
  expect(text).not.toContain(ZWJ)
  expect(text).not.toContain(ESC)
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-graph-safe-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('call-chain and impact escape the names they print', () => {
  beforeEach(() => {
    put('lib.ts', `export function tgSafeTarget(): number { return 1 }\n`)
    put(`caller${BIDI}.ts`, `import { tgSafeTarget } from './lib'\nexport function tgSafe${ZWJ}Caller(): number { return tgSafeTarget() }\n`)
  })

  it('call-chain escapes a caller name and its file', () => {
    const r = run(() => runCallChain({ symbol: 'tgSafeTarget' }))
    expect(r.code, r.stderr).toBe(0)
    noRaw(r.stdout)
    expect(r.stdout).toContain('tgSafeTarget -> tgSafe\\u200dCaller')
  })

  it('impact escapes a caller name and its file in text', () => {
    const r = run(() => runImpact({ symbol: 'tgSafeTarget' }))
    expect(r.code, r.stderr).toBe(0)
    noRaw(r.stdout)
    expect(r.stdout).toContain('tgSafe\\u200dCaller\t(hops: 1)\tcaller\\u202e.ts')
  })

  it('ordinary names print unchanged', () => {
    put('plain.ts', `import { tgSafeTarget } from './lib'\nexport function plainCaller(): number { return tgSafeTarget() }\n`)
    const r = run(() => runImpact({ symbol: 'tgSafeTarget' }))
    expect(r.stdout).toContain('plainCaller\t(hops: 1)\tplain.ts')
  })
})

describe('deps, importers, test-for and arch escape the names they print', () => {
  it('deps lists an internal file and an external specifier escaped', () => {
    put(`sib${BIDI}.ts`, 'export const s = 1\n', false)
    put('main.ts', `import { s } from './sib${BIDI}'\nimport x from 'ext${ESC}[31mred'\nexport const m = [s, x]\n`, false)
    gitTrack()
    const r = run(() => runDeps({ file: path.join(home, 'main.ts') }))
    expect(r.code, r.stderr).toBe(0)
    noRaw(r.stdout)
    expect(r.stdout).toContain('  sib\\u202e.ts')
    expect(r.stdout).toContain('  ext\\x1b[31mred')
  })

  it('importers lists an importing file escaped', () => {
    put('target.ts', 'export const t = 1\n', false)
    put(`imp${BIDI}.ts`, `import { t } from './target'\nexport const i = t\n`, false)
    gitTrack()
    const r = run(() => runDeps({ file: path.join(home, 'target.ts'), importers: true }))
    expect(r.code, r.stderr).toBe(0)
    noRaw(r.stdout)
    expect(r.stdout).toContain('  imp\\u202e.ts')
  })

  it('test-for escapes the test file and its test functions', () => {
    put('lib.ts', 'export function tgLibFn(): number { return 1 }\n')
    put(`lib${BIDI}.test.ts`, `import { tgLibFn } from './lib'\nexport function check${ZWJ}Lib(): number { return tgLibFn() }\n`)
    const r = run(() => runTestFor({ file: path.join(home, 'lib.ts') }))
    expect(r.code, r.stderr).toBe(0)
    noRaw(r.stdout)
    expect(r.stdout).toContain('lib\\u202e.test.ts')
  })

  it('arch escapes the files of a cycle', () => {
    put(`ca${BIDI}.ts`, `import { b } from './cb'\nexport const a = b\n`, false)
    put('cb.ts', `import { a } from './ca${BIDI}'\nexport const b = a\n`, false)
    gitTrack()
    const r = run(() => runArch({ cwd: home }))
    expect(r.code, r.stderr).toBe(0)
    noRaw(r.stdout)
    expect(r.stdout).toMatch(/ca\\u202e\.ts -> cb\.ts|cb\.ts -> ca\\u202e\.ts/)
  })
})
