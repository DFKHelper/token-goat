// Provenance: HAND-DERIVED. The trees are built on disk below and each expectation follows from the glob rule written in the case text (a skipped name stops a hit unless the pattern names it or the last segment is a plain file), not from the matcher's own code.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { expandGlobs } from '../src/cli_diagnostics.js'

let root = ''

function write(rel: string, text = 'x\n'): void {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
}

function rels(patterns: string[]): string[] {
  return expandGlobs(root, patterns)
    .map((p) => path.relative(root, p).split(path.sep).join('/'))
    .sort()
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-glob-skip-'))
  write('scripts/build')
  write('scripts/env')
  write('scripts/target')
  write('scripts/run.sh')
  write('node_modules/dep/a.json')
  write('node_modules/dep/b.md')
  write('src/c.json')
  write('src/d.md')
  write('dist/a/x.js')
  write('src/y.js')
  write('top.json')
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('expandGlobs skip list', () => {
  it('packs a plain file named like a skipped folder', () => {
    expect(rels(['scripts/*'])).toEqual(['scripts/build', 'scripts/env', 'scripts/run.sh', 'scripts/target'])
  })

  it('a brace pattern naming node_modules returns that folder files', () => {
    const hits = rels(['{node_modules,src}/**/*.json'])
    expect(hits).toContain('node_modules/dep/a.json')
    expect(hits).toContain('src/c.json')
  })

  it('a brace pattern with a slash inside names dist', () => {
    expect(rels(['{dist/a,src}/*.js'])).toEqual(['dist/a/x.js', 'src/y.js'])
  })

  it('a sweeping pattern still leaves out node_modules', () => {
    const md = rels(['**/*.md'])
    expect(md).toEqual(['src/d.md'])
    expect(rels(['*/*.json'])).toEqual(['src/c.json'])
  })

  it('a star does not return the skipped folder itself', () => {
    expect(rels(['*'])).not.toContain('node_modules')
    expect(rels(['*'])).toContain('top.json')
  })
})
