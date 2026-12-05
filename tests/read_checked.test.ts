import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkCopilotHooksDirVersion } from '../src/cli_doctor.js'
import {
  ReadDeniedError,
  readCheckedConfigText,
  resetReadDenyCache,
  type ReadDenyContext,
} from '../src/read_deny.js'
import { clearModuleCaches } from '../src/reset.js'

let savedConfigDir: string | undefined
const roots: string[] = []

function tmp(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-read-checked-')))
  roots.push(dir)
  return dir
}

/** A project whose .claude/settings.json denies the given Read rules, and the context that reads it. */
function projectDenying(rules: string[]): { proj: string; ctx: ReadDenyContext } {
  const proj = tmp()
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: rules } }))
  return { proj, ctx: { cwd: proj, projectDir: proj, home: path.join(proj, 'home'), enabled: true } }
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (err) {
    return (err as NodeJS.ErrnoException).code
  }
  return undefined
}

beforeEach(() => {
  savedConfigDir = process.env['CLAUDE_CONFIG_DIR']
  process.env['CLAUDE_CONFIG_DIR'] = tmp()
  resetReadDenyCache()
})

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir
  clearModuleCaches()
  resetReadDenyCache()
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('readCheckedConfigText', () => {
  it('returns the text of a file the host allows', () => {
    const { proj, ctx } = projectDenying(['Read(secret.json)'])
    const file = path.join(proj, 'hook-entry.json')
    fs.writeFileSync(file, '{"version":1}')
    expect(readCheckedConfigText(file, ctx)).toBe('{"version":1}')
  })

  it('throws ReadDeniedError for a denied file, so no text comes back', () => {
    const { proj, ctx } = projectDenying(['Read(secret.json)'])
    const file = path.join(proj, 'secret.json')
    fs.writeFileSync(file, '{"version":2}')
    expect(() => readCheckedConfigText(file, ctx)).toThrow(ReadDeniedError)
  })

  it('throws the missing-file error for an absent path, never an empty text', () => {
    const { proj, ctx } = projectDenying([])
    expect(errorCode(() => readCheckedConfigText(path.join(proj, 'absent.json'), ctx))).toBe('ENOENT')
  })

  it('strips a byte-order mark, so the hooks file parses', () => {
    const { proj, ctx } = projectDenying([])
    const file = path.join(proj, 'hook-entry.json')
    fs.writeFileSync(file, '\uFEFF{"version":1,"hooks":{}}')
    expect(JSON.parse(readCheckedConfigText(file, ctx))).toEqual({ version: 1, hooks: {} })
  })
})

describe('checkCopilotHooksDirVersion reads through the deny check', () => {
  it('warns, never fails, on a denied hooks file that declares a refused version', () => {
    const { proj, ctx } = projectDenying(['Read(hook-entry.json)'])
    const dir = path.join(proj, 'hooks')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'hook-entry.json'), JSON.stringify({ version: 2, hooks: {} }))
    const result = checkCopilotHooksDirVersion(dir, 'user', ctx)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('hook-entry.json')
  })

  it('warns on a hooks path that cannot be read as a directory', () => {
    const { proj, ctx } = projectDenying([])
    const notDir = path.join(proj, 'hooks.json')
    fs.writeFileSync(notDir, '{}')
    const result = checkCopilotHooksDirVersion(notDir, 'user', ctx)
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('could not read the hooks dir')
  })
})
