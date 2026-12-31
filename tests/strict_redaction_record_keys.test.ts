// Strict redaction keeps record keys findable and withholds secrets. PROVENANCE HAND-DERIVED: random per test.
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { _resetDataDirCacheForTesting, dataDirForHome } from '../src/constants.js'
import { invalidateConfigCache, loadConfig } from '../src/config.js'
import { createHandoff, resolveHandoff } from '../src/content_store.js'
import { storeBlob } from '../src/disk_cache.js'
import { getBashOutput, storeBashOutputSync } from '../src/bash_output_cache.js'
import { getMcpOutput, storeMcpOutput } from '../src/mcp_cache.js'
import { clearModuleCaches } from '../src/reset.js'
import { runTeardown } from './helpers/strict_teardown.js'

let home: string
let dataRoot: string
const saved: Record<string, string | undefined> = {}

function randomToken(bytes: number): string {
  return randomBytes(bytes).toString('base64url')
}

// A token with upper, lower, digit and symbol characters, so strict mode's candidate test flags it.
function secretToken(): string {
  return `SeCrEt7-${randomToken(24)}`
}

// A value the AWS access key pattern matches: the AKIA prefix and sixteen upper-case letters or digits.
function awsShapedKey(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  return `AKIA${Array.from(randomBytes(16), (byte) => alphabet[byte % alphabet.length]).join('')}`
}

// A path the way a Windows user's temp root is spelled, with a random-looking folder name.
function windowsShapedRoot(): string {
  return path.join(os.tmpdir(), `tg-s7-${randomToken(18)}`)
}

// A POSIX-shaped root with a random-looking folder name, lower-case and digits only.
function posixShapedRoot(): string {
  return `/home/dev/work/tg-s7-${randomBytes(18).toString('hex')}`
}

// Every byte token-goat wrote under the temp home, so a secret kept out of one file is still seen if another file holds it.
function allStoredBytes(dir: string = home): string {
  let out = ''
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    out += entry.isDirectory() ? allStoredBytes(file) : fs.readFileSync(file).toString('latin1')
  }
  return out
}

function writeConfig(strict: boolean): void {
  fs.writeFileSync(path.join(dataRoot, 'config.toml'), `[redaction]\nstrict = ${strict}\n`)
  invalidateConfigCache()
  clearModuleCaches()
}

beforeEach(() => {
  for (const key of ['TOKEN_GOAT_HOME', 'LOCALAPPDATA', 'XDG_DATA_HOME']) saved[key] = process.env[key]
  home = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-strict-keys-'))
  // The data folder is resolved once per process from the platform variable, so point that variable at the temp home before the config is written.
  dataRoot = dataDirForHome(home)
  const envRoot = process.platform === 'win32' ? path.dirname(path.dirname(dataRoot)) : path.dirname(dataRoot)
  fs.mkdirSync(dataRoot, { recursive: true })
  process.env['TOKEN_GOAT_HOME'] = home
  process.env['LOCALAPPDATA'] = envRoot
  process.env['XDG_DATA_HOME'] = envRoot
  _resetDataDirCacheForTesting()
  writeConfig(true)
})

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  _resetDataDirCacheForTesting()
  invalidateConfigCache()
  clearModuleCaches()
  runTeardown([() => fs.rmSync(home, { recursive: true, force: true })])
})

describe('strict redaction keeps record keys findable', () => {
  it.each([
    ['Windows-shaped root', windowsShapedRoot],
    ['POSIX-shaped root', posixShapedRoot],
  ])('finds a handoff again under a %s', (_label, rootOf) => {
    const root = rootOf()
    const name = `wb3-${randomToken(6)}`
    const created = createHandoff(name, 'plain handoff text', root)
    expect(loadConfig().redaction.strict).toBe(true)
    expect(created.id).toMatch(/^tg_handoff_/)
    const stored = JSON.parse(fs.readFileSync(path.join(home, 'content', `${created.id}.json`), 'utf-8')) as Record<string, unknown>
    expect(stored['id']).toBe(created.id)
    expect(stored['rootKey']).toMatch(/^[0-9a-f]{16}$/)
    clearModuleCaches()
    expect(resolveHandoff(name, { projectRoot: root, full: true })).toBe('plain handoff text')
  })

  it('finds a handoff again when its name is credential-shaped', () => {
    const root = windowsShapedRoot()
    const name = `WB3-${randomToken(18)}`
    createHandoff(name, 'named handoff text', root)
    clearModuleCaches()
    expect(resolveHandoff(name, { projectRoot: root, full: true })).toBe('named handoff text')
    expect(allStoredBytes()).not.toContain(name)
  })

  it('finds a bash output again after a cache clear', () => {
    const root = windowsShapedRoot()
    const id = storeBashOutputSync('echo wb3', 'bash output text', 0, root)
    expect(id).not.toBeNull()
    clearModuleCaches()
    expect(getBashOutput(id as string)?.output).toBe('bash output text')
  })

  it('finds an mcp output again after a cache clear', () => {
    const session = randomBytes(8).toString('hex')
    storeMcpOutput(session, 'mcp__wb3__read', { path: 'a.txt' }, 'mcp output text')
    clearModuleCaches()
    expect(getMcpOutput(session, 'mcp__wb3__read', { path: 'a.txt' })).not.toBeNull()
  })
})

describe('strict redaction still withholds secrets from the same records', () => {
  it('withholds a high-entropy token in handoff text on disk', () => {
    const secret = secretToken()
    createHandoff(`wb3-${randomToken(6)}`, `notes ${secret} end`, windowsShapedRoot())
    const stored = allStoredBytes()
    expect(stored).not.toContain(secret)
    expect(stored).toContain('[REDACTED:high_entropy]')
  })

  it('withholds high-entropy tokens in the command and output of a bash record on disk', () => {
    const commandSecret = secretToken()
    const outputSecret = secretToken()
    const id = storeBashOutputSync(`echo ${commandSecret}`, `result ${outputSecret}`, 0, windowsShapedRoot())
    expect(id).not.toBeNull()
    const stored = allStoredBytes()
    expect(stored).not.toContain(commandSecret)
    expect(stored).not.toContain(outputSecret)
    expect(stored).toContain('[REDACTED:high_entropy]')
  })

  it('withholds a secret-shaped value that sits in a lookup-key field', () => {
    const key = awsShapedKey()
    const record = { id: `wb3_${randomBytes(8).toString('hex')}`, latestId: key }
    expect(storeBlob('wb3-exempt', `wb3${randomBytes(8).toString('hex')}`, record, { structural: { latestId: /^[A-Z0-9]{20}$/ } })).toBe(true)
    expect(allStoredBytes()).not.toContain(key)
  })

  it('withholds a high-entropy value that fails its field shape', () => {
    const secret = secretToken()
    const record = { latestId: secret }
    expect(storeBlob('wb3-exempt', `wb3${randomBytes(8).toString('hex')}`, record, { structural: { latestId: /^[0-9a-f]{16}$/ } })).toBe(true)
    expect(allStoredBytes()).not.toContain(secret)
  })

  it('leaves a high-entropy token unredacted on disk when strict is off', () => {
    writeConfig(false)
    const secret = secretToken()
    createHandoff(`wb3-${randomToken(6)}`, `notes ${secret} end`, windowsShapedRoot())
    expect(allStoredBytes()).toContain(secret)
  })

  it('reports a handoff whose stored root was damaged as not found, without throwing', () => {
    const root = windowsShapedRoot()
    const name = `wb3-${randomToken(6)}`
    const created = createHandoff(name, 'damaged handoff text', root)
    const file = path.join(home, 'content', `${created.id}.json`)
    const stored = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>
    delete stored['nameKey']
    delete stored['rootKey']
    delete stored['rootIdentityKey']
    stored['projectRoot'] = 'c:[REDACTED:high_entropy]'
    fs.writeFileSync(file, JSON.stringify(stored))
    clearModuleCaches()
    expect(resolveHandoff(name, { projectRoot: root })).toBeNull()
  })
})
