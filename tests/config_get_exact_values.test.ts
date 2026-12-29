import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { runConfigGet } from '../src/read_inspect.js'

// PROVENANCE: HAND-DERIVED. Every file below is written out in full and each expected text is the literal the file holds: an integer is the digits typed in it, a TOML date is the form TOML 1.0 writes (https://toml.io/en/v1.0.0#local-date) and not a JavaScript Date rendering. Nothing here is read off the code under test.
const BIG = '1234567890123456789'
const BIG2 = '9007199254740993'

describe('config-get prints the value the file wrote', () => {
  const dirs: string[] = []
  const savedTz = process.env['TZ']

  beforeEach(() => {
    // A zone west of UTC, so a date printed through the local clock lands on another day on any machine.
    process.env['TZ'] = 'America/Chicago'
    // The zone must have taken effect in this process on every platform; January 15 in Chicago is UTC-6, which reads 360.
    expect(new Date(2024, 0, 15, 12).getTimezoneOffset()).toBe(360)
  })

  afterEach(() => {
    if (savedTz === undefined) delete process.env['TZ']
    else process.env['TZ'] = savedTz
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function run(name: string, content: string, key: string): { code: number; out: string; err: string } {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tg-cfgexact-'))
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

  describe('a long integer', () => {
    it('keeps its digits as a JSON scalar', () => {
      const r = run('a.json', `{"id": ${BIG}}`, 'id')
      expect(r.code).toBe(0)
      expect(r.out).toContain(BIG)
    })
    it('keeps its digits inside a JSON table', () => {
      const r = run('a.json', `{"owner": {"id": ${BIG}, "n": ${BIG2}}}`, 'owner')
      expect(r.code).toBe(0)
      expect(r.out).toContain(BIG)
      expect(r.out).toContain(BIG2)
    })
    it('keeps its digits as a JSONC scalar', () => {
      const r = run('a.jsonc', `{\n  // the id\n  "id": ${BIG}\n}`, 'id')
      expect(r.code).toBe(0)
      expect(r.out).toContain(BIG)
    })
    it('keeps its digits as a YAML scalar', () => {
      const r = run('a.yaml', `id: ${BIG}\n`, 'id')
      expect(r.code).toBe(0)
      expect(r.out).toContain(BIG)
    })
    it('keeps its digits inside a YAML table', () => {
      const r = run('a.yaml', `owner:\n  id: ${BIG}\n`, 'owner')
      expect(r.code).toBe(0)
      expect(r.out).toContain(BIG)
    })
    it('keeps its digits inside a YAML list', () => {
      const r = run('a.yaml', `ids:\n  - ${BIG}\n  - ${BIG2}\n`, 'ids')
      expect(r.code).toBe(0)
      expect(r.out).toContain(BIG)
      expect(r.out).toContain(BIG2)
    })
    it('keeps its digits inside a Markdown frontmatter table', () => {
      const r = run('a.md', `---\nowner:\n  id: ${BIG}\n---\n# Title\n`, 'owner')
      expect(r.code).toBe(0)
      expect(r.out).toContain(BIG)
    })
    it('keeps its digits as a TOML scalar beside tables', () => {
      const r = run('a.toml', `[owner]\nid = ${BIG}\n\n[servers]\nname = "a"\n`, 'owner.id')
      expect(r.code).toBe(0)
      expect(r.out.trim()).toBe(BIG)
    })
    it('keeps its digits inside a TOML table, bare and not quoted', () => {
      const r = run('a.toml', `[owner]\nid = ${BIG}\n\n[servers]\nname = "a"\n`, 'owner')
      expect(r.code).toBe(0)
      expect(r.out).toContain(`"id":${BIG}`)
      const s = run('a.toml', `[owner]\nid = ${BIG}\n\n[servers]\nname = "a"\n`, 'servers')
      expect(s.code).toBe(0)
      expect(s.out).toContain('"name":"a"')
    })
  })

  describe('a TOML date', () => {
    const DATES = [
      '[d]',
      'day = 2024-01-15',
      'time = 07:32:00',
      'local = 2024-01-15T07:32:00',
      'offset = 2024-01-15T07:32:00-06:00',
      'utc = 2024-01-15T00:30:00Z',
      'frac = 07:32:00.5',
      '',
    ].join('\n')
    it.each([
      ['d.day', '2024-01-15'],
      ['d.time', '07:32:00'],
      ['d.local', '2024-01-15T07:32:00'],
      ['d.offset', '2024-01-15T07:32:00-06:00'],
      ['d.utc', '2024-01-15T00:30:00Z'],
      ['d.frac', '07:32:00.5'],
    ])('prints %s as written', (key, written) => {
      const r = run('d.toml', DATES, key)
      expect(r.code).toBe(0)
      expect(r.out.trim()).toBe(written)
    })
    it('prints the written dates inside a printed table', () => {
      const r = run('d.toml', DATES, 'd')
      expect(r.code).toBe(0)
      expect(r.out).toContain('"day":"2024-01-15"')
      expect(r.out).toContain('"time":"07:32:00"')
    })
  })

  describe('a TOML file the parser refuses', () => {
    it('is named as not valid TOML, with the line, when a table is declared twice', () => {
      const r = run('t.toml', '[a]\nx = 1\n[a]\ny = "NEEDLE-quoted-text"\n', 'a')
      expect(r.code).toBe(1)
      expect(r.err).toContain('not valid TOML')
      expect(r.err).toMatch(/line 3\b/)
      expect(r.err).not.toContain('NEEDLE')
      expect(r.err).not.toContain('not found in')
    })
    it('still answers a plain key the line scan can see', () => {
      const r = run('t.toml', '[a]\nx = 1\n[a]\ny = 2\n', 'a.x')
      expect(r.code).toBe(0)
      expect(r.out.trim()).toBe('1')
    })
    it('keeps the not-found message for a valid file that lacks the key', () => {
      const r = run('t.toml', '[a]\nx = 1\n', 'nope')
      expect(r.code).toBe(1)
      expect(r.err).toContain('not found in')
      expect(r.err).not.toContain('not valid TOML')
    })
    it('does not answer for a key of an array table from the table before it', () => {
      const r = run('t.toml', '[owner.home]\nzone = "a"\n[[servers]]\nregion = "eu"\n[owner.home]\n', 'owner.home.region')
      expect(r.code).toBe(1)
      expect(r.out).not.toContain('eu')
    })
  })

  describe('a key after an array table in an INI file', () => {
    it('keeps its present answer', () => {
      const r = run('c.ini', '[owner.home]\nzone = a\n[[servers]]\nregion = eu\n', 'owner.home.region')
      expect(r.out).toContain('eu')
      expect(r.code).toBe(0)
    })
  })
})
