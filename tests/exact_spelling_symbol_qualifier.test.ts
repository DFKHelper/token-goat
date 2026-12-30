/** A qualifier that differs from another only in case picks the exact spelling when one exists, so each retry `read` offers for `KeyManager.GetKey` and `keyManager.GetKey` answers, and a qualifier typed in the wrong case still resolves when it is the only match. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runBriefCore } from '../src/read_brief.js'
import { runRead } from '../src/read_commands.js'
import { runRefs } from '../src/read_refs.js'
import { captureStdout } from './helpers/capture-stdout.js'

// Each GetKey body is long enough that the two together pass the 80 lines `read` prints for an ambiguous name, so the ambiguity message is what these rows exercise.
const PADDING = Array.from({ length: 40 }, () => '\t// padding')

// HAND-DERIVED: two Go receiver types whose names differ only in case, each with a `GetKey` method, and one caller of the exported one; line numbers count from the first line of the literal.
const GO_SOURCE = [
  'package km',
  '',
  'type KeyManager struct{}',
  '',
  'type keyManager struct{}',
  '',
  'func (k *KeyManager) GetKey() string {',
  ...PADDING,
  '\treturn "UPPER-KEY"',
  '}',
  '',
  'func (k *keyManager) GetKey() string {',
  ...PADDING,
  '\treturn "lower-key"',
  '}',
  '',
  'func use(k *KeyManager) string { return k.GetKey() }',
  '',
].join('\n')

let root: string
let errText: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-exact-case-')))
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  errText = ''
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    errText += String(chunk)
    return true
  }) as typeof process.stderr.write)
  const file = path.join(root, 'km.go')
  fs.writeFileSync(file, GO_SOURCE)
  indexFileSync(normalizePath(file), globalDbPath())
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

function read(spec: string): { text: string; code: number } {
  return runRead({ spec, projectRoot: root })
}

function refs(spec: string): { text: string; code: number } {
  errText = ''
  let code = -1
  const out = captureStdout(() => {
    code = runRefs({ spec, projectRoot: root })
  })
  return { text: out + errText, code }
}

function brief(spec: string): { text: string; code: number } {
  return runBriefCore({ spec, projectRoot: root })
}

/** The `file::qualifier` specs of the retry commands an ambiguity message offers. */
function offeredSpecs(text: string, command: string): string[] {
  const re = new RegExp(`token-goat ${command} "([^"]+)"`, 'g')
  return [...text.matchAll(re)].map((m) => m[1]!)
}

describe('the retries an ambiguous GetKey offers', () => {
  it('names both spellings, and read answers each one with its own body', () => {
    const first = read('km.go::GetKey')
    expect(first.code).toBe(1)
    const offered = offeredSpecs(first.text, 'read')
    expect(offered).toEqual(expect.arrayContaining(['km.go::KeyManager.GetKey', 'km.go::keyManager.GetKey']))
    const upper = read('km.go::KeyManager.GetKey')
    expect(upper.code, upper.text).toBe(0)
    expect(upper.text).toContain('UPPER-KEY')
    expect(upper.text).not.toContain('lower-key')
    const lower = read('km.go::keyManager.GetKey')
    expect(lower.code, lower.text).toBe(0)
    expect(lower.text).toContain('lower-key')
    expect(lower.text).not.toContain('UPPER-KEY')
    for (const spec of offered) expect(read(spec).code, spec).toBe(0)
  })

  it('are answered by refs', () => {
    for (const spec of ['km.go::KeyManager.GetKey', 'km.go::keyManager.GetKey']) {
      const r = refs(spec)
      expect(r.text, spec).not.toMatch(/Ambiguous/)
      expect(r.code, `${spec}: ${r.text}`).toBe(0)
    }
    expect(refs('km.go::KeyManager.GetKey').text).toContain('km.go:95')
  })

  it('are answered by brief', () => {
    const first = brief('km.go::GetKey')
    const offered = offeredSpecs(first.text, 'brief')
    expect(offered).toEqual(expect.arrayContaining(['km.go::KeyManager.GetKey', 'km.go::keyManager.GetKey']))
    for (const spec of offered) {
      const r = brief(spec)
      expect(r.code, `${spec}: ${r.text}`).toBe(0)
      expect(r.text).not.toMatch(/Ambiguous/)
    }
  })
})

describe('a qualifier typed in the wrong case', () => {
  it('stays ambiguous when no spelling is exact and both types match', () => {
    const r = read('km.go::KEYMANAGER.GetKey')
    expect(r.code, r.text).toBe(1)
    expect(r.text).toMatch(/Ambiguous/)
  })

  it('resolves to the one definition when only one spelling of the type exists', () => {
    const file = path.join(root, 'solo.go')
    fs.writeFileSync(file, 'package km\n\ntype Solo struct{}\n\nfunc (s *Solo) Only() string { return "ONLY-BODY" }\n')
    indexFileSync(normalizePath(file), globalDbPath())
    const r = read('solo.go::solo.Only')
    expect(r.code, r.text).toBe(0)
    expect(r.text).toContain('ONLY-BODY')
  })
})
