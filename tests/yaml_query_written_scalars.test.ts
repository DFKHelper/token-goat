/** yaml-query prints a number as the file wrote it (0644, 0o644, 1e3, 1.10); `--json` keeps a number literal JSON can hold and gives a string for one it cannot. Provenance: HAND-DERIVED from the YAML text written in the fixture. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { run } from '../src/cli.js'
import { queryJson } from '../src/json_path_eval.js'
import { parseYamlDocumentKeepingIntegers, runYamlQuery } from '../src/read_structured_data.js'

const FIXTURE = 'mode: 0644\no: 0o644\ne: 1e3\nv: 1.10\ny: yes\nd: 2001-01-01\nn: 42\nbig: 12345678901234567890\n'

describe('yaml-query prints scalars as written', () => {
  let root: string
  let file: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-yaml-written-'))
    file = join(root, 'a.yaml')
    writeFileSync(file, FIXTURE)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  async function query(path: string, json = false): Promise<string> {
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })
    await run(['node', 'token-goat', 'yaml-query', file, path, ...(json ? ['--json'] : [])])
    vi.restoreAllMocks()
    return out.join('').trim()
  }

  it.each([
    ['mode', '0644'],
    ['o', '0o644'],
    ['e', '1e3'],
    ['v', '1.10'],
    ['y', '"yes"'],
    ['d', '"2001-01-01"'],
    ['n', '42'],
    ['big', '12345678901234567890'],
  ])('plain output of %s is the written text', async (path, written) => {
    expect(await query(path)).toBe(written)
  })

  it('--json gives a string for a number JSON has no literal for, and the same number for one it has', async () => {
    expect(await query('mode', true)).toBe('"0644"')
    expect(await query('o', true)).toBe('"0o644"')
    expect(await query('e', true)).toBe('1000')
    expect(await query('v', true)).toBe('1.1')
    expect(await query('n', true)).toBe('42')
  })
})

/** Provenance of the filter rows below: HAND-DERIVED (the value is what the YAML text spells, the expected answer is arithmetic on that value and the literal, not a read of the matcher). A YAML number kept as written (0.50, 1.0, 1e3, 0644, 0x1F) filters by value like a plain number, and a whole number past the safe range compares by its exact digits. */
type Num = number | bigint

interface Row {
  written: string
  value: Num
  literals: string[]
}

const BIG = '1234567890123456789'

const ROWS: Row[] = [
  { written: '0.50', value: 0.5, literals: ['0.5', '0.50', '0.1', '0.6', '.5'] },
  { written: '1.0', value: 1, literals: ['1', '1.0', '0.5', '2', '1.00'] },
  { written: '1e3', value: 1000, literals: ['1000', '1e3', '999', '1001'] },
  { written: '.5', value: 0.5, literals: ['0.5', '.5', '0.4', '0.6'] },
  { written: '0644', value: 644, literals: ['644', '0644', '600', '700'] },
  { written: '0x1F', value: 31, literals: ['31', '30', '32', '0x1F'] },
  { written: '-0.0', value: -0, literals: ['0', '-0', '-0.0', '1', '-1'] },
  { written: '.inf', value: Infinity, literals: ['1', '1000', '-1'] },
  { written: '.nan', value: NaN, literals: ['1', '0'] },
  { written: BIG, value: BigInt(BIG), literals: [BIG, '1234567890123456788', '1234567890123456790', '1234567890123456800'] },
]

const OPS = ['=', '!=', '<', '>', '>='] as const

function expected(op: (typeof OPS)[number], a: Num, lit: string): boolean {
  const b: Num = typeof a === 'bigint' ? BigInt(lit) : Number(lit)
  const x = a as number
  const y = b as number
  switch (op) {
    case '=':
      return x === y
    case '!=':
      return !(x === y)
    case '<':
      return x < y
    case '>':
      return x > y
    default:
      return x >= y
  }
}

function matches(written: string, op: string, lit: string): boolean {
  const data = parseYamlDocumentKeepingIntegers(`items:\n  - v: ${written}\n    id: a\n`)
  return queryJson(data, `items[v${op}${lit}].id`).items.length === 1
}

describe('a filter compares a number kept as written by its value', () => {
  for (const row of ROWS) {
    for (const lit of row.literals) {
      for (const op of OPS) {
        it(`${row.written} ${op} ${lit}`, () => {
          expect(matches(row.written, op, lit)).toBe(expected(op, row.value, lit))
        })
      }
    }
  }

  it('does not throw on a decimal against an ordering operator', () => {
    expect(() => matches('0.50', '>', '0.1')).not.toThrow()
  })

  it('prints the number as the file wrote it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-yaml-written-'))
    try {
      const f = join(dir, 'a.yaml')
      writeFileSync(f, 'items:\n  - cpu: 0.50\n    name: web\n')
      let out = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => {
        out += s
        return true
      }
      try {
        runYamlQuery({ file: f, path: 'items[0].cpu' })
      } finally {
        process.stdout.write = orig
      }
      expect(out.trim()).toBe('0.50')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a query that lists several values prints each number as written', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-yaml-list-'))
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  async function listed(yaml: string, path: string, json = false): Promise<string> {
    const f = join(root, 'a.yaml')
    writeFileSync(f, yaml)
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })
    await run(['node', 'token-goat', 'yaml-query', f, path, ...(json ? ['--json'] : [])])
    vi.restoreAllMocks()
    return out.join('').trim()
  }

  const DOC = 'items:\n  - v: 0.50\n    ver: 1.10\n    n: 3\n  - v: 1.0\n    ver: 2.20\n    n: 4\n'

  it('prints a listed 0.50 and 1.10 as written', async () => {
    expect((await listed(DOC, 'items[*].v')).split('\n')).toEqual(['0.50', '1.0'])
    expect((await listed(DOC, 'items[*].ver')).split('\n')).toEqual(['1.10', '2.20'])
  })

  it('prints a projected number as written', async () => {
    const text = await listed(DOC, 'items[*].{v, ver}')
    expect(text).toContain('0.50')
    expect(text).toContain('1.10')
    expect(text).not.toContain('1.1,')
  })

  it('keeps --json valid JSON with the written number where JSON can hold it', async () => {
    const text = await listed(DOC, 'items[*].ver', true)
    const parsed = JSON.parse(text) as { items: unknown[] }
    expect(parsed.items).toEqual([1.1, 2.2])
    expect(text).toContain('1.10')
  })

  it('keeps a form JSON has no literal for as a string under --json', async () => {
    const text = await listed('a: 0644\nb: 0644\nc: [0644, 1]\n', 'c[*]', true)
    expect((JSON.parse(text) as { items: unknown[] }).items).toEqual(['0644', 1])
  })

  it('still hides a listed number under a secret name', async () => {
    const text = await listed('items:\n  - password: 1.10\n  - password: 2.20\n', 'items[*].password')
    expect(text).not.toContain('1.10')
    expect(text).not.toContain('2.20')
    const projected = await listed('items:\n  - password: 1.10\n    x: 1.10\n', 'items[*].{password, x}')
    expect(projected).toContain('"password":"[REDACTED')
    expect(projected).toContain('"x":1.10')
    const nested = await listed('items:\n  - password:\n      a: 1.10\n    y: 0.50\n', 'items[*].{password, y}')
    expect(nested).not.toContain('1.10')
    expect(nested).toContain('"y":0.50')
  })
})

describe('a miss shows a large whole number by its digits', () => {
  it('lists the digits, not "an object"', () => {
    const data = parseYamlDocumentKeepingIntegers(`items:\n  - id: 12345678901234567890\n`)
    const r = queryJson(data, 'items[id=7].id')
    expect(r.items).toHaveLength(0)
    expect(r.emptiedBy ?? '').toContain('12345678901234567890')
    expect(r.emptiedBy ?? '').not.toContain('object')
  })

  it('still hides it under a secret key', () => {
    const data = parseYamlDocumentKeepingIntegers(`items:\n  - password: 12345678901234567890\n`)
    const r = queryJson(data, 'items[password=7].password')
    expect(r.emptiedBy ?? '').not.toContain('12345678901234567890')
    expect(r.emptiedBy ?? '').not.toContain('object')
  })

  it('calls a large number a number when the reached value is described', () => {
    const data = parseYamlDocumentKeepingIntegers(`n: 12345678901234567890\n`)
    const r = queryJson(data, 'n[a=1]')
    expect(r.emptiedBy ?? '').toContain('is a number')
  })
})
