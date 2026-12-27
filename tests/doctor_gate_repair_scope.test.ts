// Regression: the doctor gate repair followed a link out of the project, wrote one file twice through two names, and ran from upgrade.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CODEX_GATE_BEGIN, INSTRUCTION_GATE_BEGIN, repairInstructionGates } from '../src/cli_doctor_guidance.js'
import { CAN_SYMLINK } from './helpers/can-symlink.js'

// Provenance: HAND-DERIVED (real files and links in a temp dir; the home paths point into it so no real file is read or written).
let tempDir: string
let project: string
let outside: string

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gate-scope-'))
  const home = path.join(tempDir, 'home')
  project = path.join(tempDir, 'project')
  outside = path.join(tempDir, 'outside')
  for (const d of [home, project, outside]) fs.mkdirSync(d)
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'))
  vi.stubEnv('COPILOT_HOME', path.join(home, '.copilot'))
  vi.stubEnv('CODEX_HOME', path.join(home, '.codex'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('repairInstructionGates stays inside the project', () => {
  it.skipIf(!CAN_SYMLINK)('refuses an AGENTS.md linked outside the project and leaves the target alone', () => {
    const target = path.join(outside, 'private.md')
    fs.writeFileSync(target, 'PRIVATE NOTES\n')
    fs.symlinkSync(target, path.join(project, 'AGENTS.md'), 'file')

    const res = repairInstructionGates(project)

    expect(res.repairs).toEqual([])
    expect(res.errors.join('\n')).toContain('resolves outside the project')
    expect(fs.readFileSync(target, 'utf8')).toBe('PRIVATE NOTES\n')
    expect(fs.readdirSync(outside)).toEqual(['private.md'])
    expect(fs.readdirSync(project)).toEqual(['AGENTS.md'])
  })

  it.skipIf(!CAN_SYMLINK)('writes one block when CLAUDE.md is a link to AGENTS.md', () => {
    fs.writeFileSync(path.join(project, 'AGENTS.md'), '# Agents\n')
    fs.symlinkSync(path.join(project, 'AGENTS.md'), path.join(project, 'CLAUDE.md'), 'file')

    const res = repairInstructionGates(project)

    expect(res.errors).toEqual([])
    const content = fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8')
    expect(content.split(INSTRUCTION_GATE_BEGIN).length - 1 + content.split(CODEX_GATE_BEGIN).length - 1).toBe(1)
    expect(res.repairs).toHaveLength(1)
  })
})

describe('upgrade does not repair the gates of the working directory', () => {
  it('asks the install step to skip them', async () => {
    vi.resetModules()
    vi.doMock('../src/cli_upgrade.js', () => ({
      cmdUpgrade: async (_opts: unknown, install: () => Promise<void>) => {
        await install()
      },
    }))
    const { registerSystemCommands: register } = await import('../src/cli_cmd_system.js')
    const cmdInstall = vi.fn(async () => {})
    const program = new Command()
    register(program, (fn) => fn as never, { cmdInstall, out: () => {} } as never)
    await program.parseAsync(['node', 'token-goat', 'upgrade'])
    vi.doUnmock('../src/cli_upgrade.js')

    expect(cmdInstall).toHaveBeenCalledWith({ skipProjectGates: true })
  })
})
