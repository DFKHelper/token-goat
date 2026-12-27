// Every --json branch of the structured-data commands that prints file text hides a secret in it. Provenance: HAND-DERIVED; AKIA plus sixteen capitals is the AWS key shape secret_redact.ts matches.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const KEY = 'AKIAABCDEFGHIJKLMNOP'
let dir: string
let out: string[]
let spy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-json-branches-'))
  out = []
  spy = spyOnWrite(process.stdout, out)
})

afterEach(() => {
  spy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function runCli(args: string[]): Promise<void> {
  const prev = process.exitCode
  process.exitCode = 0
  try {
    await run(['node', 'token-goat', ...args])
  } finally {
    process.exitCode = prev
  }
}

const ROWS: Array<{ name: string; file: string; body: string; args: string[] }> = [
  { name: 'csv-query', file: 'a.csv', body: `name,note\nx,${KEY}\n`, args: ['csv-query'] },
  { name: 'json-outline', file: 'a.json', body: JSON.stringify({ note: KEY, [KEY]: 1 }), args: ['json-outline'] },
  { name: 'yaml-outline', file: 'a.yaml', body: `note: ${KEY}\n${KEY}: 1\n`, args: ['yaml-outline'] },
  { name: 'yaml-query', file: 'a.yaml', body: `note: ${KEY}\n`, args: ['yaml-query'] },
  { name: 'xml-outline', file: 'a.xml', body: `<a note="${KEY}"><b>${KEY}</b></a>`, args: ['xml-outline'] },
  { name: 'xml-query', file: 'a.xml', body: `<a note="${KEY}"><b>${KEY}</b></a>`, args: ['xml-query'] },
  { name: 'html-outline', file: 'a.html', body: `<html><body><p title="${KEY}">${KEY}</p></body></html>`, args: ['html-outline'] },
  { name: 'html-query', file: 'a.html', body: `<html><body><p title="${KEY}">${KEY}</p></body></html>`, args: ['html-query'] },
  { name: 'html-lint', file: 'a.html', body: `<html><body><img src="${KEY}.png"><p title="${KEY}">${KEY}</body></html>`, args: ['html-lint'] },
]

describe('--json branches hide a secret in the file text', () => {
  for (const row of ROWS) {
    it(`${row.name} --json does not print the key`, async () => {
      const file = path.join(dir, row.file)
      fs.writeFileSync(file, row.body)
      const extra = row.name === 'html-query' ? ['p'] : row.name === 'yaml-query' ? ['note'] : row.name === 'xml-query' ? ['b'] : []
      await runCli([...row.args, file, ...extra, '--json'])
      expect(out.join('').length).toBeGreaterThan(10)
      expect(out.join('')).not.toContain(KEY)
    })
  }
})
