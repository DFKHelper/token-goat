import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { runConfigGet } from '../src/read_inspect.js'

// PROVENANCE: HAND-DERIVED from the java.util.Properties#load rules (a backslash that ends a line continues it, the next line's leading whitespace is dropped, a comment line is never continued, a later duplicate key replaces an earlier one) and from the YAML 1.2 rule that `---` starts a new document; the javadoc was not re-read for this test.
describe('config-get reads a continued .properties value and every YAML document', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function run(content: string, key: string, name: string): { code: number; out: string; err: string } {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tg-cfgcont-'))
    dirs.push(dir)
    const file = path.join(dir, name)
    writeFileSync(file, content, 'utf-8')
    let out = ''
    let err = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as typeof process.stdout.write)
    vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err += s; return true }) as typeof process.stderr.write)
    const code = runConfigGet({ file, key })
    vi.restoreAllMocks()
    return { code, out, err }
  }

  it('joins a .properties value continued with a trailing backslash', () => {
    const props = 'greeting = hello \\\n      big \\\n   world\nother=1\n'
    const r = run(props, 'greeting', 'app.properties')
    expect(r.code).toBe(0)
    expect(r.out).toBe('hello big world\n')
    expect(run(props, 'other', 'app.properties').out).toBe('1\n')
  })

  it('does not continue a line that ends in an escaped backslash or a comment line', () => {
    const r = run('dir=C:\\\\\nnext=1\n', 'dir', 'app.properties')
    expect(r.out).toBe('C:\\\\\n')
    expect(run('dir=C:\\\\\nnext=1\n', 'next', 'app.properties').out).toBe('1\n')
    expect(run('# note \\\na=1\n', 'a', 'app.properties').out).toBe('1\n')
  })

  it('uses the last value of a repeated .properties key', () => {
    const r = run('a=1\nb=2\na=3\n', 'a', 'app.properties')
    expect(r.code).toBe(0)
    expect(r.out).toBe('3\n')
  })

  it('searches every document of a YAML stream that starts with ---', () => {
    const stream = '---\nfirst: 1\nname: a\n---\nsecond: 2\nname: b\n'
    expect(run(stream, 'second', 'k.yaml').out).toBe('2\n')
    expect(run(stream, 'first', 'k.yml').out).toBe('1\n')
    expect(run(stream, 'name', 'k.yaml').out).toBe('a\n')
    const miss = run(stream, 'third', 'k.yaml')
    expect(miss.code).toBe(1)
    expect(miss.err).toContain('not found')
  })

  it('still reads Markdown frontmatter only', () => {
    const md = '---\ntitle: Hello\n---\n\nbody: text\n'
    expect(run(md, 'title', 'fm.md').out).toBe('Hello\n')
    expect(run(md, 'body', 'fm.md').code).toBe(1)
  })
})
