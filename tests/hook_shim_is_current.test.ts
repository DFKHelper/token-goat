// Provenance: shim texts are HAND-DERIVED; the deny rule shape follows permissions.deny as cli_doctor_copilot_read_deny.test.ts reads it.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { shimIsCurrent, shimIsStale } from '../src/cli_doctor_hooks.js'
import { ReadDeniedError, resetReadDenyCache, type ReadDenyContext } from '../src/read_deny.js'
import { clearModuleCaches } from '../src/reset.js'

const SHIM = 'token-goat-shim.cjs'
let savedConfigDir: string | undefined
const roots: string[] = []

/** A project whose .claude/settings.json denies the given Read rules, and the context that reads it. */
function projectDenying(rules: string[]): { proj: string; ctx: ReadDenyContext } {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shim-current-')))
  roots.push(proj)
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: rules } }))
  return { proj, ctx: { cwd: proj, projectDir: proj, home: path.join(proj, 'home'), enabled: true } }
}

beforeEach(() => {
  savedConfigDir = process.env['CLAUDE_CONFIG_DIR']
  const configDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shim-config-')))
  roots.push(configDir)
  process.env['CLAUDE_CONFIG_DIR'] = configDir
  resetReadDenyCache()
})

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir
  clearModuleCaches()
  resetReadDenyCache()
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('shimIsCurrent', () => {
  it('matches the expected text, ignoring CRLF line endings', () => {
    const { proj, ctx } = projectDenying([])
    const shim = path.join(proj, SHIM)
    fs.writeFileSync(shim, 'a\r\nb')
    expect(shimIsCurrent(shim, 'a\nb', ctx)).toBe(true)
  })

  it('reports a different shim as not current', () => {
    const { proj, ctx } = projectDenying([])
    const shim = path.join(proj, SHIM)
    fs.writeFileSync(shim, 'old')
    expect(shimIsCurrent(shim, 'new', ctx)).toBe(false)
  })

  it('throws ReadDeniedError on a refused read instead of reporting a verdict', () => {
    const { proj, ctx } = projectDenying([`Read(${SHIM})`])
    const shim = path.join(proj, SHIM)
    fs.writeFileSync(shim, 'new')
    expect(() => shimIsCurrent(shim, 'new', ctx), 'a refused shim must throw, not compare').toThrow(ReadDeniedError)
  })
})

describe('shimIsStale', () => {
  it('throws ReadDeniedError on a refused read, never reads the shim as stale', () => {
    const { proj, ctx } = projectDenying([`Read(${SHIM})`])
    const shim = path.join(proj, SHIM)
    fs.writeFileSync(shim, 'new')
    expect(() => shimIsStale(shim, 'new', ctx), 'a refused shim must throw').toThrow(ReadDeniedError)
  })

  it('treats an unreadable shim as stale, so the rewrite replaces it', () => {
    const { proj, ctx } = projectDenying([])
    const shim = path.join(proj, SHIM)
    fs.mkdirSync(shim)
    expect(shimIsStale(shim, 'new', ctx), 'a read failure is stale, not an error').toBe(true)
  })

  it('reports a current shim as not stale and a different one as stale', () => {
    const { proj, ctx } = projectDenying([])
    const shim = path.join(proj, SHIM)
    fs.writeFileSync(shim, 'new')
    expect(shimIsStale(shim, 'new', ctx), 'a current shim is not stale').toBe(false)
    expect(shimIsStale(shim, 'newer', ctx), 'a different shim is stale').toBe(true)
  })
})
