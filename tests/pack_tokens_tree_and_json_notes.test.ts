// Regression: `pack` on a literal missing path warned and wrote an empty bundle, `tokens --tree --top N` totalled only the rows it showed, and the extra-argument note landed on stdout under `--json`, breaking the parse.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { run } from '../src/cli.js'
import { cmdPack, cmdTokens } from '../src/cli_diagnostics.js'
import { indexableDir } from './helpers/temp-config.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let stdout: string[]
let stderr: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  stdout = []
  stderr = []
  outSpy = spyOnWrite(process.stdout, stdout)
  errSpy = spyOnWrite(process.stderr, stderr)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  vi.restoreAllMocks()
})

describe('pack with a path that does not exist', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tg-w309-pack-'))
    writeFileSync(join(dir, 'real.ts'), 'export const a = 1\n')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('fails like a glob without a match and leaves the output file as it was', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    const target = join(dir, 'bundle.md')
    writeFileSync(target, 'PREVIOUS BUNDLE\n')
    expect(() => cmdPack(['nope/missing.ts'], { output: target })).toThrow(/no files matched: nope\/missing\.ts/)
    expect(readFileSync(target, 'utf8')).toBe('PREVIOUS BUNDLE\n')
  })

  it('still packs when at least one named path exists', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    const target = join(dir, 'bundle2.md')
    cmdPack(['real.ts', 'nope/missing.ts'], { output: target })
    expect(readFileSync(target, 'utf8')).toContain('export const a = 1')
    expect(stderr.join('')).toContain('nope/missing.ts')
  })
})

describe('tokens --tree --top', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tg-w309-tok-'))
    mkdirSync(join(dir, 'big'))
    mkdirSync(join(dir, 'small'))
    writeFileSync(join(dir, 'big', 'one.ts'), 'export const one = "' + 'x'.repeat(4000) + '"\n')
    writeFileSync(join(dir, 'big', 'two.ts'), 'export const two = "' + 'y'.repeat(2000) + '"\n')
    writeFileSync(join(dir, 'small', 'three.ts'), 'export const three = 3\n')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('totals every matched file in a directory line and says how many rows it left out', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    cmdTokens(['big/*.ts', 'small/*.ts'], { tree: true, top: '1' })
    const capped = stdout.join('')
    stdout.length = 0
    cmdTokens(['big/*.ts', 'small/*.ts'], { tree: true })
    const full = stdout.join('')
    const bigLine = (text: string) => /^big\/ \((\d+) tokens, (\d+)%\)/m.exec(text)
    expect(bigLine(capped)?.[0]).toBe(bigLine(full)?.[0])
    expect(capped).toContain('one.ts')
    expect(capped).not.toContain('two.ts')
    expect(capped).toMatch(/\.\.\.and 2 files not shown \(raise --top to see them\)\./)
  })
})

describe('the extra-argument note under --json', () => {
  let dir: string
  beforeAll(() => {
    dir = indexableDir()
    writeFileSync(join(dir, 'a.ts'), 'export function alpha(): number {\n  return 1\n}\n')
    writeFileSync(join(dir, 'b.ts'), 'export function beta(): number {\n  return 2\n}\n')
    writeFileSync(join(dir, 'a.md'), '# Doc A\n\n## Heading A\nbody a\n')
    writeFileSync(join(dir, 'b.md'), '# Doc B\n\n## Heading B\nbody b\n')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const cases: Array<[string, () => string[]]> = [
    ['skeleton', () => ['skeleton', join(dir, 'a.ts'), join(dir, 'b.ts'), '--json']],
    ['outline', () => ['outline', join(dir, 'a.ts'), join(dir, 'b.ts'), '--json']],
    ['read', () => ['read', `${join(dir, 'a.ts')}::alpha`, `${join(dir, 'b.ts')}::beta`, '--json']],
    ['section', () => ['section', `${join(dir, 'a.md')}::Heading A`, `${join(dir, 'b.md')}::Heading B`, '--json']],
    ['symbol', () => ['symbol', 'alpha', 'beta', '--json']],
  ]
  for (const [name, argv] of cases) {
    it(`${name} keeps stdout pure JSON and puts the note on stderr`, async () => {
      const prev = process.exitCode
      try {
        await run(['node', 'token-goat', ...argv()])
      } finally {
        process.exitCode = prev
      }
      const text = stdout.join('')
      expect(() => JSON.parse(text)).not.toThrow()
      expect(text).not.toContain('extra')
      expect(stderr.join('')).toContain('1 extra')
    })
  }
})
