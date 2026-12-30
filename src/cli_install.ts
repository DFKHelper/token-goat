/** The `install`, `uninstall` and `mcp-status` commands and the helpers only they use: the Claude Code base gate, post-install notes, the leftover-integration report and the purge. */
import * as fs from 'fs'
import * as path from 'path'
import { claudeConfigDir } from './claude_config_dir.js'
import { getSessionId } from './session.js'
import { displaySafePath, displaySafeText, displaySafeJson } from './paths.js'
import { claudeSettingsStillWiringHooks, installHooks, uninstallHooks, installClaudeMd, uninstallClaudeMd, findStrayClaudeMdBlocks, installSkill, uninstallSkill, hasFiringHook } from './install.js'
import type { HookScope } from './install.js'
import { assertHookEntryAllowed } from './install_entry.js'
import { commandForEntry, commandsForEntry } from './entry_command.js'
import { codexAgentsPath, codexHookScriptPath, installCodex, isCodexInstalled, uninstallCodex } from './bridges/codex_install.js'
import { geminiSettingsPath, installGemini, isGeminiInstalled, uninstallGemini } from './bridges/gemini_install.js'
import { installQwen, isQwenInstalled, qwenSettingsPath, uninstallQwen } from './bridges/qwen_install.js'
import { installKimi, isKimiInstalled, KIMI_GUIDANCE_BEGIN, kimiAgentsPath, kimiHookScriptPath, uninstallKimi } from './bridges/kimi_install.js'
import { assertHermesHookCommandsCarryable, HermesConfigParseError, HermesConfigRefusedError, installHermes, isHermesInstalled, uninstallHermes } from './bridges/hermes_install.js'
import { installPi, isPiInstalled, uninstallPi } from './bridges/pi_install.js'
import { installOpencode, isOpencodeInstalled, uninstallOpencode } from './bridges/opencode_install.js'
import { installOpenclaw, isOpenclawInstalled, openclawConfigPath, openclawPluginPath, uninstallOpenclaw } from './bridges/openclaw_install.js'
import { COPILOT_INSTRUCTIONS_BEGIN, copilotCliHooksDir, copilotCliInstructionsPath, copilotHooksFilePaths, HOOKS_SCRIPT_FILE, installCopilotCli, isCopilotCliInstalled, uninstallCopilotCli } from './bridges/copilot_cli_install.js'
import { grokHookScriptPath, installGrok, isGrokInstalled, uninstallGrok } from './bridges/grok_install.js'
import { installAntigravity, isAntigravityInstalled, uninstallAntigravity } from './bridges/antigravity_install.js'
import { installVscode, otherScopeHasManagedServer, restoreVscodeClaudeHooks, uninstallVscode, vscodeDecoderConfigured, vscodeClaudeHooksRestoreBlocked, vscodeClaudeHooksRestorePending, vscodeHooksDir, vscodeHooksInstalled, vscodeInstalledInScope, vscodeRunsTokenGoatClaudeHooks, vscodeScopeFromFlags } from './bridges/vscode_install.js'
import { installCursor, isCursorInstalled, uninstallCursor } from './bridges/cursor_install.js'
import { installZed, isZedInstalled, uninstallZed } from './bridges/zed_install.js'
import { installVisualStudio, isVisualStudioInstalled, uninstallVisualStudio, visualStudioDuplicateNote, visualStudioMcpStatus, visualStudioOtherScopeHasManagedServer } from './bridges/visualstudio_install.js'
import { isJetbrainsInstalled, JETBRAINS_NOT_WIRED_MESSAGE, uninstallJetbrains } from './bridges/jetbrains_install.js'
import { takeLeftServerFiles } from './bridges/mcp_servers_json.js'
import { installNeovim, isNeovimInstalled, uninstallNeovim } from './bridges/neovim_install.js'
import { installAider, isAiderInstalled, uninstallAider } from './bridges/aider_install.js'
import { detectEcosystems } from './bridges/detect_ecosystems.js'
import { VSCODE_CLAUDE_HOOKS_RESTORED_NOTE, VSCODE_CLAUDE_HOOKS_TURNED_OFF_NOTE, VSCODE_DOUBLE_FIRE_NOTE, VSCODE_PROJECT_SCOPE_COVERAGE_NOTE, VSCODE_USER_SCOPE_MIGRATED_NOTE, VSCODE_USER_SCOPE_MULTIROOT_NOTE } from './cli_doctor_platforms.js'
import { isWorkerRunning, stopWorkerAndStraysDetailed, workerIdentityUnsettled } from './worker_lifecycle.js'
import { queryServers } from './hook_client.js'
import { installVerificationNotice } from './bridges_status.js'
import type { HarnessName } from './bridges/types.js'
import { atomicWriteText, ensureDirSync, extractErrorMessage, takeFailedRemovals } from './util.js'
import { contentHash, extractCompactFromMarker, storeCompact, skillOutputsDir } from './skill_cache.js'
import { codexConfigPath, formatBytes, grokConfigPath, kimiConfigPath, purgeDataDirectories } from './purge.js'
import { readCopilotHooksOwners } from './bridges/copilot_hooks_owners.js'
import { recordStat } from './stats.js'
import { closeAllDbs } from './db.js'
import { CLAUDE_HOOKS_UNINSTALLED_KIND } from './hook_latency.js'
import { err, formatCommandError, out } from './cli.js'
import { installEntryPath, UnquotablePathError } from './process_util.js'
import { HookCommandRewriteError } from './hook_guard.js'
import { HookSelftestError } from './hook_selftest.js'
import { formatInstallIndexResult, queueInstallIndex } from './install_index.js'
import { fencedCommand } from './hint_suggestion_guard.js'

/** Print the "how well is this bridge actually verified" caveat, if the bridge has one. Routed through {@link installVerificationNotice} rather than spelled out per branch: a caveat enumerated at nine callsites is a caveat that goes missing from the tenth, which is precisely the whitelist-drops-a-field shape that has shipped dead features from this codebase before. */
function printBridgeVerificationNotice(harness: HarnessName): void {
  const notice = installVerificationNotice(harness)
  if (notice !== null) out(notice)
}

/** One-line warning for a project-scope install whose files hold absolute paths on this machine and so must not be committed for a team: VS Code runs the hooks file for everyone who opens the repository. */
// Escaped inside this helper rather than at its call sites. Both callers pass paths built from the project root, so a repository cloned into a marker-named directory puts the marker into a note token-goat speaks in its own voice; doing it in the one place covers both callers and any later one. The guard's NEUTRALIZERS lists this function for that reason, and pins the shape below so it cannot quietly stop escaping while still exempting its callers.
function projectHooksCommitNote(pathFiles: readonly string[], hooksConfigPath?: string): string {
  const shim = hooksConfigPath === undefined ? '' : ` (${displaySafePath(path.join(path.dirname(hooksConfigPath), HOOKS_SCRIPT_FILE))} is generated with them)`
  return `Note: ${pathFiles.map((p) => displaySafePath(p)).join(', ')} ${pathFiles.length === 1 ? 'holds' : 'hold'} absolute paths to node and token-goat on this machine${shim}, so do not commit them: list them in .git/info/exclude or .gitignore.`
}

/** What install --visualstudio prints after writing: Visual Studio needs two manual switches before the agent sees anything. */
export function visualStudioManualSteps(scope: 'project' | 'user'): string[] {
  return [
    'Visual Studio runs no token-goat hooks: it gets the MCP tools and the routing guidance only (no read dedup, hints, image shrink or output folding). It needs Visual Studio 2022 17.14 or later, or Visual Studio 2026, and two steps there:',
    '  1. Tools > Options: turn on "Enable custom instructions to be loaded from .github/copilot-instructions.md files and added to requests".',
    '  2. In Copilot Chat agent mode, open the Tools picker and tick the token-goat tools: new MCP tools start disabled. If Visual Studio asks whether to trust the token-goat server, it is asking because the command or its arguments changed.',
    ...(scope === 'user' ? ['The user-level instructions file is read by Visual Studio 2026; on Visual Studio 2022, run this with -p/--project to put the guidance in the solution\'s .github/copilot-instructions.md.'] : []),
  ]
}

/** Whether an `install`/`uninstall` invocation should touch the base Claude Code integration: the `~/.claude/settings.json` (or project `.claude/settings.json`) hooks, the user's own `~/.claude/CLAUDE.md` routing block, and `~/.claude/skills/token-goat`. A bare `install`/`uninstall` with no other harness flag always means Claude Code, so it runs. Any *other* harness flag (`--vscode`, `--codex`, `--gemini`, ...) asks for that harness's own scope only -- none of them read or write anything under `~/.claude/`, confirmed by reading each bridge's install writer (e.g. `installVscode` writes only its own `mcp.json`, an instructions file, and the shared `~/.copilot/hooks` file). Wanting both is what running the command twice, or passing both flags in one invocation, is for -- not a silent side effect of asking for one. `--hermes` is the one exception: its CLI delegates to `claude -p`, which loads these same Claude Code hooks, so its branches below genuinely depend on this base having run. */
function wantsClaudeCodeBase(opts: {
  all?: boolean
  auto?: boolean
  claudecode?: boolean
  codex?: boolean
  gemini?: boolean
  qwen?: boolean
  kimi?: boolean
  pi?: boolean
  opencode?: boolean
  openclaw?: boolean
  copilot?: boolean
  grok?: boolean
  antigravity?: boolean
  vscode?: boolean
  visualstudio?: boolean
  zed?: boolean
  cursor?: boolean
  jetbrains?: boolean
  neovim?: boolean
  aider?: boolean
  detect?: boolean
  hermes?: boolean
  project?: boolean
  syncInstalled?: boolean
}): boolean {
  // `--detect` alone only lists; with `--auto` the detected hosts are installed, Claude Code among them (auto sets `claudecode` only when it is detected).
  if (opts.detect === true && opts.auto !== true) return false
  // The upgrade's sync refreshes the base only where its hooks are already wired in the scope it writes.
  if (opts.syncInstalled === true) return hasFiringHook(opts.project === true ? 'project' : 'user')
  if (opts.all === true || opts.claudecode === true) return true
  if (opts.auto === true) return false
  const otherHarnessRequested = [
    opts.codex,
    opts.gemini,
    opts.qwen,
    opts.kimi,
    opts.pi,
    opts.opencode,
    opts.openclaw,
    opts.copilot,
    opts.grok,
    opts.antigravity,
    opts.vscode,
    opts.visualstudio,
    opts.zed,
    opts.cursor,
    opts.jetbrains,
    opts.neovim,
    opts.aider,
  ].some((v) => v === true)
  return !otherHarnessRequested || opts.hermes === true
}

/** Harnesses whose config lives only under the user's home: they have no project-scope form, so a project-scope uninstall must never remove them as part of `--all`. */
const USER_ONLY_HARNESSES = ['codex', 'gemini', 'qwen', 'kimi', 'hermes', 'openclaw', 'opencode', 'grok', 'antigravity', 'zed'] as const

/** Write `pregen.json` in `dir` with the skill names: owner-only, by atomic rename. */
export function writePregenIndex(dir: string, names: readonly string[]): void {
  ensureDirSync(dir)
  const pregenData = { ts: Date.now(), names }
  atomicWriteText(path.join(dir, 'pregen.json'), JSON.stringify(pregenData, null, 2))
}

/** Stores a compact for every installed Claude skill whose SKILL.md carries a compact marker and writes `pregen.json` listing them; returns how many. This is the only writer of `pregen.json`, which `doctor --context` reads. */
export async function pregenerateSkillCompacts(): Promise<number> {
  const skillDir = path.join(claudeConfigDir(), 'skills')
  if (!fs.existsSync(skillDir)) return 0
  const entries = fs.readdirSync(skillDir, { withFileTypes: true })
  const skillNames: string[] = []
  const sessionId = getSessionId()

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillFile = path.join(skillDir, entry.name, 'SKILL.md')
    if (fs.existsSync(skillFile)) {
      const body = fs.readFileSync(skillFile, 'utf-8')
      const compact = extractCompactFromMarker(body)
      if (compact === null) continue
      const sourceSha = contentHash(body)
      await storeCompact(sessionId, entry.name, compact, sourceSha)
      skillNames.push(entry.name)
    }
  }

  if (skillNames.length > 0) writePregenIndex(skillOutputsDir(), skillNames)
  return skillNames.length
}

/** True when Hermes's hook commands are refused for these paths: prints the refusal, sets exit 1, writes nothing. */
function refuseHermesBeforeWrites(): boolean {
  try {
    assertHermesHookCommandsCarryable()
    return false
  } catch (e) {
    if (!(e instanceof UnquotablePathError || e instanceof HookCommandRewriteError)) throw e
    err(formatCommandError(`Hermes Agent was not installed: ${e.message}`))
    process.exitCode = 1
    return true
  }
}

/** The scope an uninstall names: -p/--project, --user, or neither, which means both. */
function scopeForRemoval(flags: { project?: boolean; user?: boolean }): { project?: boolean; user?: boolean } {
  if (flags.project === true) return { project: true }
  return flags.user === true ? { project: false, user: true } : {}
}

/** One host's install step: under --all or --auto a failure is recorded and the next host still runs; a named host rethrows as before. */
function hostStep(name: string, continueOnFailure: boolean, failures: string[], run: () => void): void {
  try {
    run()
  } catch (e) {
    if (!continueOnFailure) throw e
    failures.push(`${name}: ${extractErrorMessage(e)}`)
  }
}

/** Every host flag `install` registers (src/cli_cmd_integrations.ts), so `--auto` counts a lone named host as explicit; tests/cli_install_host_flags.test.ts compares it with the registered options. */
export const HOST_FLAG_KEYS = [
  'codex', 'gemini', 'qwen', 'kimi', 'pi', 'opencode', 'hermes', 'openclaw', 'copilot', 'grok', 'antigravity',
  'vscode', 'visualstudio', 'zed', 'cursor', 'jetbrains', 'neovim', 'aider',
] as const

export async function cmdInstall(opts: {
  project?: boolean
  codex?: boolean
  gemini?: boolean
  qwen?: boolean
  kimi?: boolean
  pi?: boolean
  opencode?: boolean
  hermes?: boolean
  openclaw?: boolean
  copilot?: boolean
  grok?: boolean
  antigravity?: boolean
  vscode?: boolean
  visualstudio?: boolean
  zed?: boolean
  cursor?: boolean
  jetbrains?: boolean
  neovim?: boolean
  aider?: boolean
  detect?: boolean
  auto?: boolean
  all?: boolean
  claudecode?: boolean
  local?: boolean
  user?: boolean
  /** Registers a git checkout build as the hook entry; refused without it (see assertHookEntryAllowed). */
  dev?: boolean
  /** Set by `upgrade`: the working directory is not a project the user named, so no instruction gate is written into it. */
  skipProjectGates?: boolean
  /** Commander's negation of `--no-index`: false only when the user passed it. */
  index?: boolean
  /** The upgrade's sync: the Claude Code base is refreshed only where its hooks are already wired. */
  syncInstalled?: boolean
}): Promise<void> {
  // --user is the opt-out from the one harness whose scope default is inverted (see vscodeScopeFromFlags). Passing both scope flags is a contradiction, not a precedence puzzle.
  if (opts.project === true && opts.user === true) {
    throw new Error('install takes either -p/--project or --user, not both.')
  }
  const localScope = opts.local === true || opts.project === true

  if (opts.detect === true) {
    const ecosystems = detectEcosystems({ projectRoot: process.cwd() })
    out('Detected Developer Ecosystems in current workspace:')
    for (const item of ecosystems.items) {
      const status = item.detected ? '✅ DETECTED' : '⚪ Not detected'
      out(`  ${displaySafeText(item.name)} (${displaySafeText(item.flag)}): ${status}`)
      if (item.reasons.length > 0) {
        for (const r of item.reasons) {
          out(`    • ${displaySafeText(r)}`)
        }
      }
    }
    if (ecosystems.detectedFlags.length > 0) {
      out(`\nRun \`${commandForEntry('token-goat install --auto')}\` to automatically install token-goat across all detected environments.`)
    }
    if (opts.auto !== true) return
  }
  assertHookEntryAllowed(installEntryPath(), { dev: opts.dev === true })

  if (opts.auto === true) {
    const detected = detectEcosystems({ projectRoot: process.cwd() })
    let anyDetected = false
    for (const item of detected.items) {
      if (item.detected) {
        anyDetected = true
        if (item.id === 'vscode') opts.vscode = true
        if (item.id === 'visualstudio') opts.visualstudio = true
        if (item.id === 'copilot') opts.copilot = true
        if (item.id === 'jetbrains') opts.jetbrains = true
        if (item.id === 'neovim') opts.neovim = true
        if (item.id === 'aider') opts.aider = true
        if (item.id === 'cursor') opts.cursor = true
        if (item.id === 'codex') opts.codex = true
        if (item.id === 'zed') opts.zed = true
        if (item.id === 'opencode') opts.opencode = true
        if (item.id === 'gemini') opts.gemini = true
        if (item.id === 'claudecode' || item.id === 'claude') opts.claudecode = true
      }
    }
    const hasExplicitHarness = opts.all === true || opts.claudecode === true || HOST_FLAG_KEYS.some((key) => opts[key] === true)
    if (!anyDetected && !hasExplicitHarness) {
      out('No developer ecosystems detected in current workspace.')
      return
    }
  }

  if (opts.all === true) {
    opts.vscode = true
    opts.visualstudio = true
    opts.copilot = true
    opts.jetbrains = true
    opts.neovim = true
    opts.aider = true
    opts.cursor = true
    opts.codex = true
    opts.zed = true
    opts.opencode = true
    opts.gemini = true
    opts.qwen = true
    opts.kimi = true
    opts.pi = true
    opts.openclaw = true
    opts.grok = true
    opts.antigravity = true
    opts.claudecode = true
  }
  // Imported here, not at module scope, for the same startup-cost reason cmdHook does it: relay.ts side-effect-imports every hook handler module to populate the registry toolMatcherFor (hook_registry.ts) narrows PreToolUse/PostToolUse matchers against. Without this, installHooks below narrows against whichever hook modules the CLI's static imports happen to reach for unrelated commands (neither this file nor cli.ts imports one directly: hooks_read.ts, with the image_shrink.ts and hint_stats.ts handlers it imports, arrives through hint_target.ts, and hooks_index.ts through read_commands.ts), silently dropping every other tool's hooks (Bash, Write, Edit, Glob, WebFetch, WebSearch, Agent, Skill, ...) from a fresh install, and downgrading an existing catch-all install to that same narrow set on a repeat run -- confirmed against the real built binary, which wrote "^Read$|^Grep$" for PreToolUse and "^Read$" for PostToolUse before this fix.
  await import('./relay.js')
  const scope: HookScope = opts.project === true ? 'project' : 'user'

  // Base install: the Claude Code hooks, the CLAUDE.md routing block, and the token-goat skill, per README's "What gets installed?" table -- gated behind wantsClaudeCodeBase (see its doc comment) so a scoped harness flag like --vscode never silently rewrites a Claude Code file it does not need.
  if (opts.hermes === true && refuseHermesBeforeWrites()) {
    opts.hermes = false
    // Nothing else was asked for (the base ran only for Hermes), so nothing is written at all.
    if (wantsClaudeCodeBase(opts) && opts.all !== true && opts.claudecode !== true) return
  }
  if (wantsClaudeCodeBase(opts)) {
    const result = installHooks(scope, { dev: opts.dev === true })
    // Report alreadyInstalled like every other harness branch below does. installHooks has always computed it; the base Claude Code path was the one caller that discarded it and claimed a fresh install on every run.
    out(
      result.alreadyInstalled
        ? `token-goat hooks (${scope}) already up to date → ${displaySafePath(result.settingsPath)}`
        : `Installed token-goat hooks (${scope}) → ${displaySafePath(result.settingsPath)}`,
    )

    const claudeMdResult = installClaudeMd(scope)
    out(
      claudeMdResult.alreadyInstalled
        ? `CLAUDE.md block already up to date → ${displaySafePath(claudeMdResult.path)}`
        : `Updated CLAUDE.md → ${displaySafePath(claudeMdResult.path)}`,
    )

    // A block relocated into some other markdown file is invisible to install/uninstall, so the write above just created a second copy. Say so rather than leaving a silent duplicate.
    for (const stray of scope === 'user' ? findStrayClaudeMdBlocks() : []) {
      out(`WARNING: stray token-goat block in ${stray} — not managed by install/uninstall; delete it to avoid duplicate, stale guidance.`)
    }

    const skillResult = installSkill(scope)
    out(
      skillResult.alreadyInstalled
        ? `token-goat skill already up to date → ${displaySafePath(skillResult.path)}`
        : `Installed token-goat skill → ${displaySafePath(skillResult.path)}`,
    )
  }

  const failures: string[] = []
  const continueAcrossHosts = opts.all === true || opts.auto === true
  if (opts.codex === true) {
    hostStep('codex', continueAcrossHosts, failures, () => {
      try {
        const codexResult = installCodex()
        if (codexResult.alreadyInstalled) {
          out(`Codex CLI integration already installed → ${displaySafePath(codexResult.configPath)}`)
        } else {
          out(`Installed token-goat Codex CLI integration → ${displaySafePath(codexResult.configPath)}, ${displaySafePath(codexResult.agentsPath)}`)
        }
        if (codexResult.agentsOverridePath !== null) {
          out(`Codex reads ${displaySafePath(codexResult.agentsOverridePath)} in place of AGENTS.md, so the token-goat guidance in AGENTS.md will not be read until that file is gone.`)
        }
        printBridgeVerificationNotice('codex')
      } catch (e) {
        if (!(e instanceof UnquotablePathError)) throw e
        err(formatCommandError(`Codex CLI integration was not installed: ${e.message}`))
        process.exitCode = 1
      }
    })
  }

  // --gemini is additive, exactly like --codex above.
  if (opts.gemini === true) {
    hostStep('gemini', continueAcrossHosts, failures, () => {
      try {
        const geminiResult = installGemini()
        if (geminiResult.alreadyInstalled) {
          out(`Gemini CLI integration already installed → ${displaySafePath(geminiResult.settingsPath)}`)
        } else {
          out(`Installed token-goat Gemini CLI integration → ${displaySafePath(geminiResult.settingsPath)}`)
        }
        printBridgeVerificationNotice('gemini')
      } catch (e) {
        if (!(e instanceof UnquotablePathError)) throw e
        err(formatCommandError(`Gemini CLI integration was not installed: ${e.message}`))
        process.exitCode = 1
      }
    })
  }

  // --qwen is additive, exactly like --gemini above.
  if (opts.qwen === true) {
    hostStep('qwen', continueAcrossHosts, failures, () => {
      try {
        const qwenResult = installQwen()
        if (qwenResult.alreadyInstalled) {
          out(`Qwen Code integration already installed → ${displaySafePath(qwenResult.settingsPath)}`)
        } else {
          out(`Installed token-goat Qwen Code integration → ${displaySafePath(qwenResult.settingsPath)}`)
        }
        printBridgeVerificationNotice('qwen')
      } catch (e) {
        if (!(e instanceof UnquotablePathError)) throw e
        err(formatCommandError(`Qwen Code integration was not installed: ${e.message}`))
        process.exitCode = 1
      }
    })
  }

  // --kimi is additive, exactly like --qwen above.
  if (opts.kimi === true) {
    hostStep('kimi', continueAcrossHosts, failures, () => {
      let kimiResult: ReturnType<typeof installKimi> | undefined
      try {
        kimiResult = installKimi()
      } catch (e) {
        if (!(e instanceof HookCommandRewriteError || e instanceof HookSelftestError || e instanceof UnquotablePathError)) throw e
        // A refusal (a cmd.exe-rewritten path, an unquotable path, hooks failing their probe) stops this host alone: exit 1.
        err(formatCommandError(`Kimi Code was not installed: ${e.message}`))
        process.exitCode = 1
      }
      if (kimiResult?.alreadyInstalled === true) {
        out(`Kimi Code integration already installed → ${displaySafePath(kimiResult.configPath)}`)
      } else if (kimiResult !== undefined) {
        out(`Installed token-goat Kimi Code integration → ${displaySafePath(kimiResult.configPath)}, ${displaySafePath(kimiResult.hookScriptPath)}, ${displaySafePath(kimiResult.agentsPath)}, ${displaySafePath(kimiResult.skillPath)}`)
      }
      if (kimiResult !== undefined) printBridgeVerificationNotice('kimi')
    })
  }

  // --pi is additive on both install and uninstall, exactly like --codex. --local and -p/--project both select the project-local scope for --pi and --copilot; passed without either of those flags they are ignored.
  if (opts.pi === true) {
    hostStep('pi', continueAcrossHosts, failures, () => {
      const piResult = installPi({ local: opts.local === true || opts.project === true })
      if (piResult.alreadyInstalled) {
        out(`pi extension already installed → ${displaySafePath(piResult.extensionPath)}`)
      } else {
        out(`Installed token-goat pi extension → ${displaySafePath(piResult.extensionPath)}`)
      }
      printBridgeVerificationNotice('pi')
    })
  }

  // --openclaw is additive, exactly like --codex above.
  if (opts.openclaw === true) {
    hostStep('openclaw', continueAcrossHosts, failures, () => {
      const openclawResult = installOpenclaw()
      if (openclawResult.alreadyInstalled) {
        out(`OpenClaw integration already installed → ${displaySafePath(openclawResult.configPath)}`)
      } else {
        out(`Installed token-goat OpenClaw integration → ${displaySafePath(openclawResult.configPath)}, ${displaySafePath(openclawResult.pluginPath)}`)
      }
      for (const notice of openclawResult.notices) out(notice)
      printBridgeVerificationNotice('openclaw')
    })
  }

  // --copilot is additive, exactly like --codex above.
  if (opts.copilot === true) {
    hostStep('copilot', continueAcrossHosts, failures, () => {
      try {
        const copilotResult = installCopilotCli({ local: opts.local === true || opts.project === true })
        if (copilotResult.alreadyInstalled) {
          out(`Copilot CLI integration already installed → ${displaySafePath(copilotResult.configPath)}`)
        } else {
          out(`Installed token-goat Copilot CLI integration → ${[copilotResult.configPath, copilotResult.scriptPath, copilotResult.instructionsPath, ...(copilotResult.mcpConfigPath !== undefined ? [copilotResult.mcpConfigPath] : [])].join(', ')}`)
        }
        if (localScope) out(projectHooksCommitNote([copilotResult.configPath], copilotResult.configPath))
        printBridgeVerificationNotice('copilot_cli')
      } catch (e) {
        if (!(e instanceof UnquotablePathError)) throw e
        err(formatCommandError(`Copilot CLI integration was not installed: ${e.message}`))
        process.exitCode = 1
      }
    })
  }

  // --opencode is additive, exactly like --pi above.
  if (opts.opencode === true) {
    hostStep('opencode', continueAcrossHosts, failures, () => {
      const opencodeResult = installOpencode()
      if (opencodeResult.alreadyInstalled) {
        out(`opencode plugin already installed → ${displaySafePath(opencodeResult.pluginPath)}`)
      } else {
        out(`Installed token-goat opencode plugin → ${displaySafePath(opencodeResult.pluginPath)}`)
      }
      printBridgeVerificationNotice('opencode')
    })
  }

  // --grok is additive, exactly like --codex above.
  if (opts.grok === true) {
    hostStep('grok', continueAcrossHosts, failures, () => {
      try {
        const grokResult = installGrok()
        if (grokResult.alreadyInstalled) {
          out(`Grok CLI integration already installed → ${displaySafePath(grokResult.configPath)}`)
        } else {
          out(`Installed token-goat Grok CLI integration → ${displaySafePath(grokResult.configPath)}, ${displaySafePath(grokResult.hookScriptPath)}`)
        }
        printBridgeVerificationNotice('grok')
      } catch (e) {
        if (!(e instanceof UnquotablePathError || e instanceof HookCommandRewriteError)) throw e
        err(formatCommandError(`Grok CLI integration was not installed: ${e.message}`))
        process.exitCode = 1
      }
    })
  }

  // --antigravity is additive, exactly like --grok above.
  if (opts.antigravity === true) {
    hostStep('antigravity', continueAcrossHosts, failures, () => {
      try {
        const antigravityResult = installAntigravity()
        if (antigravityResult.alreadyInstalled) {
          out(`Antigravity CLI integration already installed → ${antigravityResult.pluginDir}`)
        } else {
          out(`Installed token-goat Antigravity CLI integration → ${antigravityResult.pluginDir}`)
        }
        printBridgeVerificationNotice('antigravity')
      } catch (e) {
        if (!(e instanceof UnquotablePathError)) throw e
        err(formatCommandError(`Antigravity CLI integration was not installed: ${e.message}`))
        process.exitCode = 1
      }
    })
  }

  if (opts.vscode === true) {
    hostStep('vscode', continueAcrossHosts, failures, () => {
      const vscodeResult = installVscode(vscodeScopeFromFlags(opts))
      if (vscodeResult.migratedFromUserScope) out(commandsForEntry(VSCODE_USER_SCOPE_MIGRATED_NOTE))
      out(
        vscodeResult.alreadyInstalled
          ? `VS Code MCP integration (${vscodeResult.scope} scope) already installed → ${displaySafePath(vscodeResult.mcpPath)}`
          : `Installed token-goat VS Code MCP integration and agent hooks (${vscodeResult.scope} scope) → ${displaySafePath(vscodeResult.mcpPath)}, ${displaySafePath(vscodeResult.hooksConfigPath)}, ${displaySafePath(vscodeResult.instructionsPath)}`,
      )
      if (vscodeResult.scope === 'project') {
        out(projectHooksCommitNote([vscodeResult.mcpPath, vscodeResult.hooksConfigPath], vscodeResult.hooksConfigPath))
        out(commandsForEntry(VSCODE_PROJECT_SCOPE_COVERAGE_NOTE))
      } else {
        out(commandsForEntry(VSCODE_USER_SCOPE_MULTIROOT_NOTE))
      }
      if (vscodeResult.restoredClaudeHooks) out(VSCODE_CLAUDE_HOOKS_RESTORED_NOTE)
      if (vscodeResult.disabledClaudeHooks) {
        out(VSCODE_CLAUDE_HOOKS_TURNED_OFF_NOTE)
      } else if (vscodeRunsTokenGoatClaudeHooks()) {
        out(VSCODE_DOUBLE_FIRE_NOTE)
      }
    })
  }

  if (opts.visualstudio === true) {
    hostStep('visualstudio', continueAcrossHosts, failures, () => {
      const vsResult = installVisualStudio({ project: opts.project === true })
      out(
        vsResult.alreadyInstalled
          ? `Visual Studio MCP integration (${vsResult.scope} scope) already installed → ${displaySafePath(vsResult.mcpPath)}`
          : `Installed token-goat Visual Studio MCP integration (${vsResult.scope} scope) → ${displaySafePath(vsResult.mcpPath)}, ${displaySafePath(vsResult.instructionsPath)}`,
      )
      if (vsResult.scope === 'project') out(projectHooksCommitNote([vsResult.mcpPath]))
      for (const line of visualStudioManualSteps(vsResult.scope)) out(line)
    })
  }

  // --zed is additive and user-scope only: Zed's context_servers has no documented project-local equivalent to VS Code's .vscode/mcp.json, so -p/--project has no effect here.
  if (opts.zed === true) {
    hostStep('zed', continueAcrossHosts, failures, () => {
      const zedResult = installZed()
      out(
        zedResult.alreadyInstalled
          ? `Zed MCP context-server integration already installed → ${displaySafePath(zedResult.settingsPath)}`
          : `Installed token-goat Zed MCP context-server integration → ${displaySafePath(zedResult.settingsPath)}, ${displaySafePath(zedResult.shimPath)}`,
      )
    })
  }

  // Cursor imports Claude Code's hooks from ~/.claude/settings.json by default (confirmed against the installed 3.19.7 bundle), so token-goat never writes ~/.cursor/hooks.json -- see src/bridges/cursor_install.ts's header. This registers the MCP server only.
  if (opts.cursor === true) {
    hostStep('cursor', continueAcrossHosts, failures, () => {
      const cursorResult = installCursor({ project: opts.project === true })
      out(
        cursorResult.alreadyInstalled
          ? `Cursor MCP integration (${cursorResult.scope} scope) already installed → ${displaySafePath(cursorResult.mcpPath)}`
          : `Installed token-goat Cursor MCP integration (${cursorResult.scope} scope) → ${displaySafePath(cursorResult.mcpPath)}. Cursor runs no token-goat hooks written by this installer: if you have also run ${fencedCommand(commandForEntry('token-goat install'))} for Claude Code, Cursor already imports those hooks automatically from ~/.claude/settings.json.`,
      )
      if (cursorResult.scope === 'project') out(projectHooksCommitNote([cursorResult.mcpPath]))
    })
  }

  if (opts.jetbrains === true) {
    out(JETBRAINS_NOT_WIRED_MESSAGE)
  }

  if (opts.neovim === true) {
    hostStep('neovim', continueAcrossHosts, failures, () => {
      const nvimResult = installNeovim({ project: opts.project === true })
      out(
        nvimResult.alreadyInstalled
          ? `Neovim Lua integration (${nvimResult.scope} scope) already installed → ${displaySafePath(nvimResult.configPath)}`
          : `Installed token-goat Neovim Lua integration (${nvimResult.scope} scope) → ${displaySafePath(nvimResult.configPath)}`,
      )
      if (nvimResult.note !== undefined) out(nvimResult.note)
    })
  }

  if (opts.aider === true) {
    hostStep('aider', continueAcrossHosts, failures, () => {
      const aiderResult = installAider({ project: opts.project === true })
      out(
        aiderResult.alreadyInstalled
          ? `Aider coding conventions (${aiderResult.scope} scope) already installed → ${displaySafePath(aiderResult.conventionsPath)}`
          : `Installed token-goat Aider coding conventions (${aiderResult.scope} scope) → ${displaySafePath(aiderResult.conventionsPath)}`,
      )
      for (const notice of aiderResult.notices) out(notice)
    })
  }

  // Visual Studio reads the solution's .mcp.json and .vscode/mcp.json both, so project-scope installs for the two hosts overlap there. --vscode is project scope unless --user says otherwise, so it reaches this overlap without -p now; --visualstudio still needs -p.
  if (((opts.vscode === true && opts.user !== true) || (opts.visualstudio === true && opts.project === true))) {
    const duplicateNote = visualStudioDuplicateNote()
    if (duplicateNote !== null) out(duplicateNote)
  }

  // --hermes is additive on top of the Claude Code base install above: Hermes reads its own config.yaml, so its hook entries, shim and plugin are written here. A refused or unparseable config.yaml stops Hermes alone, with the snippet to paste, and writes nothing.
  if (opts.hermes === true) {
    hostStep('hermes', continueAcrossHosts, failures, () => {
      let hermesResult: ReturnType<typeof installHermes> | undefined
      try {
        hermesResult = installHermes()
      } catch (e) {
        if (!(e instanceof HermesConfigRefusedError || e instanceof HermesConfigParseError || e instanceof UnquotablePathError || e instanceof HookCommandRewriteError)) throw e
        err(formatCommandError(`Hermes Agent was not installed: ${e.message}`))
        if (e instanceof HermesConfigRefusedError) err(`Add these entries to the config by hand, then run install --hermes again:\n${e.snippet}`)
        process.exitCode = 1
      }
      if (hermesResult?.alreadyInstalled === true) {
        out(`Hermes Agent integration already installed → ${displaySafePath(hermesResult.configPath)}`)
      } else if (hermesResult !== undefined) {
        out(`Installed token-goat Hermes Agent integration → ${displaySafePath(hermesResult.configPath)}, ${displaySafePath(hermesResult.shimPath)}, ${displaySafePath(hermesResult.pluginDir)}`)
      }
      if (hermesResult !== undefined) printBridgeVerificationNotice('hermes')
    })
  }

  // Pre-generate compacts for all installed skills.
  try {
    const pregenerated = await pregenerateSkillCompacts()
    if (pregenerated > 0) out(`Pre-generated ${pregenerated} skill compacts.`)
  } catch {
    // fail-soft: install succeeded even if pre-gen fails
  }

  // Auto-refresh stale hooks and missing instruction gates across all already-installed harnesses
  if (wantsClaudeCodeBase(opts)) {
    try {
      const { repairHarnessHooks } = await import('./cli_doctor_hooks.js')
      const { repairInstructionGates } = await import('./cli_doctor_guidance.js')
      const hookRepair = repairHarnessHooks(process.cwd(), { dev: opts.dev === true, upgrade: opts.syncInstalled === true })
      for (const r of hookRepair.repairs) out(`  • Re-established hook: ${r}`)
      for (const r of hookRepair.errors) err(formatCommandError(r))
      for (const r of hookRepair.notices) out(`  • ${r}`)
      if (opts.skipProjectGates !== true) {
        const gateRepair = repairInstructionGates(process.cwd())
        for (const r of gateRepair.repairs) out(`  • Refreshed instruction gate: ${r}`)
        for (const r of gateRepair.errors) err(formatCommandError(r))
      }
    } catch (e) {
      // Non-fatal: base installation already succeeded, but the refusal is still printed
      err(formatCommandError(e))
    }
  }

  // Last, so every harness above is wired before the worker starts spending CPU on a parse. queueInstallIndex never throws.
  const indexLine = formatInstallIndexResult(queueInstallIndex(process.cwd(), { enabled: opts.index }))
  if (indexLine !== null) out(indexLine)
  if (failures.length > 0) {
    err(formatCommandError(`${failures.length} host${failures.length === 1 ? '' : 's'} failed to install: ${failures.join('; ')}`))
    process.exitCode = 1
  }
}

// Backs the VS Code extension's ensureDecoderSetup check -- shelled out to rather than reimplemented in the extension, so the extension and installVscode share one path resolver (vscodeDecoderConfigured) and can never drift on where mcp.json lives or what key name it looks for. --project checks the workspace `.vscode/mcp.json` too (via process.cwd(), set by --cwd above), matching install/uninstall's --project convention. --visualstudio answers the same question for the Visual Studio `.mcp.json` files.
export function cmdMcpStatus(opts: { vscode?: boolean; visualstudio?: boolean; project?: boolean }): void {
  if ((opts.vscode === true) === (opts.visualstudio === true)) {
    throw new Error('mcp-status needs exactly one of --vscode or --visualstudio')
  }
  const scope = opts.project === true ? { projectRoot: process.cwd() } : {}
  out(displaySafeJson(opts.vscode === true ? vscodeDecoderConfigured(scope) : visualStudioMcpStatus(scope), 0))
}

export async function cmdUninstall(opts: {
  project?: boolean
  codex?: boolean
  gemini?: boolean
  qwen?: boolean
  kimi?: boolean
  pi?: boolean
  opencode?: boolean
  hermes?: boolean
  openclaw?: boolean
  copilot?: boolean
  grok?: boolean
  antigravity?: boolean
  vscode?: boolean
  visualstudio?: boolean
  zed?: boolean
  cursor?: boolean
  jetbrains?: boolean
  neovim?: boolean
  aider?: boolean
  all?: boolean
  claudecode?: boolean
  local?: boolean
  user?: boolean
  purge?: boolean
}): Promise<void> {
  if (opts.project === true && opts.user === true) {
    throw new Error('uninstall takes either -p/--project or --user, not both.')
  }
  const localScope = opts.local === true || opts.project === true
  // A project-scope uninstall touches project files only. `--all` therefore leaves the user-only harnesses (and the user CLAUDE.md block and skill below) alone, and one NOTE names what it skipped; an explicit flag such as `--codex` is still honoured.
  const skippedUserOnly: string[] = []
  if (opts.all === true) {
    for (const key of USER_ONLY_HARNESSES) {
      // Hermes is named in the NOTE only when it is installed, so a machine without it sees the same NOTE as before the Hermes host existed.
      if (opts.project === true && opts[key] !== true) {
        if (key !== 'hermes' || isHermesInstalled()) skippedUserOnly.push(key)
      } else opts[key] = true
    }
    opts.pi = true
    opts.copilot = true
    opts.vscode = true
    opts.visualstudio = true
    opts.cursor = true
    opts.jetbrains = true
    opts.neovim = true
    opts.aider = true
    opts.claudecode = true
  }
  const scope: HookScope = opts.project === true ? 'project' : 'user'
  let removalFailed = false

  // Base uninstall, mirroring the base install's wantsClaudeCodeBase gate: strip the Claude Code hooks, the CLAUDE.md block, and the skill directory only when this invocation actually means Claude Code (bare uninstall, or --hermes, which shares its hook entries). A scoped `uninstall --vscode` must not also silently strip the caller's Claude Code integration.
  if (wantsClaudeCodeBase(opts)) {
    const removed = uninstallHooks(scope)
    out(removed ? `Removed token-goat hooks (${scope}).` : `No token-goat hooks to remove (${scope}).`)
    // Tells doctor's Claude Code hooks check this removal was asked for, so it does not report the hooks as lost.
    if (removed) recordStat(CLAUDE_HOOKS_UNINSTALLED_KIND)
    // Hooks moved to another settings file keep running the shim, so each file is named and left alone.
    for (const file of claudeSettingsStillWiringHooks(scope)) {
      out(`NOTE: ${displaySafeText(file)} still holds a token-goat hook, so it was left as it is. Delete that hook by hand if you no longer want it.`)
    }

    // A project-scope uninstall removes the project's own CLAUDE.md block and skill (what a project-scope install wrote) and never reaches the user's.
    const claudeMdRemoved = uninstallClaudeMd(scope)
    out(claudeMdRemoved ? 'Removed token-goat block from CLAUDE.md.' : 'No token-goat block in CLAUDE.md to remove.')

    // Strays live in files token-goat doesn't own, so uninstall reports them rather than deleting: silently editing a user's own markdown is worse than leaving a line behind.
    for (const stray of scope === 'user' ? findStrayClaudeMdBlocks() : []) {
      out(`NOTE: a token-goat block remains in ${stray} — outside CLAUDE.md, so it was not removed. Delete it manually if unwanted.`)
    }

    const skillRemoved = uninstallSkill(scope)
    out(skillRemoved ? 'Removed token-goat skill.' : 'No token-goat skill to remove.')
    // Drain the base part's undeletable files here, or the first host below would take them as its own failure.
    if (takeFailedRemovals().length > 0) {
      err(formatCommandError('Could not remove all of the token-goat Claude Code integration.'))
      removalFailed = true
    }
  }

  // --codex/--gemini/--pi/--openclaw/--copilot/--opencode are each additive on both install and uninstall (README: "Add --codex ... to also strip those integrations"), so they run on top of the base uninstall above rather than replacing it. --local or -p/--project (pi, copilot) narrows removal to the project-local scope only; without it, the uninstaller cleans up wherever the integration actually is (global and/or local) instead of requiring the caller to remember which scope it was originally installed with.
  const removals: Array<{ flag: boolean; run: () => boolean; label: string; failure?: 'report' }> = [
    { flag: opts.codex === true, run: uninstallCodex, label: 'Codex CLI integration' },
    { flag: opts.gemini === true, run: uninstallGemini, label: 'Gemini CLI integration' },
    { flag: opts.qwen === true, run: uninstallQwen, label: 'Qwen Code integration' },
    { flag: opts.kimi === true, run: uninstallKimi, label: 'Kimi Code integration' },
    { flag: opts.hermes === true, run: uninstallHermes, label: 'Hermes Agent integration', failure: 'report' },
    { flag: opts.pi === true, run: () => (localScope ? uninstallPi({ local: true }) : uninstallPi()), label: 'pi extension' },
    { flag: opts.openclaw === true, run: uninstallOpenclaw, label: 'OpenClaw integration', failure: 'report' },
    { flag: opts.copilot === true, run: () => (localScope ? uninstallCopilotCli({ local: true }) : uninstallCopilotCli()), label: 'Copilot CLI integration' },
    { flag: opts.opencode === true, run: uninstallOpencode, label: 'opencode plugin' },
    { flag: opts.grok === true, run: uninstallGrok, label: 'Grok CLI integration', failure: 'report' },
    { flag: opts.antigravity === true, run: uninstallAntigravity, label: 'Antigravity CLI integration' },
    { flag: opts.vscode === true, run: () => uninstallVscode(vscodeScopeFromFlags(opts)), label: 'VS Code MCP integration' },
    { flag: opts.visualstudio === true, run: () => uninstallVisualStudio({ project: opts.project === true }), label: 'Visual Studio MCP integration' },
    { flag: opts.zed === true, run: uninstallZed, label: 'Zed MCP context-server integration' },
    { flag: opts.cursor === true, run: () => uninstallCursor(scopeForRemoval(opts)), label: 'Cursor MCP integration' },
    { flag: opts.jetbrains === true, run: () => uninstallJetbrains({ project: opts.project === true }), label: 'JetBrains MCP integration', failure: 'report' },
    { flag: opts.neovim === true, run: () => uninstallNeovim({ project: opts.project === true }), label: 'Neovim Lua integration', failure: 'report' },
    { flag: opts.aider === true, run: () => uninstallAider(scopeForRemoval(opts)), label: 'Aider coding conventions' },
  ]
  // Hermes, OpenClaw, Grok, JetBrains and Neovim are reported, not aborted: a refused rewrite must not stop the rest of the uninstall. Other removals still throw.
  takeLeftServerFiles()
  const namedLeftFiles = new Set<string>()
  for (const removal of removals) {
    if (!removal.flag) continue
    let removed = false
    let refused: string | undefined
    try {
      removed = removal.run()
    } catch (error) {
      if (removal.failure !== 'report') throw error
      refused = `Could not remove the token-goat ${removal.label}: ${displaySafeText(error instanceof Error ? error.message : String(error))}`
    }
    // removeFileInScope names an undeletable file on stderr and records it, so a success line for this host would be false.
    const leftBehind = takeFailedRemovals().length > 0
    if (refused !== undefined || leftBehind) {
      err(formatCommandError(refused ?? `Could not remove all of the token-goat ${removal.label}.`))
      removalFailed = true
    } else {
      // An MCP entry the user edited is not ours to delete, so it is named rather than reported as absent.
      const left = takeLeftServerFiles()
      const leftFiles = left.filter((file) => !namedLeftFiles.has(file))
      if (left.length > 0) {
        if (removed) out(`Removed the rest of the token-goat ${removal.label}, but not its edited MCP entry.`)
      } else out(removed ? `Removed token-goat ${removal.label}.` : `No token-goat ${removal.label} to remove.`)
      for (const file of leftFiles) {
        namedLeftFiles.add(file)
        out(`NOTE: ${displaySafeText(file)} holds a token-goat entry that was edited, so it was left as it is. Delete that entry by hand if you no longer want it.`)
      }
    }
  }
  if (removalFailed) process.exitCode = 1
  // Only a user-scope install turns chat.useClaudeHooks off, so it comes back once no user-scope VS Code hooks are left to duplicate; a project-scope uninstall with the user-scope hooks still in place keeps it off.
  if (opts.vscode === true && !vscodeHooksInstalled()) {
    if (restoreVscodeClaudeHooks()) out(VSCODE_CLAUDE_HOOKS_RESTORED_NOTE)
    else {
      // A file that cannot be read keeps the record, so the uninstall says what is left and fails until it is run again.
      const blockedSettings = vscodeClaudeHooksRestoreBlocked()
      if (blockedSettings !== undefined) {
        out(`NOTE: ${displaySafeText(blockedSettings)} could not be read, so chat.useClaudeHooks was left as it is. Fix that file and run ${fencedCommand('token-goat uninstall --vscode')} again to turn it back on.`)
        process.exitCode = 1
      }
    }
  }
  if (skippedUserOnly.length > 0) {
    out(`NOTE: ${skippedUserOnly.map((key) => `--${key}`).join(', ')} are user-scope only and were not touched by this project-scope uninstall. Run ${fencedCommand('token-goat uninstall')} with those flags (without --project) to remove them.`)
  }

  // An integration whose flag was not passed is left wired and, before this, was left silent: a plain `token-goat uninstall` printed three "Removed" lines while a Codex or Copilot hook still pointed at the binary about to be deleted. That is the offboarding case, and a Copilot preToolUse hook whose target is gone fails closed on every call. So each one that is still present is named here with the exact command that removes it, following the same report-rather-than-delete rule the stray CLAUDE.md blocks above already use: uninstall does not silently undo an integration the caller did not ask about.
  for (const leftover of leftoverIntegrations(opts)) {
    if (skippedUserOnly.includes(leftover.flag.slice(2))) continue
    out(`NOTE: the token-goat ${leftover.label} is still installed.${leftover.detail === undefined ? '' : ` ${displaySafeText(leftover.detail)}`} Run ${fencedCommand('token-goat uninstall ' + leftover.flag)} to remove it.`)
  }

  // Cross-scope warning, mirroring installVscode's cross-scope guard (see otherScopeHasManagedServer): uninstall only ever touches the requested scope's mcp.json, so a server registered in the OTHER scope survives silently -- e.g. a project-scope install from before the project->user default flip, uninstalled with a bare `token-goat uninstall --vscode` (which now defaults to user scope). Warn rather than refuse: uninstall is best-effort cleanup (it already reports-not-deletes stray CLAUDE.md blocks above), and refusing here would block a caller who legitimately only wants to strip the requested scope.
  if (opts.vscode === true && otherScopeHasManagedServer(vscodeScopeFromFlags(opts))) {
    const otherScope = opts.user === true ? 'project' : 'user'
    out(`NOTE: token-goat is still registered in VS Code ${otherScope} scope. Run ${fencedCommand('token-goat uninstall --vscode' + (otherScope === 'user' ? ' --user' : ''))} to remove it too.`)
  }

  if (opts.visualstudio === true && visualStudioOtherScopeHasManagedServer({ project: opts.project === true })) {
    const otherScope = opts.project === true ? 'user' : 'project'
    out(`NOTE: token-goat is still registered in Visual Studio ${otherScope} scope. Run ${fencedCommand('token-goat uninstall --visualstudio' + (otherScope === 'project' ? ' --project' : ''))} to remove it too.`)
  }

  // A clean purge keeps an exit code a failed removal above already set; only a purge that itself failed overwrites it.
  if (opts.purge === true) {
    const purgeExit = await runPurge()
    if (purgeExit !== 0) process.exitCode = purgeExit
  }
  // Each undeletable file was already named on stderr when it failed; the exit code is what tells a script the uninstall left something behind.
  if (takeFailedRemovals().length > 0) process.exitCode = 1
}

/** An integration still on disk whose removal flag the caller did not pass, so uninstall can name it rather than leave it wired in silence. */
interface LeftoverIntegration {
  flag: string
  label: string
  /** A sentence naming a file that stays because of this integration. */
  detail?: string
}

/** The text of `file`, or '' when it is missing or unreadable: a detector that cannot read a file cannot claim anything is in it. */
function textOf(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** A token-goat hook command in a JSON settings file, edited or not: the entry script's name, then `hook <event>`. Someone else's hook does not name token-goat. */
const OWN_HOOK_LINE = /token-goat[^\r\n]*\bhook\s+[a-z_]+/

/** Whether any hook, shim or block of token-goat is in the host's files, current or not. `leftoverIntegrations` asks this rather than "is every hook current", because one edited or missing hook leaves the others running. */
const footprint = {
  codex: (): boolean =>
    fs.existsSync(codexHookScriptPath()) || /token-goat codex hooks|token-goat-shim/.test(textOf(codexConfigPath())) || textOf(codexAgentsPath()).includes('<!-- token-goat-codex-begin -->'),
  gemini: (): boolean => OWN_HOOK_LINE.test(textOf(geminiSettingsPath())),
  qwen: (): boolean => OWN_HOOK_LINE.test(textOf(qwenSettingsPath())),
  kimi: (): boolean =>
    fs.existsSync(kimiHookScriptPath()) || /token-goat-kimi-hooks-begin|token-goat-shim/.test(textOf(kimiConfigPath())) || textOf(kimiAgentsPath()).includes(KIMI_GUIDANCE_BEGIN),
  openclaw: (): boolean => fs.existsSync(openclawPluginPath()) || /"token-goat"/.test(textOf(openclawConfigPath())),
  copilot: (opts: { local?: boolean }): boolean =>
    readCopilotHooksOwners(copilotCliHooksDir(opts)).has('copilot') || textOf(copilotCliInstructionsPath(opts)).includes(COPILOT_INSTRUCTIONS_BEGIN),
  grok: (): boolean => fs.existsSync(grokConfigPath()) || fs.existsSync(grokHookScriptPath()),
}

/** Detects, never removes. Each entry pairs the flag that was not passed with a detector that reads the harness's own config, so a caller who only ever installed the Claude Code hooks sees nothing. */
export function leftoverIntegrations(opts: {
  codex?: boolean
  gemini?: boolean
  qwen?: boolean
  kimi?: boolean
  hermes?: boolean
  pi?: boolean
  openclaw?: boolean
  copilot?: boolean
  opencode?: boolean
  grok?: boolean
  antigravity?: boolean
  vscode?: boolean
  visualstudio?: boolean
  zed?: boolean
  cursor?: boolean
  jetbrains?: boolean
  neovim?: boolean
  aider?: boolean
}): LeftoverIntegration[] {
  const vscodeDetail = (scope: { project: boolean }) => (): string | undefined =>
    vscodeHooksInstalled(scope) ? `It keeps the shared hooks file ${copilotHooksFilePaths(vscodeHooksDir(scope))[0]} for VS Code.` : undefined
  const candidates: Array<{ skipped: boolean; present: () => boolean; flag: string; label: string; detail?: () => string | undefined }> = [
    {
      skipped: opts.vscode !== true,
      present: () => vscodeInstalledInScope({ project: true }),
      flag: '--vscode',
      label: 'VS Code integration (project scope)',
      detail: vscodeDetail({ project: true }),
    },
    {
      skipped: opts.vscode !== true,
      present: () => vscodeInstalledInScope({ project: false }),
      flag: '--vscode --user',
      label: 'VS Code integration (user scope)',
      detail: vscodeDetail({ project: false }),
    },
    { skipped: opts.codex !== true, present: () => isCodexInstalled() || footprint.codex(), flag: '--codex', label: 'Codex CLI integration' },
    { skipped: opts.gemini !== true, present: () => isGeminiInstalled() || footprint.gemini(), flag: '--gemini', label: 'Gemini CLI integration' },
    { skipped: opts.qwen !== true, present: () => isQwenInstalled() || footprint.qwen(), flag: '--qwen', label: 'Qwen Code integration' },
    { skipped: opts.kimi !== true, present: () => isKimiInstalled() || footprint.kimi(), flag: '--kimi', label: 'Kimi Code integration' },
    { skipped: opts.hermes !== true, present: isHermesInstalled, flag: '--hermes', label: 'Hermes Agent integration' },
    { skipped: opts.pi !== true, present: () => isPiInstalled() || isPiInstalled({ local: true }), flag: '--pi', label: 'pi extension' },
    { skipped: opts.openclaw !== true, present: () => isOpenclawInstalled() || footprint.openclaw(), flag: '--openclaw', label: 'OpenClaw integration' },
    {
      skipped: opts.copilot !== true,
      present: () => isCopilotCliInstalled() || isCopilotCliInstalled({ local: true }) || footprint.copilot({}) || footprint.copilot({ local: true }),
      flag: '--copilot',
      label: 'Copilot CLI integration',
    },
    { skipped: opts.opencode !== true, present: isOpencodeInstalled, flag: '--opencode', label: 'opencode plugin' },
    { skipped: opts.grok !== true, present: () => isGrokInstalled() || footprint.grok(), flag: '--grok', label: 'Grok CLI integration' },
    { skipped: opts.antigravity !== true, present: isAntigravityInstalled, flag: '--antigravity', label: 'Antigravity CLI integration' },
    {
      skipped: opts.visualstudio !== true,
      present: () => isVisualStudioInstalled() || isVisualStudioInstalled({ project: true }),
      flag: '--visualstudio',
      label: 'Visual Studio MCP integration',
    },
    { skipped: opts.zed !== true, present: isZedInstalled, flag: '--zed', label: 'Zed MCP context-server integration' },
    {
      skipped: opts.cursor !== true,
      present: () => isCursorInstalled() || isCursorInstalled({ project: true }),
      flag: '--cursor',
      label: 'Cursor MCP integration',
    },
    {
      skipped: opts.jetbrains !== true,
      present: () => isJetbrainsInstalled() || isJetbrainsInstalled({ project: true }),
      flag: '--jetbrains',
      label: 'JetBrains MCP integration',
    },
    {
      skipped: opts.neovim !== true,
      present: () => isNeovimInstalled() || isNeovimInstalled({ project: true }),
      flag: '--neovim',
      label: 'Neovim Lua integration',
    },
    {
      skipped: opts.aider !== true,
      present: () => isAiderInstalled() || isAiderInstalled({ project: true }),
      flag: '--aider',
      label: 'Aider coding conventions',
    },
  ]
  const found: LeftoverIntegration[] = []
  for (const candidate of candidates) {
    if (!candidate.skipped) continue
    // A detector reads someone else's config file; a malformed one must not abort the uninstall.
    try {
      if (candidate.present()) found.push({ flag: candidate.flag, label: candidate.label, ...(candidate.detail?.() !== undefined ? { detail: candidate.detail() as string } : {}) })
    } catch {
      // Unreadable config: cannot claim it is installed, and cannot claim it is not. Stay quiet.
    }
  }
  return found
}

/** The destructive half of uninstall, opt-in behind --purge. Stops this install's confirmed worker first, then refuses while a worker is still alive: it would rewrite the pid file and re-open the database under the directory being deleted, so the purge would report success over a directory that grows back. Returns the exit code: 1 when it refused or any directory would not delete, so a script that checks `$?` does not take a purge that did not happen for one that did. */
export async function runPurge(): Promise<number> {
  // A resident hook server holds nothing open between requests, but one mid-request would recreate what this deletes.
  await queryServers('stop')
  // Only a worker the stop path confirms as this install's is ended; the check below still refuses whatever stays.
  try {
    await stopWorkerAndStraysDetailed()
  } catch {
    // A stop that threw ended nothing it could name; the liveness check below decides.
  }
  // Unknown is not dead: a pid whose process cannot be identified refuses too.
  if (isWorkerRunning() || workerIdentityUnsettled()) {
    err(formatCommandError('the background worker is running or cannot be identified, so --purge would delete files it is about to rewrite. Run `token-goat worker stop` first.'))
    return 1
  }
  // The record that restores chat.useClaudeHooks outlives the purge while that setting is still off; an unreadable settings file keeps nothing and says nothing.
  let restoreRecord: string | undefined
  try {
    restoreRecord = vscodeClaudeHooksRestorePending()
  } catch {
    restoreRecord = undefined
  }
  // The hook removal above books a stat, which leaves a cached connection on the shared database open; Windows refuses to delete an open file, so the folder was half gone and the run exited 1.
  closeAllDbs()
  const result = purgeDataDirectories(undefined, restoreRecord === undefined ? [] : [restoreRecord])
  for (const root of result.absent) out(`Nothing to purge at ${displaySafePath(root)}.`)
  for (const removed of result.removed) {
    const verb = removed.partial === true ? 'Partially purged' : 'Purged'
    out(`${verb} ${displaySafePath(removed.path)} (${formatBytes(removed.bytes)} reclaimed).`)
  }
  for (const keep of result.kept ?? []) out(`Kept ${displaySafePath(keep.path)}: ${displaySafeText(keep.reason)}.`)
  // The reason is an OS error string, which quotes the offending path back inside it.
  for (const failure of result.failed) err(formatCommandError(`could not purge ${displaySafePath(failure.path)}: ${displaySafeText(failure.reason)}`))
  return result.failed.length > 0 ? 1 : 0
}
