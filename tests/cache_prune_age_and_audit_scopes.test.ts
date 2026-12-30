/** Two commands that judged a plain input too loosely. `prune-cache --max-age-hours 7d` read `7d` as 7 hours and `-5` as 0, so an unclear age deleted what the user meant to keep; an age that is not wholly a number of zero or more is now refused with a message naming a valid form, and nothing is deleted. `cache-audit` counted hooks missing at one of the two scopes as an issue, so a healthy install showed one; hooks at either scope are enough. Provenance: HAND-DERIVED inputs and the two scope names from isInstalled in src/install.ts; the audit rows stub isInstalled because the scopes live in the real settings files; the bundle row uses an isolated home and the same exit status on Claude Code, Codex and Copilot CLI since no host runs the command itself. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as InstallModule from '../src/install.js'

import { runBundle, tgIsolatedEnv } from './helpers/bundle.js'

const installed = vi.hoisted(() => ({ user: false, project: false }))

vi.mock('../src/install.js', async (importOriginal) => {
  const actual = await importOriginal<typeof InstallModule>()
  return { ...actual, isInstalled: (scope: 'user' | 'project' = 'user') => installed[scope] }
})

import { cmdCacheAudit, cmdPruneCache } from '../src/cache_session_commands.js'

let home: string
let out: string[]

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prune-age-'))
  out = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out.push(String(chunk))
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('prune-cache refuses an age that is not wholly a number of zero or more', () => {
  it.each(['7d', '-5', '', ' ', '1e3', '0x10', 'Infinity', '5.', '.5', '1 2', '24h'])('--maxAgeHours %j is refused with a valid form named', (age) => {
    expect(() => cmdPruneCache({ maxAgeHours: age })).toThrow(/--maxAgeHours must be a valid number of hours, zero or more \(for example 24 or 0\.5\)/)
  })

  it.each(['0', '24', '0.5', ' 3 ', '007'])('--maxAgeHours %j is accepted', (age) => {
    expect(() => cmdPruneCache({ maxAgeHours: age, json: true })).not.toThrow()
  })

  it('the program exits not 0 and leaves an old cached file alone', () => {
    const dir = path.join(home, 'bash_outputs')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'keepme.json')
    fs.writeFileSync(file, '{}')
    const old = new Date(Date.now() - 400 * 24 * 3600 * 1000)
    fs.utimesSync(file, old, old)
    const env = tgIsolatedEnv(home, { TOKEN_GOAT_HOME: home })
    const refused = runBundle(['prune-cache', '--max-age-hours', '7d'], { cwd: home, env, timeout: 60000 })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toMatch(/--maxAgeHours must be a valid number of hours, zero or more/)
    expect(fs.existsSync(file)).toBe(true)
    const negative = runBundle(['prune-cache', '--max-age-hours=-5'], { cwd: home, env, timeout: 60000 })
    expect(negative.status).not.toBe(0)
    expect(fs.existsSync(file)).toBe(true)
  })
})

describe('cache-audit takes hooks at either scope as enough', () => {
  type Audit = { issueCount: number; findings: Array<{ check: string; ok: boolean; detail: string }> }
  function audit(user: boolean, project: boolean): Audit {
    installed.user = user
    installed.project = project
    out.length = 0
    cmdCacheAudit({ json: true })
    return JSON.parse(out.join('')) as Audit
  }
  const hookIssues = (r: Audit): string[] => r.findings.filter((f) => f.check.startsWith('hooks:') && !f.ok).map((f) => f.check)

  it('user scope only is healthy', () => {
    expect(hookIssues(audit(true, false))).toEqual([])
  })

  it('project scope only is healthy', () => {
    expect(hookIssues(audit(false, true))).toEqual([])
  })

  it('both scopes is healthy', () => {
    expect(hookIssues(audit(true, true))).toEqual([])
  })

  it('neither scope is one issue naming the install command', () => {
    const r = audit(false, false)
    expect(hookIssues(r)).toEqual(['hooks:user'])
    expect(r.findings.find((f) => f.check === 'hooks:user')?.detail).toMatch(/install/)
  })

  it('both hooks findings are still listed', () => {
    expect(audit(true, false).findings.map((f) => f.check)).toEqual(expect.arrayContaining(['hooks:user', 'hooks:project']))
  })
})
