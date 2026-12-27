// openapi-op and openapi-outline --json hide secrets the way json-query does. Provenance: HAND-DERIVED; AKIA plus sixteen capitals is the AWS key shape secret_redact.ts matches.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runOpenApiOp, runOpenApiOutline } from '../src/read_structured_data.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const KEY = 'AKIAABCDEFGHIJKLMNOP'
let dir: string
let file: string
let out: string[]
let spy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-openapi-redact-'))
  file = path.join(dir, 'spec.json')
  const spec = {
    openapi: '3.0.0',
    paths: { '/pets': { get: { operationId: 'listPets', summary: `lists pets, key ${KEY}`, description: `use ${KEY} to call it`, responses: { '200': { description: 'ok' } } } } },
  }
  fs.writeFileSync(file, JSON.stringify(spec))
  out = []
  spy = spyOnWrite(process.stdout, out)
})

afterEach(() => {
  spy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('openapi --json hides secrets', () => {
  it('openapi-op --json does not print the key', () => {
    expect(runOpenApiOp({ file, operation: 'listPets', json: true })).toBe(0)
    expect(out.join('')).toContain('listPets')
    expect(out.join('')).not.toContain(KEY)
  })

  it('openapi-outline --json does not print the key', () => {
    expect(runOpenApiOutline({ file, json: true })).toBe(0)
    expect(out.join('')).toContain('listPets')
    expect(out.join('')).not.toContain(KEY)
  })
})
