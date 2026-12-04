import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkCopilotHooksDirVersion } from '../src/cli_doctor.js'

/** A hooks-dir json with a version other than 1 is refused by the host: that wiring is dead, so doctor must fail. */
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
    const result = checkCopilotHooksDirVersion(dir, 'user')

    expect(result?.status).toBe('fail')
    expect(result?.message).toContain('hook-entry.json')
    expect(result?.message).toContain('version 2')
  })

  it('passes a hooks-dir file that declares schema one', () => {
    fs.writeFileSync(path.join(dir, 'token-goat.json'), JSON.stringify({ version: 1, hooks: {} }))
    expect(checkCopilotHooksDirVersion(dir, 'user')).toBeNull()
  })

  it('does not judge a file that declares no version', () => {
    fs.writeFileSync(path.join(dir, 'token-goat.json'), JSON.stringify({ hooks: {} }))
    expect(checkCopilotHooksDirVersion(dir, 'user')).toBeNull()
  })

  it('ignores a json file in a subdirectory', () => {
    fs.mkdirSync(path.join(dir, 'nested'))
    fs.writeFileSync(path.join(dir, 'nested', 'hook-entry.json'), JSON.stringify({ version: 2 }))
    expect(checkCopilotHooksDirVersion(dir, 'user')).toBeNull()
  })

  it('warns, naming the file, when a hooks-dir json does not parse', () => {
    fs.writeFileSync(path.join(dir, 'token-goat.json'), '{ not json')
    const result = checkCopilotHooksDirVersion(dir, 'user')

    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('token-goat.json')
  })

  it('returns null when the hooks dir does not exist', () => {
    expect(checkCopilotHooksDirVersion(path.join(dir, 'missing'), 'user')).toBeNull()
  })

  it('names the project scope in the row', () => {
    fs.writeFileSync(path.join(dir, 'hook-entry.json'), JSON.stringify({ version: 2 }))
    expect(checkCopilotHooksDirVersion(dir, 'project')?.name).toContain('project')
    expect(checkCopilotHooksDirVersion(dir, 'user')?.name).not.toContain('project')
  })
})
