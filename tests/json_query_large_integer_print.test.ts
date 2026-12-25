/** json-query and yaml-query printed a whole number above the safe integer range with the value JavaScript stores for it, so 12345678901234567890 came out as 12345678901234567000. The printed value is now the number as the file wrote it, while filters and comparisons still see the plain number. Provenance of every fixture below: HAND-DERIVED (typed here from the case; the expected text is the file's own text). */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { queryJson } from '../src/json_query.js'
import { parseJsonKeepingLargeIntegers } from '../src/jsonc_text.js'
import { runJsonQuery, runYamlQuery } from '../src/read_structured_data.js'

const BIG = '12345678901234567890'

function capture(fn: () => void): { stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => {
    stdout += s
    return true
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = (s: string) => {
    stderr += s
    return true
  }
  try {
    fn()
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
  return { stdout, stderr }
}

describe('json-query prints a large whole number as the file wrote it', () => {
  let tempDir: string
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bigint-'))
  })
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('prints an unsafe integer leaf unchanged when the whole document is queried', () => {
    const f = path.join(tempDir, 'big.json')
    fs.writeFileSync(f, `{"id": ${BIG}, "name": "x"}`)
    const { stdout } = capture(() => {
      runJsonQuery({ file: f, path: '$' })
    })
    expect(stdout).toContain(`"id": ${BIG}`)
    expect(stdout).not.toContain('12345678901234567000')
  })

  it('prints an unsafe integer leaf unchanged in --json output', () => {
    const f = path.join(tempDir, 'big.json')
    fs.writeFileSync(f, `{"id": ${BIG}}`)
    const { stdout } = capture(() => {
      runJsonQuery({ file: f, path: 'id', json: true })
    })
    expect(stdout).toContain(BIG)
    expect(stdout).not.toContain('12345678901234567000')
  })

  it('prints the element a filter selects on a large number, with the number as written', () => {
    const f = path.join(tempDir, 'big.json')
    fs.writeFileSync(f, `{"items": [{"id": 1, "n": "a"}, {"id": ${BIG}, "n": "b"}]}`)
    const { stdout } = capture(() => {
      runJsonQuery({ file: f, path: 'items[?(@.id > 5)]' })
    })
    expect(stdout).toContain(`"id":${BIG}`)
    expect(stdout).toContain('"n":"b"')
  })

  it('leaves a string that spells the same digits quoted and unchanged', () => {
    const f = path.join(tempDir, 'big.json')
    fs.writeFileSync(f, `{"s": "${BIG}"}`)
    const { stdout } = capture(() => {
      runJsonQuery({ file: f, path: 's' })
    })
    expect(stdout.trim()).toBe(`"${BIG}"`)
  })

  it('prints a float and an exponent exactly as before', () => {
    const f = path.join(tempDir, 'nums.json')
    fs.writeFileSync(f, '{"f": 1.5, "e": 1e3}')
    const { stdout } = capture(() => {
      runJsonQuery({ file: f, path: '$' })
    })
    expect(stdout).toContain('"f": 1.5')
    expect(stdout).toContain('"e": 1000')
  })
})

describe('yaml-query prints a large whole number as the file wrote it', () => {
  let tempDir: string
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bigint-yaml-'))
  })
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('prints an unsafe integer leaf unchanged', () => {
    const f = path.join(tempDir, 'big.yaml')
    fs.writeFileSync(f, `id: ${BIG}\nname: x\n`)
    const { stdout } = capture(() => {
      runYamlQuery({ file: f, path: 'id' })
    })
    expect(stdout.trim()).toBe(BIG)
  })
})

// HAND-DERIVED: the digits are typed here and each expected row is worked out by hand: a double rounds 12345678901234567891 and 12345678901234567892 to one value, so only the digits tell them apart.
describe('filters compare a large whole number by its digits', () => {
  const doc = parseJsonKeepingLargeIntegers('{"rows": [{"id": 12345678901234567891, "n": "a"}, {"id": 12345678901234567000, "n": "b"}, {"id": 12345678901234567892, "n": "c"}]}')
  const names = (filter: string): unknown[] => queryJson(doc, `rows${filter}.n`).items

  it.each([
    ['[id=12345678901234567891]', ['a']],
    ['[id!=12345678901234567891]', ['b', 'c']],
    ['[id<12345678901234567891]', ['b']],
    ['[id<=12345678901234567891]', ['a', 'b']],
    ['[id>12345678901234567891]', ['c']],
    ['[id>=12345678901234567891]', ['a', 'c']],
    ['[id*="67891"]', ['a']],
    ['[id^="1234567890123456"]', ['a', 'b', 'c']],
    ['[id$="7000"]', ['b']],
  ])('matches the digits of %s', (filter, expected) => {
    expect(names(filter)).toEqual(expected)
  })

  it('orders a negative large whole number by its digits', () => {
    const neg = parseJsonKeepingLargeIntegers('{"rows": [{"id": -12345678901234567891, "n": "neg"}]}')
    expect(queryJson(neg, 'rows[id<-12345678901234567890].n').items).toEqual(['neg'])
    expect(queryJson(neg, 'rows[id>-12345678901234567892].n').items).toEqual(['neg'])
  })

  it('keeps small integer comparisons unchanged', () => {
    const small = parseJsonKeepingLargeIntegers('{"rows": [{"id": 5, "n": "s"}, {"id": 1.5, "n": "f"}]}')
    expect(queryJson(small, 'rows[id<10].n').items).toEqual(['s', 'f'])
    expect(queryJson(small, 'rows[id=1.5].n').items).toEqual(['f'])
  })
})

// HAND-DERIVED: 9007199254740993 is 2^53 + 1, which a double cannot hold, so a decimal or exponent literal must be compared by its exact value.
describe('filters compare a large whole number against a decimal or exponent literal exactly', () => {
  const doc = parseJsonKeepingLargeIntegers('{"rows": [{"id": 9007199254740993, "n": "p"}, {"id": -9007199254740993, "n": "m"}, {"id": 9007199254740992, "n": "e"}]}')
  const names = (filter: string): unknown[] => queryJson(doc, `rows${filter}.n`).items

  it.each([
    ['[id>9007199254740992.5]', ['p']],
    ['[id<9007199254740992.5]', ['m', 'e']],
    ['[id>9007199254740993.00]', []],
    ['[id>=9007199254740993.00]', ['p']],
    ['[id<=9007199254740992.0]', ['m', 'e']],
    ['[id>-9007199254740993.5]', ['p', 'm', 'e']],
    ['[id>9.007199254740992e15]', ['p']],
    ['[id>=9.007199254740993e15]', ['p']],
    ['[id<-9.0071992547409925e15]', ['m']],
  ])('orders the digits exactly for %s', (filter, expected) => {
    expect(names(filter)).toEqual(expected)
  })
})
