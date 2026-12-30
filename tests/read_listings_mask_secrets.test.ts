/** Key names, symbol names and note keys are file text, so a listing that prints one masks it the way the values beside it are masked. Fixture provenance: HAND-DERIVED. The GitHub token is made at run time in the shape of a classic personal access token (ghp_ plus 36 letters and digits), so no real credential is in the tree. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { renderPayloads, type PayloadReport } from '../src/cli_payloads.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { formatCrossFileLead } from '../src/read_suggest.js'
import { runJsonOutline, runXmlOutline, runYamlOutline } from '../src/read_structured_data.js'

import { captureStdout } from './helpers/capture-stdout.js'

const TOKEN = 'ghp_' + 'a1B2'.repeat(9)
// One character off the stored name, so the exact lookup misses and the near-name path answers.
const NEAR_TOKEN = 'ghp_' + 'a1B2'.repeat(8) + 'a1B3'

let base: string

function put(rel: string, body: string): string {
  const file = join(base, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body, 'utf8')
  return file
}

function printed(fn: () => number): string {
  let code = -1
  const out = captureStdout(() => {
    code = fn()
  })
  expect(code).toBe(0)
  return out
}

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-mask-listings-')))
  put('package.json', '{"name":"masklistings"}\n')
  indexFileSync(normalizePath(put('src/held.ts', `export function ${TOKEN}(): number {\n  return 1\n}\n`)))
  indexFileSync(normalizePath(put('src/plain.ts', 'export function plainHelperName(): number {\n  return 2\n}\n')))
})

afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }))

describe('near-name suggestions', () => {
  it('mask a stored symbol name that is a credential', () => {
    const lead = formatCrossFileLead('read', NEAR_TOKEN, 'src/gone.ts', base)
    expect(lead[0]).toBe('Did you mean:')
    expect(lead.join('\n')).not.toContain(TOKEN)
  })

  it('mask the name when it is the exact match, and print a normal name as before', () => {
    expect(formatCrossFileLead('read', TOKEN, 'src/gone.ts', base).join('\n')).not.toContain(TOKEN)
    expect(formatCrossFileLead('read', 'plainHelperName', 'src/gone.ts', base)).toEqual([
      '"plainHelperName" is defined in src/plain.ts',
      '  - token-goat read "src/plain.ts::plainHelperName"',
    ])
  })
})

describe('context payloads', () => {
  const block = { name: 'reminder', chars: 10, tokens: 3, note: '' }
  const report = (projectRoot: string, key: string): PayloadReport => ({
    projectRoot,
    sessionStart: [block],
    sessionStartTotal: { chars: 10, tokens: 3 },
    installed: [],
    afterCompaction: [],
    notes: [{ key, setAt: null, named: ['a.ts'], readAfter: [] }],
  })

  it('mask a project path and a note key that hold a credential', () => {
    const out = renderPayloads(report(`/work/${TOKEN}`, `note-${TOKEN}`))
    expect(out).not.toContain(TOKEN)
  })

  it('print a normal path and key as before', () => {
    const out = renderPayloads(report('/work/proj', 'plan-notes'))
    expect(out).toContain('project: /work/proj')
    expect(out).toContain('  plan-notes: 0 of 1 named file read since (undated)')
  })
})

describe('structured outlines', () => {
  const cases: Array<[string, string, (o: { file: string; json?: boolean }) => number]> = [
    ['json', `{\n  "${TOKEN}": 1,\n  "plain_key": 2\n}\n`, runJsonOutline],
    ['yaml', `${TOKEN}: 1\nplain_key: 2\n`, runYamlOutline],
    ['xml', `<root>\r\n  <${TOKEN}>1</${TOKEN}>\r\n  <plain_key>2</plain_key>\r\n</root>\r\n`, runXmlOutline],
  ]
  for (const [kind, text, run] of cases) {
    for (const json of [false, true]) {
      it(`${kind} outline ${json ? '--json ' : ''}masks a key name that is a credential and keeps a normal key`, () => {
        const file = put(`data/${kind}${json ? '_json' : ''}.${kind}`, text)
        const out = printed(() => run(json ? { file, json: true } : { file }))
        expect(out).not.toContain(TOKEN)
        expect(out).toContain('plain_key')
      })
    }
  }
})
