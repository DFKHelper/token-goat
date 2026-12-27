/** `lockdeps` refuses a file name it does not know, reads a pip file under a .txt name, and hides credentials inside package addresses. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdLockdeps, parseLockFile } from '../src/text_commands.js'

import { captureStdout } from './helpers/capture-stdout.js'

// PROVENANCE: FORMAT-DERIVED. The npm v1 lock shape (a `dependencies` tree whose `version` may be a git address) is read off V1PackageLockDependency in src/text_commands.ts; the address and token are made up here.
const CREDENTIAL = 'ghs_s3cr3tT0kenValue99'

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-names-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function put(name: string, text: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, text, 'utf8')
  return file
}

function gitLock(): string {
  return put(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 1,
      dependencies: { 'private-lib': { version: `git+https://deploy:${CREDENTIAL}@github.com/acme/private-lib.git#abc123` } },
    }),
  )
}

describe('parseLockFile on a name it does not know', () => {
  it('refuses package.json and go.sum, naming the supported files', () => {
    for (const name of ['package.json', 'go.sum']) {
      const file = put(name, '{}\n')
      expect(() => parseLockFile(file)).toThrow(/package-lock\.json.*yarn\.lock.*pnpm-lock\.yaml.*\.txt/s)
    }
  })

  it('still reads a pip file under another name that ends in .txt', () => {
    const file = put('deps-prod.txt', 'flask==2.0.1\n')
    expect(parseLockFile(file)).toMatchObject({ format: 'requirements', deps: [{ name: 'flask' }] })
  })
})

describe('lockdeps hides credentials inside package addresses', () => {
  it('the text listing', () => {
    const out = captureStdout(() => cmdLockdeps(gitLock(), {}))
    expect(out).toContain('private-lib')
    expect(out).toContain('github.com/acme/private-lib')
    expect(out).not.toContain(CREDENTIAL)
  })

  it('the JSON listing', () => {
    const out = captureStdout(() => cmdLockdeps(gitLock(), { json: true }))
    expect(out).toContain('github.com/acme/private-lib')
    expect(out).not.toContain(CREDENTIAL)
  })

  it('the --package answer, text and JSON', () => {
    const lock = gitLock()
    for (const json of [false, true]) {
      const out = captureStdout(() => cmdLockdeps(lock, { package: 'private-lib', json }))
      expect(out).toContain('github.com/acme/private-lib')
      expect(out).not.toContain(CREDENTIAL)
    }
  })

  it('the dependency names listed under --package, text and JSON', () => {
    const lock = put(
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 1,
        dependencies: {
          app: { version: '1.0.0', requires: { [`https://deploy:${CREDENTIAL}@github.com/acme/dep.git`]: '1.0.0' } },
        },
      }),
    )
    for (const json of [false, true]) {
      const out = captureStdout(() => cmdLockdeps(lock, { package: 'app', json }))
      expect(out).toContain('github.com/acme/dep.git')
      expect(out).not.toContain(CREDENTIAL)
    }
  })

  it('an address with no credentials, and a plain git@ ssh address, print unchanged', () => {
    const lock = put(
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 1,
        dependencies: {
          a: { version: 'git+https://github.com/acme/a.git#abc' },
          b: { version: 'git+ssh://git@github.com/acme/b.git#def' },
        },
      }),
    )
    const out = captureStdout(() => cmdLockdeps(lock, {}))
    expect(out).toContain('git+https://github.com/acme/a.git#abc')
    expect(out).toContain('git+ssh://git@github.com/acme/b.git#def')
  })
})
