/** Platform and harness integration diagnostics for token-goat doctor. Checks configuration and health across VS Code, Visual Studio, Zed, Cursor, global MCP configuration, and stray CLAUDE.md blocks. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { cursorManagedEntry, cursorMcpPath } from './bridges/cursor_install.js'
import { findStrayClaudeMdBlocks, type HookEventGaps } from './install.js'
import { jetbrainsManagedEntry, jetbrainsUserMcpPath } from './bridges/jetbrains_install.js'
import { isResidueServersJson, managedServerEntry } from './bridges/mcp_servers_json.js'
import { visualStudioManagedEntry } from './bridges/visualstudio_install.js'
import { zedManagedEntry } from './bridges/zed_install.js'
import { HermesConfigParseError, hermesStatus, type HermesStatus } from './bridges/hermes_install.js'
import { copilotMcpConfigPath } from './bridges/copilot_mcp_install.js'
import type { DoctorResult } from './doctor_result.js'
import { displaySafeText, normalizePath } from './paths.js'
import { stripBom } from './jsonc_text.js'
import { fencedCommand } from './hint_suggestion_guard.js'
import { commandForEntry } from './entry_command.js'
import { countNoun } from './util.js'

export function globalMcpConfigPath(): string {
  return copilotMcpConfigPath()
}

export function checkGlobalMcpConfig(configPath = globalMcpConfigPath()): DoctorResult {
  if (!fs.existsSync(configPath)) {
    return { name: 'Global MCP configuration', status: 'ok', message: `no global Copilot MCP configuration found at ${displaySafeText(configPath)}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')))
  } catch {
    return {
      name: 'Global MCP configuration',
      status: 'warn',
      message: `could not read global Copilot MCP configuration at ${displaySafeText(configPath)}; unable to audit heavy launchers.`,
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      name: 'Global MCP configuration',
      status: 'warn',
      message: `global Copilot MCP configuration at ${displaySafeText(configPath)} has an unsupported format; unable to audit heavy launchers.`,
    }
  }

  const configuredServers = (parsed as Record<string, unknown>)['mcpServers']
  if (typeof configuredServers !== 'object' || configuredServers === null || Array.isArray(configuredServers)) {
    return { name: 'Global MCP configuration', status: 'ok', message: `no global stdio MCP servers configured at ${displaySafeText(configPath)}` }
  }

  let chromeDevTools = 0
  let playwright = 0
  for (const server of Object.values(configuredServers)) {
    if (typeof server !== 'object' || server === null || Array.isArray(server)) continue
    const entry = server as Record<string, unknown>
    const rawCommand = entry['command']
    const command = typeof rawCommand === 'string' ? rawCommand : ''
    const args = entry['args']
    if (!/\bnpx(?:\.cmd)?\b/i.test(command) || !Array.isArray(args)) continue
    const invocation = args.filter((arg): arg is string => typeof arg === 'string').join(' ')
    if (/\bchrome-devtools-mcp\b/i.test(invocation)) chromeDevTools += 1
    if (/@playwright[\\/]mcp\b/i.test(invocation)) playwright += 1
  }

  if (chromeDevTools > 0 || playwright > 0) {
    const launchers: string[] = []
    if (chromeDevTools > 0) launchers.push(`${chromeDevTools} Chrome DevTools MCP launcher${chromeDevTools === 1 ? '' : 's'}`)
    if (playwright > 0) launchers.push(`${playwright} Playwright MCP launcher${playwright === 1 ? '' : 's'}`)
    return {
      name: 'Global MCP configuration',
      status: 'warn',
      message: `${launchers.join(' and ')} configured at ${displaySafeText(configPath)}. Move heavy launchers to project scope or remove them when not actively needed.`,
    }
  }

  return { name: 'Global MCP configuration', status: 'ok', message: `no known heavy global MCP launchers configured at ${displaySafeText(configPath)}` }
}

/** What `install --vscode` prints when it walked an existing user-scope install back to project scope. */
export const VSCODE_USER_SCOPE_MIGRATED_NOTE =
  `Moved the VS Code integration from user scope to this project. It used to live in ~/.copilot/hooks, where VS Code resolves its working directory to the FIRST folder of a multi-root workspace and nothing else, so read hints, image shrinking and edit interception were silently doing nothing for every other folder. The shared ~/.copilot/hooks files stay in place if \`token-goat install --copilot\` still needs them.`

/** What `install --vscode` prints after a project-scope install, since it no longer covers every project. */
export const VSCODE_PROJECT_SCOPE_COVERAGE_NOTE =
  `This covers this project only. Run \`token-goat install --vscode\` once in each project you want it in, or \`token-goat install --vscode --user\` for one install covering every project (single-root workspaces only — see below).`

/** What `install --vscode --user` prints, so the opt-out states the limitation it is opting into. */
export const VSCODE_USER_SCOPE_MULTIROOT_NOTE =
  `NOTE: a user-scope install works in every project, but VS Code runs it with the first folder of a multi-root workspace as its working directory, so it does nothing for the other folders. Use \`token-goat install --vscode\` (project scope, the default) in each folder that needs it.`

/** Report a VS Code hooks install still sitting in user scope, where it cannot see past folders[0]. */
export function checkVscodeUserScopeHooks(userScope: boolean, projectScope: boolean): DoctorResult | null {
  if (!userScope) return null
  return {
    name: 'VS Code hooks scope',
    status: 'warn',
    message: projectScope
      ? 'token-goat VS Code hooks are installed in BOTH ~/.copilot/hooks and this project\'s .github/hooks, and VS Code runs every hooks file it finds, so each hook fires twice. The user-scope copy is also pinned to the first folder of a multi-root workspace. Run `token-goat uninstall --vscode --user` to keep only the project install.'
      : `token-goat VS Code hooks are installed in user scope (~/.copilot/hooks). VS Code runs them with the FIRST folder of a multi-root workspace as their working directory, so read hints, image shrinking and edit interception do nothing for any other folder. Run \`${commandForEntry('token-goat install --vscode')}\` in each project to move it to project scope.`,
  }
}

/** One-line note `install --vscode` prints when VS Code will also run token-goat's Claude Code hooks and this install left chat.useClaudeHooks alone, which a project-scope install always does: the setting is user-wide. */
export const VSCODE_DOUBLE_FIRE_NOTE =
  'NOTE: VS Code has chat.useClaudeHooks turned on, so it also runs the token-goat hooks in ~/.claude/settings.json and each one fires twice. token-goat left it alone because it is a user-wide VS Code setting, and turning it off also stops every other Claude hook you have in VS Code. If you see hooks run twice, set "chat.useClaudeHooks": false in your VS Code user settings.'

/** What turning chat.useClaudeHooks off did and how to undo it, worded once for `install --vscode --user` (which prefixes NOTE) and `doctor --repair` (which lists it as a repair). */
export const VSCODE_CLAUDE_HOOKS_TURNED_OFF_TEXT =
  'Turned off chat.useClaudeHooks in your VS Code user settings so token-goat hooks do not run twice. That setting covers every Claude hook in VS Code, not only the token-goat ones. To turn it back on, set ' + fencedCommand('"chat.useClaudeHooks": true') + ' in VS Code settings, or run ' + fencedCommand('token-goat uninstall --vscode --user') + ' to put it back.'

/** One-line note printed when `install --vscode --user` turned chat.useClaudeHooks off. */
export const VSCODE_CLAUDE_HOOKS_TURNED_OFF_NOTE = `NOTE: ${VSCODE_CLAUDE_HOOKS_TURNED_OFF_TEXT}`

/** One-line note `uninstall --vscode` prints when it put back the chat.useClaudeHooks value token-goat had turned off. */
export const VSCODE_CLAUDE_HOOKS_RESTORED_NOTE = 'Turned chat.useClaudeHooks back on in your VS Code user settings, as it was before token-goat turned it off.'

/** Warn when VS Code will run token-goat's Claude Code hooks as well as its own, unless only a project-scope VS Code install is involved: `doctor --repair` and a project-scope install never change the user-wide setting for one, so that case is a note saying why it is left alone, not a warning no command can clear. */
export function checkVscodeClaudeHooks(useClaudeHooks: boolean, claudeHooksInstalled: boolean, vscodeHooks: { readonly user: boolean; readonly project: boolean }): DoctorResult | null {
  if (!useClaudeHooks || !claudeHooksInstalled) return null
  const vscodeHooksInstalled = vscodeHooks.user || vscodeHooks.project
  if (vscodeHooks.project && !vscodeHooks.user) {
    return {
      name: 'VS Code hooks',
      status: 'ok',
      message: `VS Code has chat.useClaudeHooks on and token-goat hooks are in both ~/.claude/settings.json and this project's .github/hooks, so each hook fires twice in VS Code. token-goat leaves the setting alone for a project-scope install because it is user-wide and also stops every other Claude hook you have in VS Code. If you see hooks run twice, set "chat.useClaudeHooks": false in your VS Code user settings.`,
    }
  }
  return {
    name: 'VS Code hooks',
    status: 'warn',
    message: vscodeHooksInstalled
      ? `VS Code has chat.useClaudeHooks on and token-goat hooks are in both ~/.claude/settings.json and the Copilot hooks file, so each hook fires twice in VS Code. Turn chat.useClaudeHooks off in VS Code settings, or run \`${commandForEntry('token-goat doctor --repair')}\` to do it.`
      : `VS Code has chat.useClaudeHooks on, so it runs the token-goat hooks from ~/.claude/settings.json in Claude Code wire format, which VS Code reads only in part. Run \`${commandForEntry('token-goat install --vscode')}\` and turn chat.useClaudeHooks off in VS Code settings.`,
  }
}

/** Name the Claude Code hook events a scope's install lacks or wires to a token-goat hook command this build no longer writes, or to a native hook client binary that is gone, from `hookEventGaps` (install.ts) per scope. Null when neither scope has a token-goat install, so a machine without Claude Code gets no row. A missing event is usually one added by a later release: the existing settings.json keeps the old set until `token-goat install` runs again. An outdated event still reaches token-goat, so it must not be reported as one that never does. */
export function checkClaudeHookEvents(gaps: { readonly user: HookEventGaps | null; readonly project: HookEventGaps | null }): DoctorResult | null {
  const name = 'Claude Code hook events'
  if (gaps.user === null && gaps.project === null) return null
  const scopes = [
    { scope: 'user', events: gaps.user, run: commandForEntry('token-goat install') },
    { scope: 'project', events: gaps.project, run: commandForEntry('token-goat install --project') },
  ] as const
  const missing: string[] = []
  const outdated: string[] = []
  const broken: string[] = []
  for (const { scope, events, run } of scopes) {
    if (events === null) continue
    if (events.broken.length > 0) broken.push(`${scope} scope wires ${events.broken.join(', ')} to a native hook client binary that no longer exists; run: ${run}`)
    if (events.missing.length > 0) missing.push(`${scope} scope lacks ${events.missing.join(', ')}; run: ${run}`)
    if (events.outdated.length > 0) outdated.push(`${scope} scope wires ${events.outdated.join(', ')} to a token-goat hook command this build no longer writes; run: ${run}`)
  }
  if (broken.length === 0 && missing.length === 0 && outdated.length === 0) return { name, status: 'ok', message: 'every event this build handles is wired' }
  const sentences: string[] = []
  if (broken.length > 0) sentences.push(`${broken.join('. ')}. Claude Code cannot start those hooks, so each of those events reports a hook error until then`)
  if (missing.length > 0) sentences.push(`${missing.join('. ')}. Those events never reach token-goat until then`)
  if (outdated.length > 0) sentences.push(`${outdated.join('. ')}. Those events still reach token-goat through the older command until the install rewrites it`)
  return { name, status: broken.length > 0 ? 'fail' : 'warn', message: `${sentences.join('. ')}; restart any running session afterwards.` }
}

/** `paths` with duplicates removed, comparing on the resolved path. */
export function dedupeByResolvedPath(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  return paths.filter((p) => {
    const key = normalizePath(path.resolve(p)).toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function checkVisualStudio(mcpPaths: readonly string[], alsoReadPaths: readonly string[] = []): DoctorResult | null {
  const found = dedupeByResolvedPath(mcpPaths).flatMap((mcpPath) => {
    const entry = visualStudioManagedEntry(mcpPath)
    return entry === null ? [] : [{ mcpPath, ...entry }]
  })
  if (found.length === 0) return null
  const stale = found.find((e) => !fs.existsSync(e.command) || !fs.existsSync(e.bundlePath))
  if (stale !== undefined) {
    return {
      name: 'Visual Studio',
      status: 'warn',
      message: `the token-goat MCP entry in ${displaySafeText(stale.mcpPath)} points at ${displaySafeText(stale.command)} ${displaySafeText(stale.bundlePath)}, which no longer exists; run ${fencedCommand('token-goat uninstall --visualstudio')} and then ${fencedCommand(commandForEntry('token-goat install --visualstudio'))} again (add -p for the project entry).`,
    }
  }
  const registered = dedupeByResolvedPath([...found.map((e) => e.mcpPath), ...alsoReadPaths.filter((p) => visualStudioManagedEntry(p) !== null)])
  if (registered.length > 1) {
    return {
      name: 'Visual Studio',
      status: 'warn',
      message: `Visual Studio reads ${registered.map(displaySafeText).join(' and ')}, and each registers token-goat, so it lists the token-goat server more than once. Keep one: ${fencedCommand('token-goat uninstall --vscode -p')} drops the .vscode/mcp.json entry, ${fencedCommand('token-goat uninstall --visualstudio')} (add -p for the project entry) drops a Visual Studio one.`,
    }
  }
  return {
    name: 'Visual Studio',
    status: 'ok',
    message: `MCP server registered in ${found.map((e) => displaySafeText(e.mcpPath)).join(', ')}. Visual Studio runs no token-goat hooks: it gets the MCP tools and instructions only, and only once the token-goat tools are ticked in the chat Tools picker.`,
  }
}

/** The Hermes Agent integration: the token-goat hook entries config.yaml wires, the shim, and the plugin's files and plugins.enabled entry. Null when none of them exist, so a user without Hermes adds no row. */
export function checkHermesIntegration(readStatus: () => HermesStatus = hermesStatus): DoctorResult | null {
  let status: HermesStatus
  try {
    status = readStatus()
  } catch (err) {
    if (!(err instanceof HermesConfigParseError)) throw err
    return { name: 'Hermes Agent', status: 'warn', message: `${err.message} Fix that file, then run ${fencedCommand(commandForEntry('token-goat install --hermes'))}.` }
  }
  if (!status.shimPresent && status.hookCommands.length === 0 && !status.pluginPresent && !status.pluginEnabled) return null
  const problems: string[] = []
  if (!status.shimPresent) problems.push(`the shim ${displaySafeText(status.shimPath)} is missing`)
  if (status.hookCommands.length === 0) problems.push(`${displaySafeText(status.configPath)} wires no token-goat hook`)
  if (!status.pluginPresent) problems.push(`the plugin files are missing from ${displaySafeText(status.pluginDir)}`)
  if (!status.pluginEnabled) problems.push('plugins.enabled does not list token-goat')
  if (status.shimPresent && status.pluginPresent && !status.filesCurrent) problems.push('the shim or plugin files differ from this build')
  if (problems.length > 0) {
    return { name: 'Hermes Agent', status: 'warn', message: `${problems.join('; ')}; run ${fencedCommand(commandForEntry('token-goat install --hermes'))}, then restart Hermes.` }
  }
  return {
    name: 'Hermes Agent',
    status: 'ok',
    message: `${status.hookCommands.length} token-goat ${status.hookCommands.length === 1 ? 'hook' : 'hooks'} wired in ${displaySafeText(status.configPath)}; plugin ${displaySafeText(status.pluginDir)} present and listed in plugins.enabled`,
  }
}

export function checkZed(settingsPath: string): DoctorResult | null {
  const entry = zedManagedEntry(settingsPath)
  if (entry === null) return null
  const shimPath = entry.command
  if (!fs.existsSync(shimPath)) {
    return {
      name: 'Zed',
      status: 'warn',
      message: `the token-goat MCP entry in ${displaySafeText(settingsPath)} points at ${displaySafeText(shimPath)}, which no longer exists; run \`token-goat uninstall --zed\` and then \`${commandForEntry('token-goat install --zed')}\` again.`,
    }
  }
  const script = fs.readFileSync(shimPath, 'utf8')
  // Only the line that starts the program names paths; a comment or an echo may quote any text.
  const programLines = script.split(/\r?\n/).filter((line) => /^\s*(?:exec\s+)?"/.test(line))
  const referencedPaths = programLines.flatMap((line) => [...line.matchAll(/"([^"]+)"/g)]).map((m) => m[1]).filter((p): p is string => typeof p === 'string' && p.length > 0)
  const stalePath = referencedPaths.find((p) => !fs.existsSync(p))
  if (stalePath !== undefined) {
    return {
      name: 'Zed',
      status: 'warn',
      message: `the token-goat shim at ${displaySafeText(shimPath)} points at ${displaySafeText(stalePath)}, which no longer exists; run \`token-goat uninstall --zed\` and then \`${commandForEntry('token-goat install --zed')}\` again.`,
    }
  }
  return {
    name: 'Zed',
    status: 'ok',
    message: `MCP context server registered in ${displaySafeText(settingsPath)}. Zed runs no token-goat hooks: it gets the MCP tools only, and only once the token-goat server is enabled in Zed's Agent panel.`,
  }
}

/** The first of an MCP entry's Node binary and bundle that is gone from disk; a bare command name resolves through PATH, so it is not judged here. */
function missingRunPath(entry: { command: string; bundlePath: string }): string | undefined {
  if (path.isAbsolute(entry.command) && !fs.existsSync(entry.command)) return entry.command
  if (entry.bundlePath !== '' && !fs.existsSync(entry.bundlePath)) return entry.bundlePath
  return undefined
}

function mcpPathGoneRow(name: string, mcpPath: string, gone: string, installCommand: string): DoctorResult {
  return {
    name,
    status: 'warn',
    message: `the token-goat MCP entry in ${displaySafeText(mcpPath)} points at ${displaySafeText(gone)}, which no longer exists; run ${fencedCommand(installCommand)} again to rewrite it.`,
  }
}

export function checkJetbrains(mcpPaths: readonly string[]): DoctorResult | null {
  const found = dedupeByResolvedPath([...mcpPaths]).flatMap((mcpPath) => {
    const entry = jetbrainsManagedEntry(mcpPath)
    return entry === null ? [] : [{ mcpPath, entry }]
  })
  if (found.length === 0) return null
  for (const { mcpPath, entry } of found) {
    const gone = missingRunPath(entry)
    // install --jetbrains writes nothing, so the advice removes the dead entry; a project file needs --project.
    const isUserFile = dedupeByResolvedPath([mcpPath, jetbrainsUserMcpPath()]).length === 1
    if (gone !== undefined) {
      const removeCommand = isUserFile ? 'token-goat uninstall --jetbrains' : 'token-goat uninstall --jetbrains --project'
      return { name: 'JetBrains', status: 'warn', message: `the token-goat MCP entry in ${displaySafeText(mcpPath)} points at ${displaySafeText(gone)}, which no longer exists, and no JetBrains product reads it; run ${fencedCommand(commandForEntry(removeCommand))} to remove it.` }
    }
  }
  return { name: 'JetBrains', status: 'ok', message: `MCP server registered in ${found.map((e) => displaySafeText(e.mcpPath)).join(', ')}.` }
}

export function checkCursor(mcpPath: string, claudeHooksInstalled: boolean): DoctorResult | null {
  const entry = cursorManagedEntry(mcpPath)
  if (entry === null) return null
  const gone = missingRunPath(entry)
  // `install --cursor` rewrites ~/.cursor/mcp.json; a project file is rewritten only with -p/--project (the install command's option).
  const isUserFile = dedupeByResolvedPath([mcpPath, cursorMcpPath()]).length === 1
  if (gone !== undefined) return mcpPathGoneRow('Cursor', mcpPath, gone, isUserFile ? commandForEntry('token-goat install --cursor') : commandForEntry('token-goat install --cursor --project'))
  return {
    name: 'Cursor',
    status: 'ok',
    message: claudeHooksInstalled
      ? `MCP server registered in ${displaySafeText(mcpPath)}. Cursor also imports the token-goat hooks already installed in ~/.claude/settings.json by default, so hooks work in Cursor too with no separate hooks.json entry.`
      : `MCP server registered in ${displaySafeText(mcpPath)}. Cursor writes and runs no token-goat hooks here: it imports Claude Code hooks from ~/.claude/settings.json by default, but none are installed there yet -- run \`${commandForEntry('token-goat install')}\` to get hooks in Cursor too.`,
  }
}

export function checkStrayClaudeMdBlocks(searchRoot?: string): DoctorResult {
  const strays = findStrayClaudeMdBlocks(searchRoot)
  if (strays.length === 0) {
    return { name: 'CLAUDE.md block', status: 'ok', message: 'no stray copies outside CLAUDE.md' }
  }
  return {
    name: 'CLAUDE.md block',
    status: 'warn',
    message:
      `${strays.length} stray cop${strays.length === 1 ? 'y' : 'ies'} outside CLAUDE.md ` +
      `(never refreshed by install, never removed by uninstall, will go stale): ${strays.join(', ')}`,
  }
}

/** Warn about deprecated or empty `.vscode/mcp.json`. Copilot CLI v1.0.84+ removed incomplete support for `.vscode/mcp.json` and prints a migration banner on every CLI startup if this file exists in the workspace. */
export function checkVscodeProjectMcp(projectRoot: string = process.cwd()): DoctorResult | null {
  const mcpPath = path.join(path.resolve(projectRoot), '.vscode', 'mcp.json')
  if (!fs.existsSync(mcpPath)) return null
  // A file token-goat itself wrote is not residue: `install --vscode -p` puts the managed server here, and checkVisualStudio already reports that same file as healthy. Warning "deprecated" on a healthy install would tell the user to delete a file their own install created.
  const managed = managedServerEntry(mcpPath, 'VS Code')
  if (managed !== null) {
    const gone = missingRunPath({ command: typeof managed['command'] === 'string' ? managed['command'] : '', bundlePath: (managed['args'] as string[])[0] ?? '' })
    return gone === undefined ? null : mcpPathGoneRow('VS Code project MCP', mcpPath, gone, commandForEntry('token-goat install --vscode -p'))
  }
  try {
    const content = fs.readFileSync(mcpPath, 'utf8')
    if (isResidueServersJson(content)) {
      return {
        name: 'VS Code project MCP',
        status: 'warn',
        message: `empty residue file at ${displaySafeText(mcpPath)} triggers Copilot CLI deprecation warnings; delete it or run \`token-goat uninstall --vscode\``,
      }
    }
    return {
      name: 'VS Code project MCP',
      status: 'warn',
      message: `${displaySafeText(mcpPath)} is deprecated by Copilot CLI v1.0.84+; migrate configured servers to .mcp.json or .github/mcp.json (https://gh.io/copilotcli-mcpmigrate)`,
    }
  } catch {
    return null
  }
}


/** Claude Code ran token-goat hooks recently, yet neither settings.json scope wires one now. `checkClaudeHookEvents` is silent here by design, since no install reads the same as a machine without Claude Code, so hooks lost to an overwritten or deleted settings.json went unreported: on 2026-09-28 the maintainer's `~/.claude` disappeared and 84,312 Claude Code hook calls in three days dropped to none, with doctor printing no Claude Code row at all. Quiet when the hooks are wired, when no Claude Code hook ran inside the stats window, and when a `token-goat uninstall` was recorded after the last one ran. */
export function checkClaudeHooksGone(wired: boolean, activity: { count: number; lastTs: number | null; uninstalledTs: number | null } | null): DoctorResult | null {
  if (wired || activity === null || activity.count === 0 || activity.lastTs === null) return null
  if (activity.uninstalledTs !== null && activity.uninstalledTs >= activity.lastTs) return null
  const last = new Date(activity.lastTs * 1000).toISOString().replace('T', ' ').slice(0, 16)
  return {
    name: 'Claude Code hooks',
    status: 'warn',
    message: `Claude Code ran ${countNoun(activity.count, 'token-goat hook')} in the last 7 days, the last at ${last} UTC, but no token-goat hook is wired in ~/.claude/settings.json or this project's .claude/settings.json now, and no uninstall was recorded. The file was probably overwritten or deleted. Run: ${commandForEntry('token-goat install')} (or ${commandForEntry('token-goat install --project')}), then restart any running session.`,
  }
}
