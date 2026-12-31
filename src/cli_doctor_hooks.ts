/** Harness hook repairs for `token-goat doctor --repair` and `token-goat install`. Inspects all coding agent harnesses supported by token-goat (Claude Code, Copilot CLI, Codex, Grok, Kimi, Gemini, Qwen, Opencode, OpenClaw, Pi, Antigravity). For any harness that is already installed on the current machine or in the current project, checks if its hook shim script, config, or command entries are stale or outdated compared to the running build, and rewrites them in-place. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { dataDir } from './constants.js'
import { extractErrorMessage, foldPath, runGit } from './util.js'
import { displaySafeText } from './paths.js'
import { claudeConfigDir } from './claude_config_dir.js'
import { claudeHookScriptPath, claudeHooksInstalledAnyScope, hookEventGaps, installHooks, isInstalled, refreshClaudeShim, refreshShimOnly, settingsPath, type HookEventGaps } from './install.js'
import { hasCreatedConfig } from './bridges/created_configs.js'
import { parseNativeInvocation, type WiredHookEntry } from './native_hook.js'
import { CLAUDECODE_HOOK_SCRIPT } from './bridges/claudecode.js'
import {
  copilotCliConfigPath,
  copilotCliScriptPath,
  isCopilotCliInstalled,
  readCopilotHooksOwners,
  repairCopilotCliHooks,
  wiredCopilotHookWords,
} from './bridges/copilot_cli_install.js'
import { COPILOT_CLI_HOOK_SCRIPT } from './bridges/copilot_cli.js'
import {
  codexHookScriptPath,
  installCodex,
  isCodexInstalled,
  wiredCodexHookWords,
} from './bridges/codex_install.js'
import { CODEX_HOOK_SCRIPT } from './bridges/codex.js'
import {
  grokHookScriptPath,
  installGrok,
  isGrokInstalled,
  wiredGrokHookWords,
} from './bridges/grok_install.js'
import { GROK_HOOK_SCRIPT } from './bridges/grok.js'
import { KIMI_HOOK_SCRIPT } from './bridges/kimi.js'
import {
  installKimi,
  isKimiInstalled,
  kimiHookScriptPath,
  wiredKimiHookWords,
} from './bridges/kimi_install.js'
import { installGemini, isGeminiRewriteDue } from './bridges/gemini_install.js'
import { installQwen, isQwenRewriteDue } from './bridges/qwen_install.js'
import { installOpencode, isOpencodeRewriteDue } from './bridges/opencode_install.js'
import { installOpenclaw, isOpenclawRewriteDue } from './bridges/openclaw_install.js'
import { installPi, isPiRewriteDue } from './bridges/pi_install.js'
import { installAntigravity, isAntigravityRewriteDue } from './bridges/antigravity_install.js'
import { disableVscodeClaudeHooks, vscodeHooksInstalled, vscodeRunsTokenGoatClaudeHooks } from './bridges/vscode_install.js'
import { VSCODE_CLAUDE_HOOKS_TURNED_OFF_TEXT } from './cli_doctor_platforms.js'
import { assertHookEntryAllowed } from './install_entry.js'
import { commandForEntry } from './entry_command.js'
import { installEntryPath } from './process_util.js'
import type { DoctorResult } from './doctor_result.js'
import { fencedCommand } from './hint_suggestion_guard.js'
import { HermesConfigParseError, hermesStatus, refreshHermesFiles } from './bridges/hermes_install.js'
import { ReadDeniedError, readCheckedConfigText, type ReadDenyContext } from './read_deny.js'

/** Whether the shim at scriptPath matches the one this build writes; a refused read throws, never reads as stale. A shim that launches and answers can still be old: only an install rewrites it, so an upgrade without one keeps every shim fix off the machine. Line endings are normalized so a CRLF conversion is not reported as drift. */
export function shimIsCurrent(scriptPath: string, expected: string, ctx?: ReadDenyContext): boolean {
  return readCheckedConfigText(scriptPath, ctx).replace(/\r\n/g, '\n') === expected.replace(/\r\n/g, '\n')
}

/** The rewrite-due view: an unreadable shim is stale, so a rewrite replaces it; a refused read still throws. */
export function shimIsStale(scriptPath: string, expected: string, ctx?: ReadDenyContext): boolean {
  try {
    return !shimIsCurrent(scriptPath, expected, ctx)
  } catch (err) {
    // A refusal is rethrown so the caller's catch reports it; it is never read as a stale shim.
    if (err instanceof ReadDeniedError) throw err
    return true
  }
}

/** True when a leftover shim with no wired entry or install behind it was rewritten: such a host is never wired again, only its shim is kept current. */
function refreshLeftoverShim(shimPath: string, expected: string): boolean {
  if (!fs.existsSync(shimPath) || !shimIsStale(shimPath, expected)) return false
  return refreshShimOnly(shimPath, expected)
}

/** A hook shim file name, current `.cjs` or pre-rename `.js`, under either path separator. */
export const SHIM_FILE_WORD = /(?:^|[\\/])token-goat-shim\.c?js$/

/** Whether a wired hook entry runs a shim file that is no longer on disk, or a native hook client whose binary is gone: either way the harness cannot start the hook, so a rewrite is the only repair. A shim that exists but is stale is the caller's own check. */
export function wiringPointsAtMissingFile(entries: readonly Pick<WiredHookEntry, 'words'>[]): boolean {
  return entries.some(({ words }) => {
    const native = parseNativeInvocation(words)
    if (native !== undefined && (!fs.existsSync(native.bin) || (native.entry !== undefined && !fs.existsSync(native.entry)))) return true
    return words.some((word) => SHIM_FILE_WORD.test(word) && !fs.existsSync(word))
  })
}

/** Whether a scope's wiring needs rewriting. A fully wired scope still returns an object with three empty lists, so a non-null result alone is not a gap; null means the scope wires no token-goat hook, which is not ours to add. */
function hasHookEventGaps(gaps: HookEventGaps | null): boolean {
  return gaps !== null && (gaps.missing.length > 0 || gaps.outdated.length > 0 || gaps.broken.length > 0)
}

export interface HarnessRepairResult {
  repairs: string[]
  errors: string[]
  /** Files left alone on purpose, one line each, for the report to print. */
  notices: string[]
}

/** A launcher a hook command runs by a path: the shim file, or the native client. */
const LAUNCHER_PATH_WORD = /(?:^|[\\/])(?:token-goat-shim\.c?js|tg-hook(?:\.exe)?)$/

/** Every string anywhere in a parsed JSON value. */
function jsonStrings(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') into.push(value)
  else if (Array.isArray(value)) for (const item of value) jsonStrings(item, into)
  else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) jsonStrings(item, into)
  return into
}

/** The strings of a settings file; none when it cannot be read or parsed, which leaves nothing to call foreign. */
function settingsStrings(file: string): string[] {
  try {
    return jsonStrings(JSON.parse(readCheckedConfigText(file).replace(/^\uFEFF/, '')))
  } catch {
    return []
  }
}

/** The words of every string, split on spaces and quotes, so a launcher inside a command line is found. */
function commandWords(strings: readonly string[]): string[] {
  return strings.flatMap((text) => text.split(/[\s"']+/).filter((word) => word !== ''))
}

/** True when `strings` name launcher paths and every one lies outside this machine's home and data folders: the file was written for another machine. A launcher found through PATH (no folder in its name) is this machine's, as is a file naming none (nothing to judge by). */
function namesOnlyLaunchersOfOtherMachines(strings: readonly string[]): boolean {
  const launchers = commandWords(strings).filter((word) => LAUNCHER_PATH_WORD.test(word) && (path.isAbsolute(word) || path.win32.isAbsolute(word)))
  if (launchers.length === 0) return false
  const roots = [os.homedir(), dataDir()].map((root) => foldPath(path.resolve(root)).replace(/\\/g, '/'))
  return launchers.every((word) => {
    const folded = foldPath(word).replace(/\\/g, '/')
    return !roots.some((root) => folded.startsWith(`${root}/`))
  })
}

/** The install command that rewrites a Copilot hooks directory, and the harness to restart after it. `install --vscode` writes the same files, so a directory only it owns is repaired by it and not by `--copilot`, which would also register a Copilot CLI integration nobody asked for. */
export function copilotHooksRecovery(hooksDir: string, scope: 'user' | 'project'): { install: string; harness: string } {
  const owners = readCopilotHooksOwners(hooksDir)
  if (!owners.has('copilot') && owners.has('vscode')) {
    return { install: scope === 'project' ? commandForEntry('token-goat install --vscode') : commandForEntry('token-goat install --vscode --user'), harness: 'VS Code' }
  }
  return { install: scope === 'project' ? commandForEntry('token-goat install --copilot --local') : commandForEntry('token-goat install --copilot'), harness: 'Copilot CLI' }
}

/** The notice for a project hook file of someone else, left as it is; `install` is the command that rewrites that file. */
function foreignProjectFileNotice(file: string, install: string): string {
  return `Left ${displaySafeText(file)} as it is: token-goat did not create it on this machine and the hooks in it name no launcher of this machine. If they are yours, run \`${install}\` to rewrite them.`
}

/** One warn row naming the harness hosts `repairHarnessHooks` would rewrite (Gemini, Qwen, Antigravity, opencode, OpenClaw, pi), by the same rewrite-due tests. Reads only; null when none is due. */
export function checkHarnessRewriteDue(): DoctorResult | null {
  const hosts: [string, () => boolean][] = [
    ['Gemini CLI', () => isGeminiRewriteDue()],
    ['Qwen Code', () => isQwenRewriteDue()],
    ['opencode', () => isOpencodeRewriteDue()],
    ['OpenClaw', () => isOpenclawRewriteDue()],
    ['pi', () => isPiRewriteDue()],
    ['pi (project)', () => isPiRewriteDue({ local: true })],
    ['Antigravity CLI', () => isAntigravityRewriteDue()],
  ]
  const due = hosts.filter(([, test]) => {
    try {
      return test()
    } catch {
      return false
    }
  })
  if (due.length === 0) return null
  return {
    name: 'Harness hooks',
    status: 'warn',
    message: `${due.map(([label]) => label).join(', ')} ${due.length === 1 ? 'has' : 'have'} token-goat wiring that no longer matches this install (a Node binary, bundle or hook entry is gone or missing); run ${fencedCommand(commandForEntry('token-goat doctor --repair'))} to rewrite it.`,
  }
}

/** The warn row for Claude Code rewrites a rule source no settings file shows withholds (claude_hidden_rules.ts). Read from the files alone: doctor runs outside any session, so the claude command line is not its to read. Null when nothing is withheld, and on a machine with no token-goat Claude Code hook, where no rewrite is made. Reads only; loaded by a dynamic import so doctor's own startup stays as it was. */
export async function checkHiddenRuleWithholding(rootDir: string | undefined): Promise<DoctorResult | null> {
  if (!claudeHooksInstalledAnyScope()) return null
  const rules = await import('./claude_hidden_rules.js')
  const permission = await import('./rewrite_permission.js')
  const helpers = {
    configDir: claudeConfigDir,
    managedDirs: permission.managedDirs,
    selfAndAncestors: permission.selfAndAncestors,
    sourceAllowed: permission.sourceAllowed,
    runGit,
  }
  const reason = rules.hiddenRuleSource(rootDir ?? process.cwd(), process.env['CLAUDE_PROJECT_DIR'], process.env, helpers, { filesOnly: true })
  if (reason === null) return null
  return {
    name: 'Claude Code rule sources',
    status: 'warn',
    message: `Claude Code rewrites are withheld: ${displaySafeText(reason)}, a rule source token-goat cannot read; token-goat leaves commands as they are.`,
  }
}

/** Auto-repairs stale hook shims, missing hook events, or outdated hook invocations across all coding agent harnesses currently installed on this machine or in this project. */
export function repairHarnessHooks(rootDir: string = process.cwd(), opts: { dev?: boolean; upgrade?: boolean } = {}): HarnessRepairResult {
  const repairs: string[] = []
  const errors: string[] = []
  const notices: string[] = []
  const projectRoot = path.resolve(rootDir ?? process.cwd())

  // 1. Claude Code (user scope)
  try {
    const userShim = claudeHookScriptPath()
    // A scope that wires a token-goat hook counts as installed even with its shim deleted: isInstalled reads that as not installed, and the deleted shim is the very thing to restore.
    const userGaps = hookEventGaps('user')
    const userInstalled = isInstalled('user') || userGaps !== null
    const isStaleShim = fs.existsSync(userShim) && shimIsStale(userShim, CLAUDECODE_HOOK_SCRIPT)
    // The shim is shared with the project scope: a shim alone is no user-scope install, so it is only refreshed, never registered for every project.
    if (!userInstalled && isStaleShim && refreshClaudeShim()) repairs.push('Refreshed Claude Code hook shim')
    if (userInstalled) {
      // hookEventGaps compares each entry with the one this build writes, so it also catches an entry left by an older build, and a shim that is gone leaves every event it wired missing.
      if (isStaleShim || hasHookEventGaps(userGaps)) {
        installHooks('user', { dev: opts.dev === true })
        repairs.push('Repaired Claude Code (user) hooks and shim')
      }
    }
  } catch (e) {
    errors.push(`Failed to repair Claude Code (user) hooks: ${extractErrorMessage(e)}`)
  }

  // 2. Claude Code (project scope)
  try {
    const projShim = claudeHookScriptPath()
    const projGaps = hookEventGaps('project')
    const projInstalled = isInstalled('project') || projGaps !== null
    const projFile = settingsPath('project')
    // A cloned repository can commit this file, so one this machine did not write, naming only launchers of other machines, is not rewritten.
    const foreign = projInstalled && !hasCreatedConfig(projFile) && namesOnlyLaunchersOfOtherMachines(settingsStrings(projFile))
    if (foreign) notices.push(foreignProjectFileNotice(projFile, commandForEntry('token-goat install --project')))
    else if (projInstalled) {
      const isStaleShim = fs.existsSync(projShim) && shimIsStale(projShim, CLAUDECODE_HOOK_SCRIPT)
      if (isStaleShim || hasHookEventGaps(projGaps)) {
        installHooks('project', { dev: opts.dev === true })
        repairs.push('Repaired Claude Code (project) hooks and shim')
      }
    }
  } catch (e) {
    errors.push(`Failed to repair Claude Code (project) hooks: ${extractErrorMessage(e)}`)
  }

  // 3. Copilot CLI (user scope)
  try {
    const userShim = copilotCliScriptPath()
    const wired = wiredCopilotHookWords()
    const userInstalled = isCopilotCliInstalled() || wired.length > 0
    if (!userInstalled && refreshLeftoverShim(userShim, COPILOT_CLI_HOOK_SCRIPT)) repairs.push('Refreshed Copilot CLI hook shim')
    if (userInstalled) {
      const isStaleShim = fs.existsSync(userShim) && shimIsStale(userShim, COPILOT_CLI_HOOK_SCRIPT)
      const hasOutdatedEntries = wired.some((e) => e.current === false)
      if (isStaleShim || hasOutdatedEntries || wiringPointsAtMissingFile(wired)) {
        assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
        repairCopilotCliHooks()
        repairs.push('Repaired Copilot CLI (user) hooks and shim')
      }
    }
  } catch (e) {
    errors.push(`Failed to repair Copilot CLI (user) hooks: ${extractErrorMessage(e)}`)
  }

  // 4. Copilot CLI (project scope)
  try {
    const copilotLocalOpts = { local: true, projectRoot }
    const projShim = copilotCliScriptPath(copilotLocalOpts)
    const projConfig = copilotCliConfigPath(copilotLocalOpts)
    const projInstalled = isCopilotCliInstalled(copilotLocalOpts) || fs.existsSync(projConfig) || fs.existsSync(projShim)
    const foreign = projInstalled && fs.existsSync(projConfig) && !hasCreatedConfig(projConfig) && namesOnlyLaunchersOfOtherMachines(wiredCopilotHookWords(copilotLocalOpts).flatMap((e) => e.words))
    if (foreign) notices.push(foreignProjectFileNotice(projConfig, copilotHooksRecovery(path.dirname(projConfig), 'project').install))
    else if (projInstalled) {
      const isStaleShim = fs.existsSync(projShim) && shimIsStale(projShim, COPILOT_CLI_HOOK_SCRIPT)
      const wired = wiredCopilotHookWords(copilotLocalOpts)
      const hasOutdatedEntries = wired.some((e) => e.current === false)
      // A cloned repository can commit this hooks file, so a missing file it names is only rewritten when this machine wrote the config.
      const pointsAtMissing = hasCreatedConfig(projConfig) && wiringPointsAtMissingFile(wired)
      if (isStaleShim || hasOutdatedEntries || pointsAtMissing) {
        assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
        repairCopilotCliHooks(copilotLocalOpts)
        repairs.push('Repaired Copilot CLI (project) hooks and shim')
      }
    }
  } catch (e) {
    errors.push(`Failed to repair Copilot CLI (project) hooks: ${extractErrorMessage(e)}`)
  }

  // 5. Codex
  try {
    const codexShim = codexHookScriptPath()
    const wired = wiredCodexHookWords()
    const codexInstalled = isCodexInstalled() || wired.length > 0
    if (!codexInstalled && refreshLeftoverShim(codexShim, CODEX_HOOK_SCRIPT)) repairs.push('Refreshed Codex CLI hook shim')
    if (codexInstalled) {
      const isStaleShim = fs.existsSync(codexShim) && shimIsStale(codexShim, CODEX_HOOK_SCRIPT)
      const hasOutdatedEntries = wired.some((e) => e.current === false)
      // Codex trusts a hook by its position, so a group moved ahead of ours leaves ours untrusted while its command is still current.
      const hasUntrustedEntries = wired.some((e) => e.trusted === false)
      if (isStaleShim || hasOutdatedEntries || hasUntrustedEntries || wiringPointsAtMissingFile(wired)) {
        assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
        installCodex()
        repairs.push('Repaired Codex CLI hooks and shim')
      }
    }
  } catch (e) {
    errors.push(`Failed to repair Codex CLI hooks: ${extractErrorMessage(e)}`)
  }

  // 6. Grok CLI
  try {
    const grokShim = grokHookScriptPath()
    const wired = wiredGrokHookWords()
    const grokInstalled = isGrokInstalled() || wired.length > 0
    if (!grokInstalled && refreshLeftoverShim(grokShim, GROK_HOOK_SCRIPT)) repairs.push('Refreshed Grok CLI hook shim')
    if (grokInstalled) {
      const isStaleShim = fs.existsSync(grokShim) && shimIsStale(grokShim, GROK_HOOK_SCRIPT)
      const hasOutdatedEntries = wired.some((e) => e.current === false)
      if (isStaleShim || hasOutdatedEntries || wiringPointsAtMissingFile(wired)) {
        assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
        installGrok()
        repairs.push('Repaired Grok CLI hooks and shim')
      }
    }
  } catch (e) {
    errors.push(`Failed to repair Grok CLI hooks: ${extractErrorMessage(e)}`)
  }

  // 7. Kimi Code
  try {
    const kimiShim = kimiHookScriptPath()
    const wired = wiredKimiHookWords()
    const kimiInstalled = isKimiInstalled() || wired.length > 0
    if (!kimiInstalled && refreshLeftoverShim(kimiShim, KIMI_HOOK_SCRIPT)) repairs.push('Refreshed Kimi Code hook shim')
    if (kimiInstalled) {
      const isStaleShim = fs.existsSync(kimiShim) && shimIsStale(kimiShim, KIMI_HOOK_SCRIPT)
      const hasOutdatedEntries = wired.some((e) => e.current === false)
      if (isStaleShim || hasOutdatedEntries || wiringPointsAtMissingFile(wired)) {
        assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
        installKimi()
        repairs.push('Repaired Kimi Code hooks and shim')
      }
    }
  } catch (e) {
    errors.push(`Failed to repair Kimi Code hooks: ${extractErrorMessage(e)}`)
  }

  // 8. Gemini CLI
  try {
    if (isGeminiRewriteDue()) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      const res = installGemini()
      if (!res.alreadyInstalled) repairs.push('Repaired Gemini CLI hooks')
    }
  } catch (e) {
    errors.push(`Failed to repair Gemini CLI hooks: ${extractErrorMessage(e)}`)
  }

  // 9. Qwen Code
  try {
    if (isQwenRewriteDue()) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      const res = installQwen()
      if (!res.alreadyInstalled) repairs.push('Repaired Qwen Code hooks')
    }
  } catch (e) {
    errors.push(`Failed to repair Qwen Code hooks: ${extractErrorMessage(e)}`)
  }

  // 10. Opencode
  try {
    if (isOpencodeRewriteDue()) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      const res = installOpencode()
      if (!res.alreadyInstalled) repairs.push('Repaired opencode plugin')
    }
  } catch (e) {
    errors.push(`Failed to repair opencode plugin: ${extractErrorMessage(e)}`)
  }

  // 11. OpenClaw
  try {
    if (isOpenclawRewriteDue()) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      const res = installOpenclaw()
      if (!res.alreadyInstalled) repairs.push('Repaired OpenClaw plugin')
    }
  } catch (e) {
    errors.push(`Failed to repair OpenClaw plugin: ${extractErrorMessage(e)}`)
  }

  // 12. Pi: each scope is checked on its own, so a stale user-scope extension never hides a stale project-scope one.
  try {
    if (isPiRewriteDue()) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      const res = installPi()
      if (!res.alreadyInstalled) repairs.push('Repaired pi extension')
    }
  } catch (e) {
    errors.push(`Failed to repair pi extension: ${extractErrorMessage(e)}`)
  }
  try {
    if (isPiRewriteDue({ local: true })) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      const res = installPi({ local: true })
      if (!res.alreadyInstalled) repairs.push('Repaired pi (project) extension')
    }
  } catch (e) {
    errors.push(`Failed to repair pi (project) extension: ${extractErrorMessage(e)}`)
  }

  // 13. Antigravity CLI
  try {
    if (isAntigravityRewriteDue()) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      const res = installAntigravity()
      if (!res.alreadyInstalled) repairs.push('Repaired Antigravity CLI integration')
    }
  } catch (e) {
    errors.push(`Failed to repair Antigravity CLI integration: ${extractErrorMessage(e)}`)
  }

  // 14. VS Code chat.useClaudeHooks duplicate conflict. Same rule as install --vscode: only with token-goat's Claude Code hooks installed and a user-scope VS Code install, since the setting is user-wide and covers every Claude hook in VS Code.
  try {
    // An upgrade never changes it: a person who turned it back on chose that, and only an explicit install or repair may turn it off again.
    if (opts.upgrade !== true && vscodeRunsTokenGoatClaudeHooks() && vscodeHooksInstalled()) {
      if (disableVscodeClaudeHooks()) {
        repairs.push(VSCODE_CLAUDE_HOOKS_TURNED_OFF_TEXT)
      }
    }
  } catch (e) {
    errors.push(`Failed to repair VS Code chat.useClaudeHooks: ${extractErrorMessage(e)}`)
  }

  // 15. Hermes Agent: rewrites a stale shim or plugin of a fully wired install, never config.yaml; doctor reports a broken one.
  try {
    const hermes = hermesStatus()
    if (hermes.hookCommands.length > 0 && hermes.shimPresent && hermes.pluginPresent && hermes.pluginEnabled && !hermes.filesCurrent) {
      assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })
      if (refreshHermesFiles()) repairs.push('Repaired Hermes Agent shim and plugin')
    }
  } catch (e) {
    if (!(e instanceof HermesConfigParseError)) errors.push(`Failed to repair Hermes Agent: ${extractErrorMessage(e)}`)
  }

  return { repairs, errors, notices }
}
