import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { checkCopilotCli } from '../src/cli_doctor.js'
import {
  copilotCliConfigPath,
  copilotCliHooksDir,
  copilotCliScriptPath,
  installCopilotHooksFile,
  repairCopilotCliHooks,
} from '../src/bridges/copilot_cli_install.js'
import { GUARD_VERSION } from '../src/hook_guard.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'

// VS Code shares the Copilot CLI hooks file, so these installs write the guarded shell pair (bash and powershell), the form the doctor row is about.
describe('Copilot CLI doctor reads the guard marker version', () => {
  let userHome: string
  let projectRoot: string

  beforeEach(() => {
    userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-guard-version-home-'))
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-guard-version-cwd-'))
    vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
    vi.stubEnv('HOME', userHome)
    vi.stubEnv('USERPROFILE', userHome)
    vi.stubEnv('COPILOT_HOME', path.join(userHome, '.copilot'))
    // The install's own self-test is stubbed to pass; the doctor's probe of the installed command still runs.
    setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
  })

  afterEach(() => {
    setHookSelftestRunnerForTesting(undefined)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(userHome, { recursive: true, force: true })
    fs.rmSync(projectRoot, { recursive: true, force: true })
  })

  it('reports a pair installed fresh into the temp home as ok', () => {
    installCopilotHooksFile(copilotCliHooksDir(), 'vscode')

    const result = checkCopilotCli(copilotCliConfigPath(), copilotCliScriptPath())

    expect(result?.status).toBe('ok')
  })

  it('reports a pair installed fresh into the temp project as ok', () => {
    const opts = { local: true, projectRoot }
    installCopilotHooksFile(copilotCliHooksDir(opts), 'vscode')

    const result = checkCopilotCli(copilotCliConfigPath(opts), copilotCliScriptPath(opts), 'project')

    expect(result?.status).toBe('ok')
  })

  it('warns about a pair from an older token-goat, and doctor --repair clears the warning', () => {
    installCopilotHooksFile(copilotCliHooksDir(), 'vscode')
    const configPath = copilotCliConfigPath()
    const older = fs.readFileSync(configPath, 'utf8')
      .split(`tg-guard-v${GUARD_VERSION}`)
      .join(`tg-guard-v${GUARD_VERSION - 1}`)
    expect(older).toContain(`tg-guard-v${GUARD_VERSION - 1}`)
    fs.writeFileSync(configPath, older)

    const before = checkCopilotCli(configPath, copilotCliScriptPath())
    expect(before?.status).toBe('warn')
    expect(before?.message).toContain('older token-goat')
    expect(before?.message).toContain('token-goat doctor --repair')

    repairCopilotCliHooks()

    expect(checkCopilotCli(configPath, copilotCliScriptPath())?.status).toBe('ok')
  })
})
