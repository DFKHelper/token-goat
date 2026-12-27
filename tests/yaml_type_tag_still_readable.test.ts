// A YAML type tag (`!!int "8080"`) must not make the rest of a valid file unreadable; broken YAML still fails. Provenance: HAND-DERIVED; the tag is a core-schema tag from the YAML 1.2 spec section 10.2.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let dir: string
let out: string[]
let err: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-yaml-tag-'))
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

function yamlFile(body: string): string {
  const file = path.join(dir, 'a.yaml')
  fs.writeFileSync(file, body)
  return file
}

describe('a YAML file with a type tag', () => {
  it('yaml-query reads another key', async () => {
    const rc = await runCli(['yaml-query', yamlFile('port: !!int "8080"\nname: alpha-marker\n'), 'name'])
    expect(err.join('')).not.toContain('Failed to parse YAML')
    expect(rc).toBe(0)
    expect(out.join('')).toContain('alpha-marker')
  })

  it('config-get reads another key', async () => {
    const rc = await runCli(['config-get', yamlFile('port: !!int "8080"\nname: alpha-marker\n'), 'name'])
    expect(rc).toBe(0)
    expect(out.join('')).toContain('alpha-marker')
  })

  it('a file that is broken YAML still fails', async () => {
    const rc = await runCli(['yaml-query', yamlFile('a: [1, 2\nb: : :\n'), 'a'])
    expect(rc).toBe(1)
  })
})
