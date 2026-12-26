/** config-get on a .json file must read a dotted key the way TOML and YAML do: a key that holds a dot is one part, and an inherited object property (`constructor`) is not a value. Before, the JSON branch split every key on each `.` and read the object with plain property access, so `site.example` and `site.google.com` were reported missing and `constructor` printed a function. Provenance: HAND-DERIVED from the JSON document written in this file; the expected values follow from it directly. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runConfigGet } from '../src/read_inspect.js'

import { captureStdout } from './helpers/capture-stdout.js'

const DOC = JSON.stringify({
  'site.example': 'top-dotted',
  site: { 'google.com': 'nested-dotted', plain: 'plain' },
  items: ['x', 'y'],
})

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfgjson-'))
  fs.writeFileSync(path.join(dir, 'doc.json'), DOC)
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function get(key: string): { code: number; stdout: string } {
  let code = -1
  const stdout = captureStdout(() => {
    code = runConfigGet({ file: path.join(dir, 'doc.json'), key })
  })
  return { code, stdout: stdout.trim() }
}

describe('config-get JSON dotted keys', () => {
  it('reads a top-level key that holds a dot as one key', () => {
    expect(get('site.example')).toEqual({ code: 0, stdout: '"top-dotted"' })
  })

  it('reads a dotted key nested inside a table', () => {
    expect(get('site.google.com')).toEqual({ code: 0, stdout: '"nested-dotted"' })
  })

  it('still reads a plain nested key', () => {
    expect(get('site.plain')).toEqual({ code: 0, stdout: '"plain"' })
  })

  it('still reads an array element by index', () => {
    expect(get('items.1')).toEqual({ code: 0, stdout: '"y"' })
  })
})
