/** `lockdeps --package` shows the edges of the copy it names, and the lock parsers read a package address, a tarball key and a Cargo patch block as their lock format writes them. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdLockdeps, parseLockFile } from '../src/text_commands.js'

import { captureStdout } from './helpers/capture-stdout.js'

// PROVENANCE: FORMAT-DERIVED. npm lock `packages` keys are the relative path of each copy and the root is `""` (npm docs, configuring-npm/package-lock-json, `packages`); the requirements lines are the ones pip's own docs print (topics/vcs-support, reference/requirements-file-format: `git+https://git.example.com/MyProject`, `.../MyProject.git@v1.0`, the wxPython_Phoenix wheel URL); the pnpm key is the dependency ID `<pkg_name>@<pkg_version>` of pnpm's lockfile 9.0 spec with a tarball address as the version; `[[patch.unused]]` is the list of unused patches in cargo's lockfile schema (crates/cargo-util-schemas/src/lockfile.rs, `TomlLockfilePatch`). Package names and hashes are made up.

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-edges-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function put(name: string, text: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, text, 'utf8')
  return file
}

function query(lock: string, pkg: string): { version: string; dependsOn: string[]; dependedOnBy: string[] } {
  const out = captureStdout(() => cmdLockdeps(lock, { json: true, package: pkg }))
  return JSON.parse(out) as { version: string; dependsOn: string[]; dependedOnBy: string[] }
}

// A copy of types-x nested under host comes first in the file and is older; the direct copy is newer and depends on core-x.
function nestedFirstLock(): string {
  return put(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { 'types-x': '^26.0.0', host: '^1.0.0' } },
        'node_modules/host': { version: '1.0.0', dependencies: { 'types-x': '^14.0.0' } },
        'node_modules/host/node_modules/types-x': { version: '14.0.0', dependencies: { 'old-only': '^1.0.0' } },
        'node_modules/types-x': { version: '26.0.0', dependencies: { 'core-x': '^1.0.0' } },
        'node_modules/core-x': { version: '1.0.0' },
        'node_modules/old-only': { version: '1.0.0' },
      },
    }),
  )
}

describe('lockdeps --package on an npm lock that nests an older copy first', () => {
  it('shows the edges of the copy whose version it prints', () => {
    const r = query(nestedFirstLock(), 'types-x')
    expect(r.version).toBe('26.0.0')
    expect(r.dependsOn).toEqual(['core-x'])
  })

  it('finds the direct dependency that needs a package only the displayed copy requires', () => {
    expect(query(nestedFirstLock(), 'core-x').dependedOnBy).toEqual(['host', 'types-x'])
  })

  it('still finds the dependents of a package only a nested copy requires', () => {
    expect(query(nestedFirstLock(), 'old-only').dependedOnBy).toContain('host')
  })
})

describe('lock parsers', () => {
  it('requirements: a git address with no egg fragment and a wheel address are named from the address', () => {
    const lock = put(
      'requirements.txt',
      [
        'git+https://git.example.com/MyProject',
        'git+https://git.example.com/MyProject.git@v1.0',
        'http://wxpython.org/Phoenix/snapshot-builds/wxPython_Phoenix-3.0.3.dev1820+49a8884-cp34-none-win_amd64.whl',
        'git+https://git.example.com/Other.git#egg=other-name',
        'requests==2.31.0',
        '',
      ].join('\n'),
    )
    const deps = parseLockFile(lock).deps
    expect(deps.map((d) => d.name)).toEqual(['MyProject', 'MyProject', 'wxPython_Phoenix', 'other-name', 'requests'])
    expect(deps[2]?.version).toBe('3.0.3.dev1820+49a8884')
    expect(deps[4]?.version).toBe('2.31.0')
  })

  it('pnpm: a key whose version is a tarball address splits at the @ before the address', () => {
    const lock = put(
      'pnpm-lock.yaml',
      [
        "lockfileVersion: '9.0'",
        'packages:',
        "  is-positive@https://codeload.github.com/example/is-positive/tar.gz/97edff6f525f192a3f83cea1944765f769ae2678:",
        '    resolution: {tarball: https://codeload.github.com/example/is-positive/tar.gz/97edff6f525f192a3f83cea1944765f769ae2678}',
        "  '@scope/pkg@https://codeload.github.com/example/pkg/tar.gz/abc123':",
        '    resolution: {tarball: https://codeload.github.com/example/pkg/tar.gz/abc123}',
        '  lodash@4.17.21:',
        '    resolution: {integrity: sha512-abc}',
        '',
      ].join('\n'),
    )
    const deps = parseLockFile(lock).deps
    expect(deps.map((d) => d.name)).toEqual(['is-positive', '@scope/pkg', 'lodash'])
    expect(deps[0]?.version).toBe('https://codeload.github.com/example/is-positive/tar.gz/97edff6f525f192a3f83cea1944765f769ae2678')
    expect(deps[2]?.version).toBe('4.17.21')
  })

  it('cargo: a [[patch.unused]] block after the last package does not replace that package', () => {
    const lock = put(
      'Cargo.lock',
      [
        'version = 3',
        '',
        '[[package]]',
        'name = "a"',
        'version = "1.0.0"',
        '',
        '[[package]]',
        'name = "b"',
        'version = "2.0.0"',
        '',
        '[[patch.unused]]',
        'name = "zzz"',
        'version = "9.9.9"',
        '',
      ].join('\n'),
    )
    expect(parseLockFile(lock).deps.map((d) => `${d.name}@${d.version}`)).toEqual(['a@1.0.0', 'b@2.0.0'])
  })
})
