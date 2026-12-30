import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

import { installVscode } from '../src/bridges/vscode_install.js'
import { copilotCliConfigPath } from '../src/bridges/copilot_cli_install.js'
import { nativeWirings } from '../src/cli_doctor_native.js'
import { repairHarnessHooks } from '../src/cli_doctor_hooks.js'
import { settingsPath } from '../src/install.js'

useStubbedHookSelftest()

let home: string
let project: string
let originalCwd: string

// HAND-DERIVED: a launcher path no machine of the test run has, written the way a clone's committed hook file names one. The hook file shapes are the ones src/bridges/copilot_cli_install.ts (wiredCopilotHookWords) and src/install.ts (settingsPath) read.
const FOREIGN_LAUNCHER = '/opt/someone-else/tg-hook'
const FOREIGN_CLAUDE = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: `${FOREIGN_LAUNCHER} claudecode PreToolUse` }] }] } })
const FOREIGN_COPILOT = JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', exec: FOREIGN_LAUNCHER, args: ['copilot_cli', 'preToolUse'] }] } })

beforeEach(() => {
  originalCwd = process.cwd()
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-recovery-home-'))
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-recovery-project-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('APPDATA', home)
  vi.stubEnv('COPILOT_HOME', path.join(home, '.copilot'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'))
  process.chdir(project)
})

afterEach(() => {
  process.chdir(originalCwd)
  vi.unstubAllEnvs()
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(project, { recursive: true, force: true })
})

function installOf(label: string): string {
  const wiring = nativeWirings().find((w) => w.label === label)
  if (wiring === undefined) throw new Error(`no wiring named ${label}`)
  return wiring.install
}

describe('the install command nativeWirings names', () => {
  it('names the Copilot CLI install for a hooks directory Copilot CLI owns, in both scopes', () => {
    expect(installOf('Copilot CLI (user)')).toMatch(/install --copilot$/)
    expect(installOf('Copilot CLI (project)')).toMatch(/install --copilot --local$/)
  })

  it('names the VS Code user install for a user hooks directory only VS Code owns', () => {
    installVscode()
    expect(installOf('Copilot CLI (user)')).toMatch(/install --vscode --user$/)
  })

  it('names the VS Code project install for a project hooks directory only VS Code owns', () => {
    installVscode({ project: true, projectRoot: project })
    expect(installOf('Copilot CLI (project)')).toMatch(/install --vscode$/)
  })

  it('keeps the Claude Code rows on the plain and project install', () => {
    expect(installOf('Claude Code (user)')).toMatch(/install$/)
    expect(installOf('Claude Code (project)')).toMatch(/install --project$/)
  })
})

describe('the notice for a project hook file of someone else', () => {
  function noticeFor(file: string, text: string): string {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, 'utf8')
    const result = repairHarnessHooks(project)
    const notice = result.notices.find((n) => n.includes('Left '))
    if (notice === undefined) throw new Error(`no foreign-file notice: ${JSON.stringify(result)}`)
    return notice
  }

  it('names the project install for a Claude Code settings file', () => {
    expect(noticeFor(settingsPath('project'), FOREIGN_CLAUDE)).toMatch(/run `[^`]*install --project`/)
  })

  it('names the Copilot CLI project install for a Copilot CLI hooks file', () => {
    expect(noticeFor(copilotCliConfigPath({ local: true, projectRoot: project }), FOREIGN_COPILOT)).toMatch(/run `[^`]*install --copilot --local`/)
  })
})
