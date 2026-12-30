/** Project-local VS Code MCP configuration and routing guidance. This intentionally does not install the extension package. VS Code supports the stdio MCP server through `.vscode/mcp.json`; the extension is separately packaged and installed as a VSIX when desired. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { atomicWriteText, ensureDirSync, removeEmptyDirInScope, removeFileInScope } from '../util.js'
import { stripDelimitedBlock, upsertDelimitedBlock, writeConfigText } from '../util_config.js'
import { backupFile } from '../backup_files.js'
import { buildGuidanceBody } from './guidance_block.js'
import { loadConfig } from '../config.js'
import { canonicalProjectRoot, copilotHooksFilePaths, installCopilotHooksFile, readCopilotHooksOwners, releaseCopilotHooksFile } from './copilot_cli_install.js'
import { assertProjectScopeTarget, projectPathIsConsultable, projectScopeRoot, withInstallScope } from './project_scope_guard.js'
import { hasCreatedConfig, recordCreatedConfig, recordTurnedOffSetting, removeCreatedBackups, removeCreatedFile, removeCreatedIfEmpty, takeTurnedOffSetting, turnedOffSettingEntry } from './created_configs.js'
import { claudeHooksInstalledAnyScope } from '../install.js'
import { dropEmptyServers, hasManagedServer, isManagedServer, isResidueServersJson, managedServer, noteLeftServer, noteRootKeyCreation, readServersJson, setManagedServer, setTokenGoatServer, type ServersJsonConfig } from './mcp_servers_json.js'
import { writeSettingsKeepingComments } from './commented_settings.js'
import { readUserConfigFile, userConfigText } from '../util_config.js'
import { parseJsonOrJsonc, stripBom } from '../jsonc_text.js'
import { syncVisualStudioProjectGuidance } from './visualstudio_install.js'
import { commandForEntry } from '../entry_command.js'

/** Markers of the VS Code guidance block; exported so the Visual Studio block can tell when it shares a file with this one. */
export const VSCODE_GUIDANCE_BEGIN = '<!-- token-goat-vscode-begin -->'
export const VSCODE_GUIDANCE_END = '<!-- token-goat-vscode-end -->'
const BEGIN = VSCODE_GUIDANCE_BEGIN
const END = VSCODE_GUIDANCE_END

/** Scope selector shared by every VS Code path helper below, mirroring CopilotCliScopeOptions. */
export interface VscodeScopeOptions {
  /** When true, target the project-scoped `<project>/.vscode/mcp.json` instead of the user-scoped profile one. */
  project?: boolean
  /** Only meaningful with `project: true`; defaults to `process.cwd()`. */
  projectRoot?: string
  /** Keep the `.bak.<ISO>` recovery copies this run creates instead of sweeping them at the end. Only `uninstallVscode` reads it, and only the MIGRATION inside `installVscode` sets it. An uninstall sweeping its own backups is right -- the user asked for token-goat to be gone -- but the same function run as one step of an install is not an uninstall: it rewrites a user-scope file nobody asked it to touch, and deleting the recovery copy it made seconds earlier is precisely where a804e9f9's "every overwritten file has a recovery copy" guarantee failed. This is an explicit option rather than call-site ordering so the distinction cannot be lost again by moving a line. */
  keepBackups?: boolean
}

/** VS Code's user-profile config directory, mirroring how VS Code itself resolves it (confirmed against VS Code's own docs, not assumed by analogy with another bridge): `%APPDATA%\Code\User` on Windows, `~/Library/Application Support/Code/User` on macOS, `$XDG_CONFIG_HOME/Code/User` on Linux (an absolute value, as the XDG spec requires; otherwise `~/.config/Code/User`). `mcp.json` lives directly inside it, using the same `servers` root key as the project-local file. Like `zedConfigDir` in `./zed_install.js`, the Windows branch reads `process.env['APPDATA']` directly (falling back to `~/AppData/Roaming` if unset or blank) rather than hardcoding a path, so tests and dogfooding can isolate it the same way they already isolate `HOME`/`USERPROFILE`/`LOCALAPPDATA`. */
function vscodeUserConfigDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA']
    const base = appData !== undefined && appData.trim() !== '' ? appData : path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(base, 'Code', 'User')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User')
  }
  const xdg = process.env['XDG_CONFIG_HOME']
  return path.join(xdg !== undefined && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config'), 'Code', 'User')
}

export function vscodeUserMcpPath(): string {
  return path.join(vscodeUserConfigDir(), 'mcp.json')
}

export function vscodeProjectMcpPath(projectRoot = process.cwd()): string {
  return path.join(path.resolve(projectRoot), '.vscode', 'mcp.json')
}

/** Resolves the mcp.json path for the requested scope; defaults to user scope, matching every other harness's `-p/--project` convention. */
export function vscodeMcpPath(opts: VscodeScopeOptions = {}): string {
  return opts.project === true ? vscodeProjectMcpPath(opts.projectRoot) : vscodeUserMcpPath()
}

/** The other scope's mcp.json path -- used only to detect a cross-scope duplicate registration. */
function otherScopeMcpPath(opts: VscodeScopeOptions): string {
  return opts.project === true ? vscodeUserMcpPath() : vscodeProjectMcpPath(opts.projectRoot)
}

/** Where the VS Code routing guidance goes for this scope; user scope never touches the current directory. Project scope is the workspace's `.github/copilot-instructions.md`. User scope is a personal instructions file: VS Code 1.136.0's instructions-location list in workbench.desktop.main.js has `{path:"~/.copilot/instructions",source:"copilot-personal",storage:"user"}`, which the default `chat.instructionsFilesLocations` turns on, and a file there counts as instructions when its name ends in `.instructions.md`. Like the hooks directory, VS Code expands that `~/` against the home directory, not COPILOT_HOME. */
export function vscodeInstructionsPath(opts: VscodeScopeOptions = {}): string {
  return opts.project === true
    ? path.join(path.resolve(opts.projectRoot ?? process.cwd()), '.github', 'copilot-instructions.md')
    : path.join(os.homedir(), '.copilot', 'instructions', 'token-goat.instructions.md')
}

// applyTo '**' is what makes VS Code attach the personal file to every request: its instructions matcher (_matches in workbench.desktop.main.js) treats '**', '**/*' and '*' as matching everything, while a file with no applyTo is only offered for the model to load on demand by its description.
const USER_INSTRUCTIONS_FRONTMATTER = "---\ndescription: 'token-goat: when to use its MCP tools and CLI instead of reading whole files'\napplyTo: '**'\n---\n"

/** The Copilot-format event keys VS Code maps out of a hooks file; any other key is skipped. Read from the camelCase-to-hook-type table in workbench.desktop.main.js (VS Code 1.136.0, and re-read unchanged in 1.138.0, where the `github-copilot` branch of that table still lists exactly these eight keys and neither compaction key), where `userPromptSubmitted` becomes UserPromptSubmit and `agentStop` becomes Stop. The shared hooks file also carries `preCompact` and `postToolUseFailure` for Copilot CLI; VS Code never runs those two. */
export const VSCODE_HOOK_FILE_EVENT_KEYS: readonly string[] = [
  'sessionStart',
  'sessionEnd',
  'userPromptSubmitted',
  'preToolUse',
  'postToolUse',
  'agentStop',
  'subagentStop',
  'errorOccurred',
  // Not in that camelCase table. VS Code 1.137's Copilot-format parser falls back to accepting a key already spelled as one of its own hook types (workbench.desktop.main.js: `iut(key) ?? eut(key)`), and its subagent-start hook is reachable only that way; the installer writes it while VS Code owns the file (copilot_cli_install.ts VSCODE_ONLY_HOOK_EVENTS).
  'SubagentStart',
]

/** The hooks directory VS Code's agent reads for this scope. Both entries are on VS Code's own hook-source list in workbench.desktop.main.js (1.136.0): `.github/hooks` in the workspace and `~/.copilot/hooks` for the user. VS Code expands that `~/` against the user's home directory, not COPILOT_HOME, so the user scope ignores COPILOT_HOME here even though Copilot CLI honors it; when COPILOT_HOME is unset the two are the same directory and share one hooks file. */
export function vscodeHooksDir(opts: VscodeScopeOptions = {}): string {
  return opts.project === true
    ? path.join(canonicalProjectRoot(path.resolve(opts.projectRoot ?? process.cwd())), '.github', 'hooks')
    : path.join(os.homedir(), '.copilot', 'hooks')
}

/** The scope `--vscode` installs into, from the install/uninstall flags. This is the ONE harness that defaults to project scope, and the inversion is deliberate: VS Code resolves a hook's working directory as `getWorkspaceFolder(hookFile.uri) ?? folders[0]`, and a user-scope hooks file (`~/.copilot/hooks`) is inside no workspace folder, so the lookup misses on every invocation and the cwd is always the FIRST folder. Captured live against 1.137.0: in a two-root workspace the user-scope copy fired once, with `cwd` pinned to root A, while a project-scope copy in root B fired with `cwd` = root B. Since `vscode_path_gate.ts` confines every pre-approval hook to that cwd, read hints, image shrinking and edit interception were silently inert for every folder past the first -- no error, just nothing. `--user` is the explicit opt-out and keeps the old single-file, every-project behaviour, with that multi-root limitation. `-p`/`--project` remains accepted and now selects what is already the default. `tests/guards/harness_scope_defaults.test.ts` fails on any harness whose default is not classified there, so a second inversion cannot arrive unnoticed. */
export function vscodeScopeFromFlags(flags: { project?: boolean; user?: boolean }): VscodeScopeOptions {
  return { project: flags.user !== true }
}

/** Whether `install --vscode` has put its hooks in this scope's hooks directory. */
export function vscodeHooksInstalled(opts: VscodeScopeOptions = {}): boolean {
  return readCopilotHooksOwners(vscodeHooksDir(opts)).has('vscode')
}

/** Whether token-goat is still wired into VS Code in this scope: its hooks in the shared hooks directory, or its server in that scope's mcp.json. Each half stands alone, since `uninstall --copilot` keeps the hooks file for VS Code and a server can outlive its hooks. */
export function vscodeInstalledInScope(opts: VscodeScopeOptions = {}): boolean {
  return vscodeHooksInstalled(opts) || hasManagedServer(vscodeMcpPath(opts), 'VS Code')
}

const CLAUDE_HOOKS_SETTING = 'chat.useClaudeHooks'

export function vscodeUserSettingsPath(): string {
  return path.join(vscodeUserConfigDir(), 'settings.json')
}

/** True when VS Code's user settings turn on `chat.useClaudeHooks`, which makes VS Code also run the hooks in `~/.claude/settings.json`. It defaults to false (its configuration entry in workbench.desktop.main.js, 1.136.0). Read only; an unreadable or malformed file reads as false. */
export function vscodeUsesClaudeHooks(settingsPath = vscodeUserSettingsPath()): boolean {
  return readSettingsObject(settingsPath)?.[CLAUDE_HOOKS_SETTING] === true
}

/** True when VS Code would run token-goat's own Claude Code hooks a second time: `chat.useClaudeHooks` is on AND token-goat's Claude Code hooks are installed. Without the second half there is no duplicate, and turning the setting off would only stop the user's own Claude hooks in VS Code. */
export function vscodeRunsTokenGoatClaudeHooks(settingsPath = vscodeUserSettingsPath()): boolean {
  return vscodeUsesClaudeHooks(settingsPath) && claudeHooksInstalledAnyScope()
}

/** The ledger entry that lets `uninstall --vscode` turn `chat.useClaudeHooks` back on, while that is still possible: token-goat turned it off and it still reads false. Undefined once the user changed it, or when token-goat never turned it off. */
export function vscodeClaudeHooksRestorePending(settingsPath = vscodeUserSettingsPath()): string | undefined {
  const entry = turnedOffSettingEntry(settingsPath, CLAUDE_HOOKS_SETTING)
  if (entry === undefined) return undefined
  return readSettingsObject(settingsPath)?.[CLAUDE_HOOKS_SETTING] === false ? entry : undefined
}

/** What reading the settings file found: absent, present but not usable (locked, malformed, not an object), or its object. */
type SettingsRead = { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'object'; value: Record<string, unknown> }

function readSettingsState(settingsPath: string): SettingsRead {
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(settingsPath)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable' }
  }
  try {
    // Decoded in the file's own encoding, so a Windows-1252 value is written back as the same byte.
    const text = userConfigText(bytes)
    if (text === undefined) return { kind: 'unreadable' }
    const prev = parseJsonOrJsonc(stripBom(text), { allowTrailingComma: true })
    return prev === null || typeof prev !== 'object' || Array.isArray(prev) ? { kind: 'unreadable' } : { kind: 'object', value: prev as Record<string, unknown> }
  } catch {
    return { kind: 'unreadable' }
  }
}

/** The settings file as an object, or null when it is missing, unreadable, malformed, or not an object. */
function readSettingsObject(settingsPath: string): Record<string, unknown> | null {
  const state = readSettingsState(settingsPath)
  return state.kind === 'object' ? state.value : null
}

/** Turns off `chat.useClaudeHooks` in VS Code's user settings if enabled, preserving all comments and other settings, and records in the created-configs ledger that token-goat did it so `uninstall --vscode` can turn it back on. Returns true if the setting was present and set to true and was updated to false; false when there was nothing to turn off. A settings file that cannot be written throws, so the caller reports a setting still on rather than one left alone. */
export function disableVscodeClaudeHooks(settingsPath = vscodeUserSettingsPath()): boolean {
  const prev = readSettingsObject(settingsPath)
  if (prev?.[CLAUDE_HOOKS_SETTING] !== true) return false
  withInstallScope(undefined, () => {
    writeSettingsKeepingComments(settingsPath, { ...prev, [CLAUDE_HOOKS_SETTING]: false }, { allowTrailingComma: true })
  })
  recordTurnedOffSetting(settingsPath, CLAUDE_HOOKS_SETTING)
  return true
}

/** The settings path when token-goat turned `chat.useClaudeHooks` off and the file cannot be read now, so an uninstall could not tell whether the setting is still ours; undefined otherwise. */
export function vscodeClaudeHooksRestoreBlocked(settingsPath = vscodeUserSettingsPath()): string | undefined {
  if (turnedOffSettingEntry(settingsPath, CLAUDE_HOOKS_SETTING) === undefined) return undefined
  return readSettingsState(settingsPath).kind === 'unreadable' ? settingsPath : undefined
}

/** Turns `chat.useClaudeHooks` back on when token-goat turned it off and it still reads false, so the user has not changed it since. The marker goes once the setting was written back or found no longer ours (changed, or the file is gone); a file that cannot be read keeps it, so a later uninstall can still restore. Returns true when the setting was written back to true. */
export function restoreVscodeClaudeHooks(settingsPath = vscodeUserSettingsPath()): boolean {
  const state = readSettingsState(settingsPath)
  if (state.kind === 'unreadable') return false
  if (!takeTurnedOffSetting(settingsPath, CLAUDE_HOOKS_SETTING)) return false
  if (state.kind !== 'object' || state.value[CLAUDE_HOOKS_SETTING] !== false) return false
  const current = state.value
  try {
    withInstallScope(undefined, () => {
      writeSettingsKeepingComments(settingsPath, { ...current, [CLAUDE_HOOKS_SETTING]: true }, { allowTrailingComma: true })
    })
  } catch (e) {
    // Kept, so the next uninstall can still put the user's value back.
    recordTurnedOffSetting(settingsPath, CLAUDE_HOOKS_SETTING)
    throw e
  }
  return true
}

function readConfig(filePath: string): ServersJsonConfig {
  return readServersJson(filePath, 'VS Code')
}

const updateConfig = setTokenGoatServer

export interface VscodeInstallResult {
  mcpPath: string
  instructionsPath: string
  /** The shared hooks file VS Code's agent runs (also Copilot CLI's; see CopilotHooksOwner). */
  hooksConfigPath: string
  alreadyInstalled: boolean
  /** True when this run walked an existing user-scope install back before writing the project one. */
  migratedFromUserScope: boolean
  /** Which scope was actually written: 'project' (the default) or 'user' (`--user`). */
  scope: 'project' | 'user'
  /** True when chat.useClaudeHooks was turned off in VS Code settings to prevent duplicate hook execution. Only a user-scope install does this, and only while token-goat's Claude Code hooks are installed. */
  disabledClaudeHooks?: boolean
  /** True when a project install turned chat.useClaudeHooks back on, because token-goat had turned it off for a user-scope install and no user-scope hooks remain. */
  restoredClaudeHooks?: boolean
}

/** Best-effort check for a token-goat-managed entry already sitting in the *other* scope. Writing this scope on top of that would register token-goat twice -- VS Code merges user- and workspace-scope `mcp.json` when both name the same server, duplicating all of its tool schemas into the workspace. A malformed or unreadable other-scope file is not this call's problem to raise (that surfaces, loudly, the moment someone actually installs into that scope), so this swallows read/parse failures and reports "no managed entry found" rather than throwing. */
export function otherScopeHasManagedServer(opts: VscodeScopeOptions): boolean {
  const otherPath = otherScopeMcpPath(opts)
  // In a user-scope run the other scope is the PROJECT one, so this path comes out of the working tree even though nothing in this run writes to it. See {@link projectPathIsConsultable}.
  if (opts.project !== true && !projectPathIsConsultable(otherPath, path.resolve(opts.projectRoot ?? process.cwd()))) return false
  return hasManagedServer(otherPath, 'VS Code')
}

export interface VscodeDecoderStatus {
  configured: boolean
  checkedPaths: string[]
}

/** Single source of truth for "is the VS Code decoder set up", shared by the extension's ensureDecoderSetup prompt so it can never drift from what installVscode actually writes. Always checks user scope (the default since 9c220be7); also checks the workspace scope when a projectRoot is given, since that is the only case where `.vscode/mcp.json` is relevant at all -- a user-scope install is workspace-independent, so this deliberately does not require projectRoot to report `configured: true`. */
export function vscodeDecoderConfigured(opts: { projectRoot?: string } = {}): VscodeDecoderStatus {
  const checkedPaths = [vscodeUserMcpPath()]
  if (opts.projectRoot !== undefined) {
    // `mcp-status` is the command someone runs inside a repository they have just cloned, so this is the same repository-controlled path the installer consults, reached without an install. Left out of `checkedPaths` rather than listed and skipped, because that list is what was actually checked.
    const projectPath = vscodeProjectMcpPath(opts.projectRoot)
    if (projectPathIsConsultable(projectPath, path.resolve(opts.projectRoot))) checkedPaths.push(projectPath)
  }
  // A malformed file at one path isn't this check's problem -- it surfaces loudly the moment someone actually installs into that scope -- so hasManagedServer reads it as unmanaged and the scan goes on to the rest.
  return { configured: checkedPaths.some((candidate) => hasManagedServer(candidate, 'VS Code')), checkedPaths }
}

function writeGuidance(filePath: string, userScope: boolean): boolean {
  // A new personal instructions file needs its frontmatter ahead of the block; an existing one keeps whatever the user gave it.
  let created = false
  if (userScope && !fs.existsSync(filePath)) {
    ensureDirSync(path.dirname(filePath))
    atomicWriteText(filePath, USER_INSTRUCTIONS_FRONTMATTER, { flush: true })
    created = true
  }
  const body = [
    BEGIN,
    buildGuidanceBody('VS Code’s supported MCP integration and its built-in file-read tools', { gdrive: loadConfig().gdrive?.enabled ?? false }),
    '',
    `**Compressed payloads:** a message containing a token-goat payload block (recognizable by a \`recovery: token-goat retrieve <id>\` line) is compressed text, not an answer. Call the MCP tool \`retrieve_text\` with that id to recover the original text, then answer the question the message asks using the recovered text. Never present the raw payload to the user as the response; if the \`retrieve_text\` tool is unavailable (the MCP server is not running, or the chat is not in Agent mode), say so plainly and ask the user to switch to Agent mode or run \`${commandForEntry('token-goat install --vscode')}\`.`,
    '',
    `VS Code support: ${commandForEntry('token-goat install --vscode')} configures a stdio MCP server under the servers root key in your user-profile mcp.json by default (add --project for the workspace .vscode/mcp.json instead), and agent hooks that see VS Code’s built-in tool calls. The hooks can deny a repeated read, add a hint, and shrink an image before view_image loads it; they cannot fold or trim what a built-in read returns, and they leave terminal commands unchanged.`,
    END,
  ].join('\n')
  return upsertDelimitedBlock(filePath, BEGIN, END, body) || created
}

/** Refuse every project-scope target that resolves outside the project, before anything is read. Runs first in both entry points below, not next to each individual write: the disclosure this closes happens on the READ (`readConfig`, `upsertDelimitedBlock`) and on `backupFile`'s copy, both of which run before the first write. Checking at the write would be too late. User scope passes everything through -- see project_scope_guard.ts for why a symlinked dotfile there is the user's own business. */
function assertProjectTargetsAreInTheProject(opts: VscodeScopeOptions): void {
  if (opts.project !== true) return
  const root = path.resolve(opts.projectRoot ?? process.cwd())
  for (const target of [vscodeMcpPath(opts), vscodeInstructionsPath(opts), ...copilotHooksFilePaths(vscodeHooksDir(opts))]) {
    assertProjectScopeTarget(target, root)
  }
}

export function installVscode(opts: VscodeScopeOptions = {}): VscodeInstallResult {
  return withInstallScope(projectScopeRoot(opts), () => installVscodeScoped(opts))
}

/** A project install that fails after it first wrote the project hooks file, while a user-scope install is still in place, takes that file back: both scopes' hooks would otherwise run in this workspace. */
function installVscodeScoped(opts: VscodeScopeOptions): VscodeInstallResult {
  const hooksDir = vscodeHooksDir(opts)
  const hadProjectHooks = copilotHooksFilePaths(hooksDir).some((file) => fs.existsSync(file))
  const otherScopeStays = opts.project === true && (otherScopeHasManagedServer(opts) || vscodeHooksInstalled())
  try {
    return installVscodeScopedWrite(opts)
  } catch (e) {
    if (otherScopeStays && !hadProjectHooks) {
      try {
        releaseCopilotHooksFile(hooksDir, 'vscode')
      } catch {
        // The install's own failure is the one to report; the leftover file is named by the next install's refusal.
      }
    }
    throw e
  }
}

function installVscodeScopedWrite(opts: VscodeScopeOptions): VscodeInstallResult {
  assertProjectTargetsAreInTheProject(opts)
  const scope: 'project' | 'user' = opts.project === true ? 'project' : 'user'
  const mcpPath = vscodeMcpPath(opts)
  const instructionsPath = vscodeInstructionsPath(opts)
  // Validate before migrating: a malformed project file must fail with the user-scope install intact.
  const config = readConfig(mcpPath)
  const existingServers = config.value['servers']
  if (existingServers !== undefined && (existingServers === null || typeof existingServers !== 'object' || Array.isArray(existingServers))) {
    throw new Error(`malformed VS Code MCP JSON at ${mcpPath}: servers must be an object`)
  }
  const servers = (existingServers as Record<string, unknown> | undefined) ?? {}
  const current = servers['token-goat']
  if (current !== undefined && !isManagedServer(current)) {
    throw new Error(`VS Code MCP JSON at ${mcpPath} already has a non-token-goat-managed server named "token-goat"`)
  }
  const next = setManagedServer(config.text, managedServer())
  // Migration, not an error, in the user -> project direction only. `install --vscode` defaults to project scope now, so the FIRST post-upgrade run of the same command every existing user already types lands here: refusing it would make the new default a wall rather than an upgrade. Walking the user-scope install back is also what keeps the two from double-firing -- VS Code runs every hooks file it discovers, in both scopes, confirmed live (see vscode_duplicate.ts's header). uninstallVscode() is the migration: it strips the user-scope MCP entry and guidance block and releases this install's claim on the shared `~/.copilot/hooks` files, leaving them in place when `install --copilot` still owns them.
  let migratedFromUserScope = false
  const needsMigration = scope === 'project' && (otherScopeHasManagedServer(opts) || vscodeHooksInstalled())
  if (!needsMigration && otherScopeHasManagedServer(opts)) {
    const otherPath = otherScopeMcpPath(opts)
    throw new Error(
      `token-goat is already registered in VS Code project scope (${otherPath}). Installing into user scope too would register it twice and duplicate its tool schemas in this workspace. Run \`token-goat uninstall --vscode --project\` first if you want to move it, or drop --vscode from this run.`,
    )
  }
  // Written and proved before anything else changes: a malformed hooks file or a failed self-test then ends the run with the user-scope install and its hooks untouched.
  const hooks = installCopilotHooksFile(vscodeHooksDir(opts), 'vscode')
  // Remembered before the write, because afterwards the file exists either way and nothing in it says who made it.
  const mcpExisted = fs.existsSync(mcpPath)
  ensureDirSync(path.dirname(mcpPath))
  if (config.text !== next) {
    backupFile(mcpPath)
    writeConfigText(mcpPath, next)
    noteRootKeyCreation(mcpPath, config)
    if (!mcpExisted) recordCreatedConfig(mcpPath)
  }
  // Remembered before the write, like the mcp.json above: the project file and its `.github` directory are only token-goat's to remove if this install made them. User scope is left out: its frontmatter-only file is recognised by content on uninstall and its directory is shared.
  const guidanceDir = path.dirname(instructionsPath)
  const guidanceDirExisted = fs.existsSync(guidanceDir)
  const guidanceExisted = fs.existsSync(instructionsPath)
  const guidanceChanged = writeGuidance(instructionsPath, scope === 'user')
  if (scope === 'project') {
    if (!guidanceDirExisted && fs.existsSync(guidanceDir)) recordCreatedConfig(guidanceDir)
    if (!guidanceExisted && fs.existsSync(instructionsPath)) recordCreatedConfig(instructionsPath)
  }
  if (scope === 'project') syncVisualStudioProjectGuidance(instructionsPath)
  // Runs after the project writes: a failed write then leaves the user-scope install in place.
  if (needsMigration) {
    // keepBackups: this call is a migration STEP OF AN INSTALL, not an uninstall. It rewrites a user-scope file the user did not ask it to touch, so the recovery copies it makes on the way have to survive it -- uninstallVscode's own backup sweep would otherwise delete, seconds after creating it, the only copy of what that file held before this run.
    migratedFromUserScope = uninstallVscode({ keepBackups: true })
  }
  // chat.useClaudeHooks is a user-wide setting covering every Claude hook in VS Code, so only a user-scope install, itself user-wide, changes it. A project-scope install writes only this workspace's .github/hooks and leaves it alone; install prints a note naming the setting instead.
  let disabledClaudeHooks = false
  if (scope === 'user' && vscodeRunsTokenGoatClaudeHooks()) {
    disabledClaudeHooks = disableVscodeClaudeHooks()
  }
  // A project install leaves no user-scope hooks to duplicate, so the setting a user-scope install turned off comes back; a value the user changed since is left alone.
  const restoredClaudeHooks = scope === 'project' && !vscodeHooksInstalled() && restoreVscodeClaudeHooks()
  return {
    mcpPath,
    instructionsPath,
    hooksConfigPath: hooks.configPath,
    alreadyInstalled: config.text === next && !guidanceChanged && !hooks.changed && !migratedFromUserScope && !disabledClaudeHooks && !restoredClaudeHooks,
    scope,
    migratedFromUserScope,
    disabledClaudeHooks,
    restoredClaudeHooks,
  }
}

export function uninstallVscode(opts: VscodeScopeOptions = {}): boolean {
  return withInstallScope(projectScopeRoot(opts), () => uninstallVscodeScoped(opts))
}

function uninstallVscodeScoped(opts: VscodeScopeOptions): boolean {
  assertProjectTargetsAreInTheProject(opts)
  const mcpPath = vscodeMcpPath(opts)
  let removed = false
  if (fs.existsSync(mcpPath)) {
    const config = readConfig(mcpPath)
    const servers = config.value['servers']
    if (servers !== undefined && (servers === null || typeof servers !== 'object' || Array.isArray(servers))) {
      throw new Error(`malformed VS Code MCP JSON at ${mcpPath}: servers must be an object`)
    }
    const entry = servers ? (servers as Record<string, unknown>)['token-goat'] : undefined
    if (servers && !isManagedServer(entry)) noteLeftServer(mcpPath, entry)
    if (servers && isManagedServer(entry)) {
      // Walking back the entry used to leave an empty `servers` object behind as a residue file. The sibling Visual Studio bridge already dropped the empty key and deleted what it had created; this is the same rule, including the part that matters most: a file left empty is only deleted when this install is the one that made it.
      const next = dropEmptyServers(updateConfig(config.text, undefined), mcpPath)
      if (/^\s*\{\s*\}\s*$/.test(next) && hasCreatedConfig(mcpPath)) {
        removeCreatedFile(mcpPath)
        if (opts.project === true) {
          removeEmptyDirInScope(path.dirname(mcpPath))
        }
      } else {
        backupFile(mcpPath)
        writeConfigText(mcpPath, next)
      }
      // The timestamped backups this bridge made for mcpPath are token-goat's own litter, so a full uninstall takes them with it. A migration is not a full uninstall and keeps them; see VscodeScopeOptions.keepBackups.
      if (opts.keepBackups !== true) removeCreatedBackups(mcpPath)
      removed = true
    }
  }
  const instructionsPath = vscodeInstructionsPath(opts)
  if (stripDelimitedBlock(instructionsPath, BEGIN, END, opts.keepBackups === true)) {
    removed = true
    // The personal file is one install created: once its block is gone and only the frontmatter install wrote is left, it goes too.
    if (opts.project !== true && readUserConfigFile(instructionsPath).trim() === USER_INSTRUCTIONS_FRONTMATTER.trim()) removeFileInScope(instructionsPath)
  }
  // Outside the branch above: a Visual Studio block that leaned on this gate has to carry the full gate itself, and it is stale whether or not this run found a block of ours to strip. Running it only on the success path left an uninstall that did nothing unable to heal one.
  if (opts.project === true) syncVisualStudioProjectGuidance(instructionsPath)
  // Leaves the hooks file in place while `install --copilot` still relies on it.
  if (releaseCopilotHooksFile(vscodeHooksDir(opts), 'vscode', opts.keepBackups === true)) removed = true
  // Last, so the hooks file above is already gone from the directory: a file or directory this install created leaves with it once nothing else is in it.
  if (opts.project === true) {
    removeCreatedIfEmpty(instructionsPath)
    removeCreatedIfEmpty(path.dirname(instructionsPath))
  }
  return removed
}

function isStrictJson(text: string): boolean {
  try {
    JSON.parse(stripBom(text))
    return true
  } catch {
    return false
  }
}

/** Removes empty deprecated `.vscode/mcp.json` residue if present. Same ownership rule as `uninstall --vscode`: only a file token-goat created (created-config ledger) is deleted, and the write is scope-confined so a symlinked .vscode cannot point the unlink outside the project. */
export function cleanupDeprecatedVscodeProjectMcp(projectRoot?: string): boolean {
  const root = path.resolve(projectRoot ?? process.cwd())
  return withInstallScope(root, () => {
    const projectMcp = path.join(root, '.vscode', 'mcp.json')
    if (!fs.existsSync(projectMcp)) return false
    // Read in the file's own encoding, and throw (naming the file) when it is not text, so nothing is deleted unread.
    const text = readUserConfigFile(projectMcp)
    // A comment a user typed is their own bytes, so only a file that is bare JSON residue is deleted.
    if (isResidueServersJson(text) && isStrictJson(text) && hasCreatedConfig(projectMcp)) {
      removeCreatedFile(projectMcp)
      removeEmptyDirInScope(path.dirname(projectMcp))
      removeCreatedBackups(projectMcp)
      return true
    }
    return false
  })
}

