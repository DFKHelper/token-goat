/** Odd file names and image arguments: `affected --stdin` decodes git-quoted names and finds root-relative ones from a subfolder, `image-diff` honours the host's read rules, and `image-slice` refuses numbers it cannot use. Provenance: HAND-DERIVED for the paths and numbers (the quoted spelling is git's documented core.quotePath C-style form of the UTF-8 bytes C3 A9), CAPTURE for none. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'

import { computeAffected } from '../src/affected.js'
import { run } from '../src/cli.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// The 1x1 PNG from the PNG specification's minimal example (one white pixel).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64')

let proj: string
let prevCwd: string
let prevProjectDir: string | undefined
let stdout: string[]
let stderr: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  prevCwd = process.cwd()
  prevProjectDir = process.env['CLAUDE_PROJECT_DIR']
  proj = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-odd-')))
  mkdirSync(join(proj, '.claude'))
  writeFileSync(join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(locked/**)'] } }))
  for (const dir of ['locked', 'open']) {
    mkdirSync(join(proj, dir))
    writeFileSync(join(proj, dir, 'p.png'), PNG)
  }
  process.chdir(proj)
  process.env['CLAUDE_PROJECT_DIR'] = proj
  resetReadDenyCache()
  stdout = []
  stderr = []
  outSpy = spyOnWrite(process.stdout, stdout)
  errSpy = spyOnWrite(process.stderr, stderr)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  process.chdir(prevCwd)
  if (prevProjectDir === undefined) delete process.env['CLAUDE_PROJECT_DIR']
  else process.env['CLAUDE_PROJECT_DIR'] = prevProjectDir
  resetReadDenyCache()
  rmSync(proj, { recursive: true, force: true })
})

/** Runs the CLI in process and returns the exit code the command set. */
async function runCli(args: string[]): Promise<number> {
  const prev = process.exitCode
  process.exitCode = 0
  try {
    await run(['node', 'token-goat', ...args])
    return Number(process.exitCode ?? 0)
  } finally {
    process.exitCode = prev
  }
}

describe('image-diff honours the host read rules', () => {
  it('refuses when either file is denied and reports nothing about it', async () => {
    const code = await runCli(['image-diff', join(proj, 'locked', 'p.png'), join(proj, 'open', 'p.png')])
    expect(stdout.join('')).not.toContain('IDENTICAL')
    expect(code).not.toBe(0)
    stdout.length = 0
    const codeB = await runCli(['image-diff', join(proj, 'open', 'p.png'), join(proj, 'locked', 'p.png')])
    expect(stdout.join('')).not.toContain('IDENTICAL')
    expect(codeB).not.toBe(0)
  })

  it('still diffs two open files', async () => {
    const code = await runCli(['image-diff', join(proj, 'open', 'p.png'), join(proj, 'open', 'p.png')])
    expect(code).toBe(0)
    expect(stdout.join('')).toContain('IDENTICAL')
  })
})

describe('image-slice refuses arguments it cannot use', () => {
  it.each([
    ['an unparsable offset', ['-x=10', '-y=20', '--width', '100', '--height', '100']],
    ['a negative offset', ['-x', '-5']],
    ['a zero width', ['--width', '0']],
    ['a zero height', ['--height', '0']],
    ['a non-numeric width', ['--width', 'abc']],
  ])('%s writes no file and exits non-zero', async (_label, extra) => {
    const out = join(proj, 'crop.png')
    const big = join(proj, 'open', 'big.png')
    writeFileSync(big, await sharp({ create: { width: 200, height: 200, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toBuffer())
    const code = await runCli(['image-slice', big, ...extra, '--out', out])
    expect(existsSync(out)).toBe(false)
    expect(code).not.toBe(0)
  })

  it('still writes the crop for valid numbers', async () => {
    const out = join(proj, 'crop.png')
    const code = await runCli(['image-slice', join(proj, 'open', 'p.png'), '-x', '0', '-y', '0', '--width', '1', '--height', '1', '--out', out])
    expect(code).toBe(0)
    expect(existsSync(out)).toBe(true)
  })
})

describe('affected finds odd and root-relative names', () => {
  function gitProject(): void {
    mkdirSync(join(proj, 'sub'))
    writeFileSync(join(proj, 'core.ts'), 'export const core = 1\n')
    writeFileSync(join(proj, 'caf\u00e9.ts'), 'export const cafe = 1\n')
    writeFileSync(join(proj, 'core.test.ts'), "import { core } from './core.js'\nexport const t = core\n")
    writeFileSync(join(proj, 'cafe.test.ts'), "import { cafe } from './caf\u00e9.js'\nexport const t = cafe\n")
    writeFileSync(join(proj, 'sub', 'keep.ts'), 'export const keep = 1\n')
    const git = (...args: string[]): void => {
      spawnSync('git', args, { cwd: proj, encoding: 'utf-8' })
    }
    git('init')
    git('add', '-A')
  }

  it('finds a root-relative name when run from a subfolder', () => {
    gitProject()
    const res = computeAffected({ files: ['core.ts'], cwd: join(proj, 'sub') })
    expect(res.unknownSeeds).toEqual([])
    expect(res.testFiles).toContain('core.test.ts')
  })

  it('still names a file found neither way', () => {
    gitProject()
    const res = computeAffected({ files: ['nowhere.ts'], cwd: join(proj, 'sub') })
    expect(res.unknownSeeds).toEqual(['nowhere.ts'])
  })

  it('decodes a git-quoted name read from stdin', () => {
    gitProject()
    const bundle = join(prevCwd, 'dist', 'token-goat.mjs')
    const res = spawnSync(process.execPath, [bundle, 'affected', '--stdin', '--json'], {
      cwd: proj,
      input: '"caf\\303\\251.ts"\n',
      encoding: 'utf-8',
      env: { ...process.env, TOKEN_GOAT_HOME: join(proj, '.home') },
    })
    const parsed = JSON.parse(res.stdout) as { testFiles: string[]; unknownSeeds: string[] }
    expect(parsed.unknownSeeds).toEqual([])
    expect(parsed.testFiles).toContain('cafe.test.ts')
  })
})
