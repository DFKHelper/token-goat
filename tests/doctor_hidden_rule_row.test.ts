/** Plain `doctor` names a Claude Code rule source no settings file shows when it withholds rewrites (src/cli_doctor_hooks.ts checkHiddenRuleWithholding), through runDoctor. Provenance: HAND-DERIVED, each row writes a skill file or leaves the scratch home alone and reads the row runDoctor returns; the skill frontmatter follows claude_hidden_rules.test.ts. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import '../src/relay.js'
import { runDoctor } from '../src/cli_doctor.js'
import { installHooks } from '../src/install.js'
import { dataDir } from '../src/constants.js'

// The data dir is the run's isolated one (tests/setup/isolate-home.ts): doctor opens global.db there, and a per-test removal of it fails on Windows while that handle is open.
let home: string
let project: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-hidden-home-'))
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-hidden-root-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'))
  vi.spyOn(process, 'cwd').mockReturnValue(project)
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(project, { recursive: true, force: true })
})

/** Plain doctor with no process list read: the row under test does not depend on one. */
function doctor() {
  return runDoctor(dataDir(), path.join(home, 'config.toml'), project, [], { fast: true })
}

function writeSkill(name: string, frontmatter: string): string {
  const file = path.join(home, '.claude', 'skills', name, 'SKILL.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `---\nname: ${name}\n${frontmatter}\n---\nbody\n`)
  return file
}

describe('doctor row for Claude Code rewrites withheld by a hidden rule source', () => {
  it('adds no row when token-goat has no Claude Code hook, even with a skill that adds a rule', async () => {
    writeSkill('net', 'disallowed-tools: Bash(curl *)')
    const rows = await doctor()
    expect(rows.some((r) => r.name === 'Claude Code rule sources')).toBe(false)
  })

  it('adds no row when every rule source is read and none adds a rule', async () => {
    installHooks('user')
    writeSkill('safe', 'disallowed-tools: WebFetch')
    const rows = await doctor()
    expect(rows.some((r) => r.name === 'Claude Code rule sources')).toBe(false)
  })

  it('adds one warn row naming the reason and the file when a skill removes a tool by pattern', async () => {
    installHooks('user')
    const file = writeSkill('net', 'disallowed-tools: Bash(curl *)')
    const rows = await doctor()
    const hidden = rows.filter((r) => r.name === 'Claude Code rule sources')
    expect(hidden).toHaveLength(1)
    expect(hidden[0]?.status).toBe('warn')
    expect(hidden[0]?.message).toContain(`rule source ${file}`)
    expect(hidden[0]?.message).toContain('token-goat leaves commands as they are')
  })

  it('never fails doctor for the row', async () => {
    installHooks('user')
    writeSkill('net', 'disallowed-tools: Bash(curl *)')
    const rows = await doctor()
    const row = rows.find((r) => r.name === 'Claude Code rule sources')
    expect(row).toBeDefined()
    expect(row?.status).not.toBe('fail')
  })
})
