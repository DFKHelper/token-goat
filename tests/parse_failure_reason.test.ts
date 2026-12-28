// A JSON or YAML file that cannot be parsed is refused with the reason and the line:column, and never with the source line the parser's own message quotes, which can hold a secret. Provenance: CAPTURE; the YAML reason/mark fields and the JSON.parse message forms were printed from js-yaml 5.5.0 and Node 26.13.1 on 2026-12-28 for these inputs; the passwords are values written here.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const SECRET = 'hunter2-marker-password'

let dir: string
let out: string[]
let err: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-parse-reason-'))
  out = []
  err = []
  outSpy = spyOnWrite(process.stdout, out)
  errSpy = spyOnWrite(process.stderr, err)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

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

function write(name: string, body: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, body)
  return file
}

const BAD_YAML = `a: 1\npassword: [${SECRET}\nb: : :\n`
const BAD_JSON_TOKEN = `{"a": 1,\n "password": ${SECRET}}`
const BAD_JSON_POSITION = `{"a": 1,\n "password": "${SECRET}" "b": 2}`
const BAD_JSON_END = `{"a": 1,\n "password": "${SECRET}"`

describe('a YAML file that cannot be parsed', () => {
  it.each([
    ['yaml-query', (f: string) => ['yaml-query', f, 'a']],
    ['yaml-outline', (f: string) => ['yaml-outline', f]],
    ['openapi-outline', (f: string) => ['openapi-outline', f]],
  ])('%s names the reason and the line and column, and not the password', async (_name, args) => {
    const rc = await runCli(args(write('bad.yaml', BAD_YAML)))
    const text = err.join('')
    expect(rc).toBe(1)
    expect(text).toContain('Failed to parse')
    expect(text).toMatch(/line 3, column \d+/)
    expect(text).toMatch(/indentation|flow|mapping/i)
    expect(text).not.toContain(SECRET)
  })
})

describe('a JSON file that cannot be parsed', () => {
  it.each([
    ['an unexpected token', BAD_JSON_TOKEN, /line 2, column 14\)/],
    ['a missing comma', BAD_JSON_POSITION, /line 2, column \d+\)/],
    ['an unterminated object', BAD_JSON_END, /line \d+, column \d+\)/],
  ])('json-query and json-outline name the reason and place for %s, and not the password', async (_name, body, place) => {
    for (const args of [['json-query', write('bad.json', body), 'a'], ['json-outline', write('bad2.json', body)], ['openapi-outline', write('bad3.json', body)]]) {
      err.length = 0
      const rc = await runCli(args)
      const text = err.join('')
      expect(rc).toBe(1)
      expect(text).toContain('Failed to parse')
      expect(text).toMatch(place)
      expect(text).not.toContain(SECRET)
    }
  })

  it('an empty file still says so without a place', async () => {
    const rc = await runCli(['json-query', write('empty.json', ''), 'a'])
    expect(rc).toBe(1)
    expect(err.join('')).toContain('Failed to parse JSON')
  })
})
