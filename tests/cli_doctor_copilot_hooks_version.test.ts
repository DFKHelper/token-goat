import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkCopilotHooksDirVersion } from '../src/cli_doctor.js'

// Host Read-deny is off here: this file tests the version rule; read_checked.test.ts tests the deny.
const NO_HOST_DENY = { enabled: false }

/** Doctor fails a hooks-dir json whose `version` is not 1, and warns on a missing or null one when the file has a hooks key. */
describe('doctor fails a Copilot hooks dir the host rejects', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-hooks-version-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('matches the host error line the fail rule reproduces (CAPTURE fixture)', () => {
    const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'copilot_hook_config_version.txt')
    expect(fs.readFileSync(fixture, 'utf8')).toMatch(/Invalid hook configuration in .*hook-entry\.json: version:/)
  })

  it('fails a hooks-dir file whose version is not 1', () => {
    fs.writeFileSync(path.join(dir, 'hook-entry.json'), JSON.stringify({ version: 2, hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)

    expect(result?.status).toBe('fail')
    expect(result?.message).toContain('hook-entry.json')
    expect(result?.message).toContain('version 2')
  })

  it('passes a hooks-dir file that declares schema one', () => {
    fs.writeFileSync(path.join(dir, 'token-goat.json'), JSON.stringify({ version: 1, hooks: {} }))
    expect(checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)).toBeNull()
  })

  it('warns that a file declaring no version is unverified, naming it', () => {
    fs.writeFileSync(path.join(dir, 'token-goat.json'), JSON.stringify({ hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('token-goat.json')
    expect(result?.message).toContain('version unverified')
  })

  it('ignores a json file in a subdirectory', () => {
    fs.mkdirSync(path.join(dir, 'nested'))
    fs.writeFileSync(path.join(dir, 'nested', 'hook-entry.json'), JSON.stringify({ version: 2, hooks: {} }))
    expect(checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)).toBeNull()
  })

  it('warns on a hooks-dir json that does not parse, naming the file', () => {
    fs.writeFileSync(path.join(dir, 'token-goat.json'), '{ not json')
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('token-goat.json')
  })

  it('accepts a BOM-prefixed hooks-dir json that declares schema one', () => {
    fs.writeFileSync(path.join(dir, 'token-goat.json'), '\uFEFF' + JSON.stringify({ version: 1, hooks: {} }))
    expect(checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)).toBeNull()
  })

  it('warns that a null version is unverified rather than failing it', () => {
    fs.writeFileSync(path.join(dir, 'hook-entry.json'), JSON.stringify({ version: null, hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('hook-entry.json')
    expect(result?.message).toContain('version unverified')
  })

  it('returns null when the hooks dir does not exist', () => {
    expect(checkCopilotHooksDirVersion(path.join(dir, 'missing'), 'user', NO_HOST_DENY)).toBeNull()
  })

  it('names the project scope in the row', () => {
    fs.writeFileSync(path.join(dir, 'hook-entry.json'), JSON.stringify({ version: 2, hooks: {} }))
    expect(checkCopilotHooksDirVersion(dir, 'project', NO_HOST_DENY)?.name).toContain('project')
    expect(checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)?.name).not.toContain('project')
  })

  it('fails a hook config whose hooks object is empty when its version is not 1', () => {
    fs.writeFileSync(path.join(dir, 'third-party.json'), JSON.stringify({ version: 2, hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.status).toBe('fail')
    expect(result?.message).toContain('third-party.json')
  })

  // PROVENANCE: HAND-DERIVED. The files are made up; the owner's ruling is that a version other than 1 fails with or without a hooks key, because Copilot rejects the file either way and missing dead wiring is the costly error.
  it('fails a json file whose version is not 1 even with no hooks key', () => {
    fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify({ version: 2 }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.status).toBe('fail')
    expect(result?.message).toContain('other.json')
    expect(result?.message).toContain('version 2')
  })

  // PROVENANCE: HAND-DERIVED. The files are made up to carry neither a version nor a top-level hooks key, or to be an array.
  it('gives no row for json with no hooks key and no version, nor for array json', () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ theme: 'dark' }))
    fs.writeFileSync(path.join(dir, 'list.json'), JSON.stringify([1, 2]))
    expect(checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)).toBeNull()
  })

  // PROVENANCE: HAND-DERIVED. The file is made up: a null version with no hooks key, which the version rule has nothing to check.
  it('gives no row for json whose version is null and that has no hooks key', () => {
    fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify({ version: null }))
    expect(checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)).toBeNull()
  })

  it('fails a string version other than 1', () => {
    fs.writeFileSync(path.join(dir, 'hook-entry.json'), JSON.stringify({ version: '2', hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.status).toBe('fail')
    expect(result?.message).toContain('declares version "2"')
  })

  it('escapes a line separator in a file name before printing it', () => {
    fs.writeFileSync(path.join(dir, 'hook\u2028entry.json'), JSON.stringify({ version: 2, hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.message).not.toContain('\u2028')
    expect(result?.message).toContain('\\u2028')
  })

  it.skipIf(process.platform === 'win32')('does not print a newline from a file name raw', () => {
    fs.writeFileSync(path.join(dir, 'hook\nentry.json'), JSON.stringify({ version: 2, hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', NO_HOST_DENY)
    expect(result?.message).not.toContain('\n')
    expect(result?.message).toContain('\\n')
  })

  it('reports a reason, not a crash, when the hooks dir cannot be listed', () => {
    const notDir = path.join(dir, 'not-a-dir')
    fs.writeFileSync(notDir, '')
    const result = checkCopilotHooksDirVersion(notDir, 'user', NO_HOST_DENY)
    expect(result?.status).toBe('warn')
    expect(result?.message).toMatch(/could not read the hooks dir .+: \S/)
  })
})
