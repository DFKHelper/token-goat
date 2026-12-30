/** `image-slice` writes the format that was asked for: from `--format`, else from the `--out` ending, and refuses a format or quality it cannot honour. Provenance: HAND-DERIVED for the file names and numbers; the format check reads the file's own magic bytes (JPEG FF D8 FF, PNG 89 50 4E 47), which are the formats' published signatures. `image-diff` and `screenshot` take no `--format` or `--quality`, so there is nothing to check on them. */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'

import { run } from '../src/cli.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let proj: string
let src: string
let prevCwd: string
let prevProjectDir: string | undefined
let stdout: string[]
let stderr: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(async () => {
  prevCwd = process.cwd()
  prevProjectDir = process.env['CLAUDE_PROJECT_DIR']
  proj = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-slice-fmt-')))
  src = join(proj, 'big.png')
  writeFileSync(src, await sharp({ create: { width: 120, height: 120, channels: 3, background: { r: 30, g: 90, b: 150 } } }).png().toBuffer())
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

async function slice(...extra: string[]): Promise<number> {
  const prev = process.exitCode
  process.exitCode = 0
  try {
    await run(['node', 'token-goat', 'image-slice', src, '--width', '40', '--height', '40', ...extra])
    return Number(process.exitCode ?? 0)
  } finally {
    process.exitCode = prev
  }
}

function kind(file: string): 'jpeg' | 'png' | 'other' {
  const b = readFileSync(file)
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  return 'other'
}

describe('image-slice output format', () => {
  it.each([
    ['crop.jpg', 'jpeg'],
    ['crop.jpeg', 'jpeg'],
    ['crop.JPG', 'jpeg'],
    ['crop.png', 'png'],
    ['crop.PNG', 'png'],
    ['crop.dat', 'png'],
  ] as const)('takes the format from the --out ending when --format is absent (%s)', async (name, want) => {
    const out = join(proj, name)
    expect(await slice('--out', out)).toBe(0)
    expect(kind(out)).toBe(want)
  })

  it('lets an explicit --format win over the --out ending', async () => {
    const out = join(proj, 'crop.png')
    expect(await slice('--format', 'jpeg', '--out', out)).toBe(0)
    expect(kind(out)).toBe('jpeg')
  })

  it.each([
    ['--format', 'gif'],
    ['--format', 'webp'],
    ['--format', ''],
  ])('refuses an unknown format (%s %s) with one error line naming the accepted values and exits 1', async (flag, value) => {
    const out = join(proj, 'crop.png')
    expect(await slice(flag, value, '--out', out)).toBe(1)
    expect(existsSync(out)).toBe(false)
    const lines = stderr.join('').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/png/)
    expect(lines[0]).toMatch(/jpeg/)
  })

  it.each(['0', '101', '-5', 'abc', '85.5', ''])('refuses --quality %j with one error line naming 1 to 100 and exits 1', async (quality) => {
    const out = join(proj, 'crop.jpg')
    expect(await slice('--quality', quality, '--out', out)).toBe(1)
    expect(existsSync(out)).toBe(false)
    const lines = stderr.join('').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/1 to 100/)
  })

  it.each(['1', '50', '100'])('accepts --quality %s', async (quality) => {
    const out = join(proj, 'crop.jpg')
    expect(await slice('--quality', quality, '--out', out)).toBe(0)
    expect(kind(out)).toBe('jpeg')
  })
})
