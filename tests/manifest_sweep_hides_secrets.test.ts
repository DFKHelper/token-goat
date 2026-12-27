/** manifest-sweep prints no credential held in a declared range or a locked address, text and --json alike, and leaves an address with no credential as written. Fixture provenance: HAND-DERIVED. The npm v1 lock shape is read off V1PackageLockDependency in src/text_commands.ts and a package.json dependency range may be a git address (https://docs.npmjs.com/cli/v10/configuring-npm/package-json#git-urls-as-dependencies); the address and token are made up here. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdManifestSweep } from '../src/manifest_sweep.js'

import { captureStdout } from './helpers/capture-stdout.js'

const TOKEN = 'ghs_s3cr3tT0kenValue99'
const LOGIN = 'deploy:hunter2login'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sweep-secrets-'))
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'app',
      version: '1.0.0',
      dependencies: {
        mylib: `git+https://user:${TOKEN}@github.com/org/repo.git`,
        other: `git+https://${LOGIN}@github.com/org/other.git#abc`,
        plain: 'git+https://github.com/org/plain.git#def',
        'ssh-lib': 'git+ssh://git@github.com/org/ssh.git#123',
      },
    }),
  )
  fs.writeFileSync(
    path.join(root, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 1,
      dependencies: {
        mylib: { version: `git+https://user:${TOKEN}@github.com/org/repo.git#aaa` },
        other: { version: `git+https://${LOGIN}@github.com/org/other.git#abc` },
        plain: { version: 'git+https://github.com/org/plain.git#def' },
        'ssh-lib': { version: 'git+ssh://git@github.com/org/ssh.git#123' },
      },
    }),
  )
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('manifest-sweep output', () => {
  it.each([['text', undefined], ['json', 'json' as const]])('hides the credentials in %s output and keeps the plain addresses', (_label, output) => {
    const out = captureStdout(() => cmdManifestSweep({ root, ...(output === undefined ? {} : { output }) }))
    expect(out).not.toContain(TOKEN)
    expect(out).not.toContain('hunter2login')
    expect(out).toContain('github.com/org/repo.git')
    expect(out).toContain('git+https://github.com/org/plain.git#def')
    expect(out).toContain('git+ssh://git@github.com/org/ssh.git#123')
  })

  it('a name filter output hides them too', () => {
    const out = captureStdout(() => cmdManifestSweep({ root, packageName: 'mylib', output: 'json' }))
    expect(out).toContain('mylib')
    expect(out).not.toContain(TOKEN)
  })
})
