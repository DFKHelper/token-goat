/** A json-query, yaml-query or xml-query value that is a list or object under a secret key is hidden leaf by leaf, whether it is read directly or through a projection that renames the key, text and --json alike; the same shapes under a plain key print unchanged. Fixture provenance: HAND-DERIVED, made-up users with a `password` list and object, the keyed-secret shape tests/json_query_notes_hide_secrets.test.ts pins. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runJsonQuery, runXmlQuery, runYamlQuery } from '../src/read_structured_data.js'

import { captureStdout } from './helpers/capture-stdout.js'

const S1 = 'hunter2secret'
const S2 = 'swordfish9nine'
const PLAIN1 = 'oslo-plain-one'
const PLAIN2 = 'rome-plain-two'

let dir: string

function printed(fn: () => number): string {
  let out = ''
  const origErr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stderr.write
  try {
    out += captureStdout(() => {
      fn()
    })
  } finally {
    process.stderr.write = origErr
  }
  return out
}

function write(name: string, text: string): string {
  const file = path.join(dir, name)
  writeFileSync(file, text, 'utf-8')
  return file
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-query-container-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const doc = { users: [{ name: 'ann', password: [S1, S2], note: [PLAIN1, PLAIN2] }, { name: 'bob', password: { child: S2 }, note: { child: PLAIN2 } }] }
const yamlDoc = 'users:\n  - name: ann\n    password:\n      - ' + S1 + '\n      - ' + S2 + '\n    note:\n      - ' + PLAIN1 + '\n      - ' + PLAIN2 + '\n  - name: bob\n    password:\n      child: ' + S2 + '\n    note:\n      child: ' + PLAIN2 + '\n'

describe.each([
  ['json', (p: string, json: boolean) => runJsonQuery({ file: write('c.json', JSON.stringify(doc)), path: p, ...(json ? { json: true } : {}) })],
  ['yaml', (p: string, json: boolean) => runYamlQuery({ file: write('c.yaml', yamlDoc), path: p, ...(json ? { json: true } : {}) })],
] as const)('%s query of a container under a secret key', (_label, run) => {
  const hidden = [
    'users[*].{v: password}',
    'users[*].{v: password, n: name}',
    'users[*][name,password]',
    'users[0].password',
    'users[1].password',
    'users[*].password',
    'users[1].password.child',
    'users[*].password.child',
    'users[1].{v: password.child}',
  ]
  it.each(hidden)('prints no secret for %s, text and --json', (p) => {
    for (const json of [false, true]) {
      const out = printed(() => run(p, json))
      expect(out, `${p} json=${json}`).not.toContain(S1)
      expect(out, `${p} json=${json}`).not.toContain(S2)
    }
  })

  it('the same shapes under a key that is not secret print unchanged', () => {
    const a = printed(() => run('users[*].{v: note}', true))
    expect(a).toContain(PLAIN1)
    expect(a).toContain(PLAIN2)
    const b = printed(() => run('users[1].note', true))
    expect(b).toContain(PLAIN2)
  })

  it('a value reached through a plain name below a plain name prints, and one reached through a secret name is hidden', () => {
    for (const json of [false, true]) {
      expect(printed(() => run('users[1].note.child', json)), `note.child json=${json}`).toContain(PLAIN2)
      expect(printed(() => run('users[1].password.child', json)), `password.child json=${json}`).not.toContain(S2)
    }
  })

  it('a renamed list keeps its shape with each leaf hidden', () => {
    const out = printed(() => run('users[0].{v: password}', true))
    const parsed = JSON.parse(out) as { v?: unknown; items?: Array<{ v: unknown }> }
    const v = parsed.v ?? (parsed.items ?? [])[0]?.v
    expect(Array.isArray(v)).toBe(true)
    expect((v as unknown[]).length).toBe(2)
  })
})

describe('a number or boolean under a secret key', () => {
  it('keeps the scalar treatment', () => {
    const file = write('n.json', JSON.stringify({ users: [{ password: 48151623, ok: true }] }))
    const out = printed(() => runJsonQuery({ file, path: 'users[*].{v: password, o: ok}', json: true }))
    expect(out).toMatch(/"o": ?true/)
  })
})

describe('xml query of an element tree under a secret element', () => {
  it('prints no secret for a nested password element', () => {
    const file = write('c.xml', `<users><user><name>ann</name><password><a>${S1}</a><b>${S2}</b></password></user><user><password><a>${S1}</a></password></user></users>`)
    for (const p of ['users.user.password']) {
      for (const json of [false, true]) {
        const out = printed(() => runXmlQuery({ file, path: p, ...(json ? { json: true } : {}) }))
        expect(out, `${p} json=${json}`).not.toContain(S1)
        expect(out, `${p} json=${json}`).not.toContain(S2)
      }
    }
  })

  it('hides an element reached through a secret element name and prints one reached through a plain name', () => {
    const file = write('d.xml', `<users><user><password><a>${S1}</a></password><note><a>${PLAIN1}</a></note></user></users>`)
    for (const json of [false, true]) {
      const hiddenOut = printed(() => runXmlQuery({ file, path: 'users.user.password.a', ...(json ? { json: true } : {}) }))
      expect(hiddenOut, `password.a json=${json}`).not.toContain(S1)
      const plainOut = printed(() => runXmlQuery({ file, path: 'users.user.note.a', ...(json ? { json: true } : {}) }))
      expect(plainOut, `note.a json=${json}`).toContain(PLAIN1)
    }
  })
})
