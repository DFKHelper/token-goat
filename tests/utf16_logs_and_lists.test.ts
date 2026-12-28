// A log, list or package file saved by Windows PowerShell 5.1 (`> file`, `echo x > file`) is UTF-16 with a mark; the readers named here must read it as text. Provenance: HAND-DERIVED, each fixture is plain text re-encoded as UTF-16LE with the FF FE mark in front, which is how PowerShell 5.1 redirection writes it (no capture taken).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdFailures, readIgnoreFile } from '../src/cli_diagnostics.js'
import { runDepDocs } from '../src/dep_docs.js'
import { cmdIgnores, cmdLockdeps, parseLockFile } from '../src/text_commands.js'
import { buildContextWindow } from '../src/util_context.js'
import { captureStdout } from './helpers/capture-stdout.js'

const SECRET = `ghp_${'q'.repeat(36)}`

function utf16(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
}

let dir: string

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-utf16-')))
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

function put(name: string, data: Buffer | string): string {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
  return file
}

const PYTEST_RUN = ['=================================== FAILURES ===================================', '________ test_login ________', '    assert 1 == 2', 'E   AssertionError', '=========================== short test summary info ============================', 'FAILED tests/test_a.py::test_login - AssertionError', '============================== 1 failed in 0.10s ==============================', ''].join('\n')

describe('failures reads a UTF-16 log', () => {
  it('finds the failure a PowerShell redirect saved', () => {
    const log = put('test.log', utf16(PYTEST_RUN))
    const text = captureStdout(() => cmdFailures(log, { json: true }))
    expect(JSON.parse(text).failures.length).toBe(1)
  })
})

describe('lockdeps reads a UTF-16 file', () => {
  it('lists a pip freeze saved as UTF-16', () => {
    const file = put('requirements.txt', utf16('flask==2.0.1\nrequests==2.31.0\n'))
    const parsed = parseLockFile(file)
    expect(parsed.deps.map((d) => d.name)).toEqual(['flask', 'requests'])
  })

  it('answers --package from a UTF-16 package-lock with its graph', () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { app: '1.0.0' } },
        'node_modules/app': { version: '1.0.0', dependencies: { leaf: '1.0.0' } },
        'node_modules/leaf': { version: '1.0.0' },
      },
    })
    const file = put('package-lock.json', utf16(lock))
    const text = captureStdout(() => cmdLockdeps(file, { package: 'app', json: true }))
    const answer = JSON.parse(text) as { graphAvailable: boolean; dependsOn: string[] }
    expect(answer.graphAvailable).toBe(true)
    expect(answer.dependsOn).toEqual(['leaf'])
  })
})

describe('a UTF-16 .tokengoatignore', () => {
  it('readIgnoreFile returns its patterns', () => {
    put('.tokengoatignore', utf16('secret/\n# note\nbuild/\n'))
    expect(readIgnoreFile(dir)).toEqual(['secret/', 'build/'])
  })

  it('ignores counts its patterns', () => {
    put('.tokengoatignore', utf16('secret/\nbuild/\n'))
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    const text = captureStdout(() => cmdIgnores({ json: true }))
    expect((JSON.parse(text) as { packIgnorePatterns: number }).packIgnorePatterns).toBe(2)
  })
})

describe('a source-context window over a UTF-16 file', () => {
  it('is text with no NUL, and a secret in it is masked', () => {
    const file = put('notes.txt', utf16(`first\ntoken = ${SECRET}\nthird\n`))
    const win = buildContextWindow(file, 2, 1)
    expect(win).not.toBeNull()
    const joined = (win ?? []).map((l) => l.text).join('\n')
    expect(joined).not.toContain('\0')
    expect(joined).toContain('first')
    expect(joined).not.toContain(SECRET)
  })
})

describe('dep-docs reads the @types package.json', () => {
  it('accepts one saved with a UTF-8 mark', () => {
    put('package.json', JSON.stringify({ name: 'proj' }))
    put('node_modules/plain/package.json', JSON.stringify({ name: 'plain', version: '1.0.0' }))
    put('node_modules/@types/plain/package.json', '\uFEFF' + JSON.stringify({ name: '@types/plain', types: 'typings.d.ts' }))
    put('node_modules/@types/plain/typings.d.ts', 'export declare function markedEntry(): void\n')
    const { text } = runDepDocs({ packageName: 'plain', projectRoot: dir })
    expect(text).toContain('typings.d.ts')
  })
})
