/** Pack must not drop input in silence: a folder is named with its reason, an installed package tree stays out of a glob, a Markdown fence cannot be closed by the file's own backticks, and an unknown --format is refused. Drives the built bundle like pack_cli.test.ts. Provenance: HAND-DERIVED (expected outputs computed from the inputs written here, not from the implementation). */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runBatched, stopBatchCli } from './helpers/batch-cli.js'

let tmpDir: string

function run(args: string[]): ReturnType<typeof runBatched> {
  return runBatched(args, { cwd: tmpDir })
}

function write(rel: string, text: string): void {
  const full = path.join(tmpDir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-gaps-'))
  write('hello.ts', 'export const greeting = "hello-marker"\n')
  fs.mkdirSync(path.join(tmpDir, 'somefolder'))
})

afterAll(() => {
  stopBatchCli()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('pack names what it leaves out', () => {
  it('a folder alone exits 1, is named, and leaves an old output file untouched', async () => {
    const dest = path.join(tmpDir, 'old-out.md')
    fs.writeFileSync(dest, 'OLD CONTENT')
    const r = await run(['pack', 'somefolder', '--output', dest])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('somefolder')
    expect(r.stderr).toContain('not a regular file')
    expect(fs.readFileSync(dest, 'utf8')).toBe('OLD CONTENT')
  })

  it('a folder beside a file packs the file, names the folder and exits 0', async () => {
    const r = await run(['pack', 'somefolder', 'hello.ts'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('hello-marker')
    expect(r.stderr).toContain('somefolder')
  })

  it('a folder beside a file is named once in xml too', async () => {
    const r = await run(['pack', 'somefolder', 'hello.ts', '--format', 'xml'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr.split('somefolder').length - 1).toBe(1)
  })
})

describe('pack glob scope', () => {
  it('a recursive glob leaves out node_modules', async () => {
    write('proj/tsconfig.json', '{"mark":"own-config"}\n')
    write('proj/node_modules/dep/tsconfig.json', '{"mark":"installed-config"}\n')
    const r = await run(['pack', 'proj/**/tsconfig.json'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('own-config')
    expect(r.stdout).not.toContain('installed-config')
  })

  it('a glob that names node_modules itself still reaches it', async () => {
    write('proj2/node_modules/dep/data.json', '{"mark":"named-installed"}\n')
    const r = await run(['pack', 'proj2/node_modules/**/*.json'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('named-installed')
  })

  it('a second pack over its own output does not take the output in', async () => {
    write('notes/a.md', 'alpha-note\n')
    const dest = path.join(tmpDir, 'notes', 'bundle.md')
    const first = await run(['pack', 'notes/**/*.md', '--output', dest])
    expect(first.status, first.stderr).toBe(0)
    const second = await run(['pack', 'notes/**/*.md', '--output', dest])
    expect(second.status, second.stderr).toBe(0)
    const text = fs.readFileSync(dest, 'utf8')
    expect(text.split('Packed context').length - 1).toBe(1)
    expect(text.split('alpha-note').length - 1).toBe(1)
  })

  // Provenance: HAND-DERIVED. A folder reached through a link is the same folder, so the output named through the link is the file the glob finds under the real path (macOS reaches its temp folder through such a link).
  it('a second pack over its own output, named through a link to the folder, does not take the output in', async () => {
    const real = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-link-real-')))
    const link = `${real}-link`
    fs.symlinkSync(real, link, 'junction')
    try {
      fs.mkdirSync(path.join(real, 'notes'))
      fs.writeFileSync(path.join(real, 'notes', 'a.md'), 'alpha-note\n')
      const dest = path.join(link, 'notes', 'bundle.md')
      const at = (args: string[]): ReturnType<typeof runBatched> => runBatched(args, { cwd: real })
      const first = await at(['pack', 'notes/**/*.md', '--output', dest])
      expect(first.status, first.stderr).toBe(0)
      const second = await at(['pack', 'notes/**/*.md', '--output', dest])
      expect(second.status, second.stderr).toBe(0)
      const text = fs.readFileSync(dest, 'utf8')
      expect(text.split('Packed context').length - 1).toBe(1)
      expect(text.split('alpha-note').length - 1).toBe(1)
    } finally {
      fs.rmSync(link, { force: true })
      fs.rmSync(real, { recursive: true, force: true })
    }
  })
})

describe('pack Markdown fence', () => {
  function fenceAround(text: string, rel: string): string[] {
    const lines = text.split('\n')
    const at = lines.findIndex((l) => l === `## \`${rel}\``)
    expect(at).toBeGreaterThan(-1)
    const open = lines.slice(at + 1).find((l) => l.startsWith('`')) ?? ''
    const fence = /^`+/.exec(open)?.[0] ?? ''
    const close = lines.lastIndexOf(fence)
    return [fence, String(close > at)]
  }

  it('a file holding a three-backtick block gets a longer fence', async () => {
    write('fence3.md', 'before\n```js\ncode\n```\nafter\n')
    const r = await run(['pack', 'fence3.md'])
    expect(r.status, r.stderr).toBe(0)
    const [fence, closed] = fenceAround(r.stdout, 'fence3.md')
    expect(fence.length).toBe(4)
    expect(closed).toBe('true')
  })

  it('a file holding a four-backtick block gets a five-backtick fence', async () => {
    write('fence4.md', '````md\ninner\n````\n')
    const r = await run(['pack', 'fence4.md'])
    const [fence] = fenceAround(r.stdout, 'fence4.md')
    expect(fence.length).toBe(5)
  })

  it('a file with no backticks keeps the three-backtick fence', async () => {
    write('fence0.md', 'plain text\n')
    const r = await run(['pack', 'fence0.md'])
    const [fence] = fenceAround(r.stdout, 'fence0.md')
    expect(fence.length).toBe(3)
  })

  it('a long run of backticks is measured without stalling', async () => {
    write('fenceLong.md', '`'.repeat(200000) + '\n')
    const r = await run(['pack', 'fenceLong.md'])
    expect(r.status, r.stderr).toBe(0)
    const [fence] = fenceAround(r.stdout, 'fenceLong.md')
    expect(fence.length).toBe(200001)
  })
})

describe('pack --format', () => {
  it('an unknown value is refused with the valid ones', async () => {
    const r = await run(['pack', 'hello.ts', '--format', 'html'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('md, xml, text')
    expect(r.stdout).toBe('')
  })
})
