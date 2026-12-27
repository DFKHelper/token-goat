/** A json-query or yaml-query note, multi-key projection or renamed projection prints no value its source field's name marks as secret, text and --json alike, and a field that is not secret prints exactly as before. Fixture provenance: HAND-DERIVED, made-up users with a `password` field, the keyed-secret shape tests/read_structured_inspect_redacts_secrets.test.ts pins for json-query. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runJsonQuery, runXmlQuery, runYamlQuery } from '../src/read_structured_data.js'

import { captureStdout } from './helpers/capture-stdout.js'

const SECRET = 'hunter2secret'
const NUMERIC_SECRET = '48151623'
const USERS = [
  { name: 'ann', password: SECRET, pin: 48151623, creds: { password: SECRET }, city: 'oslo' },
  { name: 'bob', password: SECRET, pin: 48151623, creds: { password: SECRET }, city: 'rome' },
]

let dir: string

/** Everything the command wrote to stdout and stderr. */
function printed(fn: () => number): { code: number; all: string; out: string; err: string } {
  let code = -1
  let err = ''
  const origErr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stderr.write
  let out: string
  try {
    out = captureStdout(() => {
      code = fn()
    })
  } finally {
    process.stderr.write = origErr
  }
  return { code, all: out + err, out, err }
}

function write(name: string, text: string): string {
  const file = path.join(dir, name)
  writeFileSync(file, text, 'utf-8')
  return file
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-query-notes-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const yamlText = USERS.map((u) => `- name: ${u.name}\n  password: ${u.password}\n  pin: ${u.pin}\n  creds:\n    password: ${u.password}\n  city: ${u.city}`).join('\n')

describe.each([
  ['json', (p: string, json: boolean) => runJsonQuery({ file: write('u.json', JSON.stringify({ users: USERS })), path: p, ...(json ? { json: true } : {}) })],
  ['yaml', (p: string, json: boolean) => runYamlQuery({ file: write('u.yaml', `users:\n${yamlText.split('\n').map((l) => `  ${l}`).join('\n')}\n`), path: p, ...(json ? { json: true } : {}) })],
] as const)('%s query notes and projections', (_label, run) => {
  const secretPaths = [
    'users[password=x]',
    'users[password=x && name=ann]',
    'users[creds.password=x]',
    'users[*][name,password]',
    'users[*][name,creds.password]',
    'users[*].{user: name, value: password}',
    'users[*].{user: name, value: creds.password}',
    'users[*].{user: name, value: creds}',
  ]
  it.each(secretPaths)('prints no secret for %s, text and --json', (p) => {
    for (const json of [false, true]) {
      const r = printed(() => run(p, json))
      expect(r.all, `${p} json=${json}`).not.toContain(SECRET)
      expect(r.all, `${p} json=${json}`).not.toContain(NUMERIC_SECRET)
    }
  })

  it('a filter note on a field that is not secret still names its values', () => {
    const r = printed(() => run('users[city=paris]', false))
    expect(r.code).toBe(1)
    expect(r.err).toContain('city')
    expect(r.err).toContain('"city" holds "oslo" (1), "rome" (1)')
  })

  it('a projection of fields that are not secret prints them as before', () => {
    const a = printed(() => run('users[*][name,city]', true))
    expect(JSON.parse(a.out)).toEqual({ items: [['ann', 'oslo'], ['bob', 'rome']], truncated: false, totalCount: 2 })
    const b = printed(() => run('users[*].{who: name, town: city}', true))
    expect(JSON.parse(b.out)).toEqual({ items: [{ who: 'ann', town: 'oslo' }, { who: 'bob', town: 'rome' }], truncated: false, totalCount: 2 })
  })
})

describe('a number under a secret key', () => {
  it('is not shown in a filter note', () => {
    const file = write('n.json', JSON.stringify({ users: [{ password: 48151623 }, { password: 48151624 }] }))
    const r = printed(() => runJsonQuery({ file, path: 'users[password=1]' }))
    expect(r.all).not.toContain(NUMERIC_SECRET)
    expect(r.all).not.toContain('48151624')
  })
})

describe('xml query', () => {
  it('prints no secret for a password element, a filter miss or a renamed read', () => {
    const file = write('u.xml', `<users><user><name>ann</name><password>${SECRET}</password></user></users>`)
    for (const p of ['users.user.password', 'users.user[password=x]', '//user/password']) {
      const r = printed(() => runXmlQuery({ file, path: p }))
      expect(r.all, p).not.toContain(SECRET)
    }
  })
})
