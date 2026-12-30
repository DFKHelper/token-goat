/** Copilot CLI install/uninstall wiring. Hook configuration lives at `.github/hooks/token-goat.json` (project scope) or `~/.copilot/hooks/token-goat.json` (user scope). Hooks use direct `exec` and `args`: the verified native client when available, otherwise the absolute Node executable, shim, event, and optional entry path. The config is backed up before replacement to preserve user-edited fields. */
import { registerHookShim, removeHookShimPointer, removeLegacyShimPointer } from '../hook_pointer.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  ensureDirRecordingCreation,
  recordCreatedConfig,
  removeCreatedBackups,
  removeCreatedIfEmpty,
  takeCreatedConfig,
  undoCreatedOnFailure,
} from './created_configs.js'
import { removeHookTargetFile } from '../purge.js'
import { hookCommandFor, hookPowershellCommand, removeFileInScope } from '../util.js'
import { stripDelimitedBlock, upsertDelimitedBlock, writeIfDifferent } from '../util_config.js'
import { readUserConfigFile } from '../util_config.js'
import { keepEarlierEditedCopy, keepEditedHooksCopy } from '../plain_hook_command.js'
import { directHookGate, installEntryPath, plainWindowsPath, powershellHookLine, unwrapDirectHookGate } from '../process_util.js'
import { COPILOT_CLI_HOOK_SCRIPT } from './copilot_cli.js'
import { guardVersionOf } from '../hook_guard.js'
import { directExecEntriesInText, verifiedInstall } from '../hook_selftest.js'
import {
  nativeHookBinary,
  nativeHookCommandLine,
  nativeHookExecParts,
  refreshHookPointer,
  splitHookCommand,
  type WiredHookEntry,
} from '../native_hook.js'
import { buildGuidanceBlock } from './guidance_block.js'
import { assertProjectScopeTarget, projectScopeRoot, withInstallScope } from './project_scope_guard.js'
import { loadConfig } from '../config.js'
import { copilotCliCacheRoot, copilotCliMcpToolsDir, copilotCliUserRoot } from '../copilot_home.js'
import { copilotHooksOwnersPath, HOOKS_CONFIG_FILE, readCopilotHooksOwners, type CopilotHooksOwner } from './copilot_hooks_owners.js'
import {
  copilotMcpConfigPath,
  isCopilotMcpServerInstalled,
  uninstallCopilotMcpServer,
} from './copilot_mcp_install.js'
import { syncVisualStudioProjectGuidance } from './visualstudio_install.js'
import { stripBom } from '../jsonc_text.js'

/** Scope selector shared by every Copilot CLI path helper below, mirroring PiScopeOptions. */
export interface CopilotCliScopeOptions {
  /** When true, target the project-scoped `.github/hooks/` directory instead of the user-scoped `~/.copilot/hooks/` one. */
  local?: boolean
  /** Project root directory to use when `local` is true; defaults to `process.cwd()`. */
  projectRoot?: string
}

/** Copilot's own hook event names that this bridge implements (see copilot_cli.ts's COPILOT_TO_TG_EVENT). */
const COPILOT_CLI_HOOK_EVENTS = [
  'sessionStart',
  'preToolUse',
  'postToolUse',
  'preCompact',
  'agentStop',
  'subagentStop',
  'userPromptSubmitted',
  'postToolUseFailure',
  'subagentStart',
] as const
/** Keys written only while VS Code shares the file (copilot_cli.ts's VSCODE_ONLY_TO_TG_EVENT). VS Code 1.137 reads a Copilot-format hooks file through its camelCase table first, which has no subagentStart, then accepts a key already spelled as its own PascalCase hook type (workbench.desktop.main.js: `iut(key) ?? eut(key)`), so its subagent hook needs `SubagentStart`. Copilot CLI 1.0.88's hook-key list is camelCase only, and the shim answers a Copilot payload on this key with nothing either way. */
const VSCODE_ONLY_HOOK_EVENTS = ['SubagentStart'] as const
type CopilotCliHookEvent = (typeof COPILOT_CLI_HOOK_EVENTS)[number] | (typeof VSCODE_ONLY_HOOK_EVENTS)[number]

interface CopilotCommandHookEntry {
  type: 'command'
  /** Legacy field: the host uses it only if bash and powershell are absent, so a guarded pair hides it. */
  command?: string
  bash: string
  powershell: string
  exec?: never
  args?: never
  timeoutSec: number
  allowedEnvVars?: string[]
}

interface CopilotDirectExecHookEntry {
  type: 'command'
  exec: string
  args: string[]
  command?: never
  bash?: never
  powershell?: never
  timeoutSec: number
  allowedEnvVars?: string[]
}

type CopilotHookEntry = CopilotCommandHookEntry | CopilotDirectExecHookEntry

/** The command fields one hook entry carries: the guarded shell pair, or a direct gate's exec and args. */
type CopilotHookFields = Pick<CopilotCommandHookEntry, 'bash' | 'powershell'> | Pick<CopilotDirectExecHookEntry, 'exec' | 'args'>

interface CopilotCliConfig {
  version: 1
  hooks: Partial<Record<CopilotCliHookEvent, CopilotHookEntry[]>>
}

export { copilotCliCacheRoot, copilotCliMcpToolsDir, copilotCliUserRoot }
export { copilotHooksOwnersPath, readCopilotHooksOwners }

export function copilotCliUserHooksDir(): string {
  return path.join(copilotCliUserRoot(), 'hooks')
}

/** The project root with a Windows drive letter upper-cased. The hook command embeds the shim path, and the up-to-date check compares it byte for byte, so `c:/proj` and `C:/proj` (one directory on NTFS) must not be two different installs. Upper case matches what cmd.exe and PowerShell report, so an existing file written from a normal cwd stays current. */
export function canonicalProjectRoot(projectRoot: string): string {
  return process.platform === 'win32' ? projectRoot.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : projectRoot
}

export function copilotCliProjectHooksDir(projectRoot?: string): string {
  return path.join(canonicalProjectRoot(projectRoot ?? process.cwd()), '.github', 'hooks')
}

export function copilotCliHooksDir(opts: CopilotCliScopeOptions = {}): string {
  return opts.local === true ? copilotCliProjectHooksDir(opts.projectRoot) : copilotCliUserHooksDir()
}

export function copilotCliConfigPath(opts: CopilotCliScopeOptions = {}): string {
  return path.join(copilotCliHooksDir(opts), HOOKS_CONFIG_FILE)
}

export function copilotCliScriptPath(opts: CopilotCliScopeOptions = {}): string {
  return path.join(copilotCliHooksDir(opts), HOOKS_SCRIPT_FILE)
}
registerHookShim('copilot_cli', () => copilotCliScriptPath())

// Copilot CLI reads custom instructions from `~/.copilot/copilot-instructions.md` (user scope) and `<repo>/.github/copilot-instructions.md` (project scope) -- the same repository-custom-instructions filename GitHub Copilot uses across its surfaces. The instructions file therefore lives one directory up from the scope's hooks dir: `~/.copilot/hooks` -> `~/.copilot/copilot-instructions.md`, and `<cwd>/.github/hooks` -> `<cwd>/.github/copilot-instructions.md`, so the existing `local` scope selector applies to it unchanged.
export function copilotCliInstructionsPath(opts: CopilotCliScopeOptions = {}): string {
  return path.join(path.dirname(copilotCliHooksDir(opts)), 'copilot-instructions.md')
}

// Same generic markers the base Claude Code install writes into ~/.claude/CLAUDE.md, deliberately NOT a Copilot-specific pair: a real user's hand-written copilot-instructions.md already carries a token-goat block delimited by exactly these markers (copied from the CLAUDE.md convention), and the installer must upgrade that block in place, not append a second one beside it. The file is a separate path from CLAUDE.md, so there is no marker collision.
export const COPILOT_INSTRUCTIONS_BEGIN = '<!-- token-goat-begin -->'
export const COPILOT_INSTRUCTIONS_END = '<!-- token-goat-end -->'

/** The token-goat routing block for Copilot CLI, naming Copilot's own read tools in the conflict clause. */
function buildCopilotInstructionsBlock(): string {
  // Copilot's fallback parser can infer tool names from backtick-quoted prose when no `allowed-tools` frontmatter exists, so keep this surface free of inline code spans.
  return stripInlineCodeSpans(
    buildGuidanceBlock({
      beginMarker: COPILOT_INSTRUCTIONS_BEGIN,
      endMarker: COPILOT_INSTRUCTIONS_END,
      fallbackToolClause:
        "Copilot CLI's native `view`, `grep`, and `glob` tools (with PowerShell commands `Get-Content`/`Select-String` as search fallbacks)",
      gdrive: loadConfig().gdrive?.enabled ?? false,
    }),
  )
}

function stripInlineCodeSpans(text: string): string {
  return text.replace(/`([^`]+)`/g, '$1')
}

/** Idempotent merge-or-append of the token-goat block into the Copilot instructions file, preserving every byte outside the markers (the file is user-owned and hand-edited). Mirrors codex_install.ts's writeAgentsBlock. */
export function writeCopilotInstructionsBlock(p: string): boolean {
  const changed = upsertDelimitedBlock(p, COPILOT_INSTRUCTIONS_BEGIN, COPILOT_INSTRUCTIONS_END, buildCopilotInstructionsBlock())
  // A project file shared with install --visualstudio -p: its block shrinks to an addendum now that this gate is present. That rewrite is a change to the file in its own right, so it has to reach the caller: dropping it reported "already installed" on a run that had just rewritten the Visual Studio block.
  const visualStudioChanged = syncVisualStudioProjectGuidance(p)
  return changed || visualStudioChanged
}

function stripCopilotInstructionsBlock(p: string): boolean {
  const removed = stripDelimitedBlock(p, COPILOT_INSTRUCTIONS_BEGIN, COPILOT_INSTRUCTIONS_END)
  // A Visual Studio block that leaned on this gate now has to carry the full gate itself.
  if (removed) syncVisualStudioProjectGuidance(p)
  return removed
}

//

// limit: hook execution is capped at 60s; revisit if measured cold-start failures exceed that budget.
const HOOK_TIMEOUT_SEC = 60

/** Environment variables forwarded to hook processes by Copilot CLI. **VS Code ignores this field entirely** -- measured, not inferred. A probe hook run by VS Code 1.137.0 (2026-09-12) dumped its own `process.env` with the field set to exactly this list and again with the field absent: 122 keys both times, zero difference, and variables not on this list were present in both runs. So nothing in the VS Code path may assume the child environment is confined to these names; anything a VS Code hook needs from the environment has to be set by the shim itself (see `TOKEN_GOAT_VSCODE_HOOKS_DIR` in copilot_cli.ts, which is set that way for exactly this reason). Scope limit: this was measured for VS Code only. The field was written for the standalone Copilot CLI, which is untested here -- do not read the VS Code result as evidence about Copilot CLI. */
const ALLOWED_ENV_VARS = [
  'TRACEPARENT',
  'TRACESTATE',
  'COPILOT_HOME',
  'COPILOT_CACHE_HOME',
  'TOKEN_GOAT_LOG',
]

/** One entry's command fields: a direct gate when only Copilot CLI reads the file, else the shell pair. */
function copilotHookFieldsFor(
  scriptPath: string,
  event: CopilotCliHookEvent,
  owners: ReadonlySet<CopilotHooksOwner>,
  opts: { sync?: boolean } = {},
): CopilotHookFields {
  return (owners.has('vscode') ? undefined : copilotDirectGateFor(scriptPath, event, opts)) ?? copilotShellPairFor(scriptPath, event, opts)
}

/** The gate for one event: the native client, else Node and its shim; undefined when a word is unsafe. */
function copilotDirectGateFor(scriptPath: string, event: CopilotCliHookEvent, opts: { sync?: boolean }): { exec: string; args: string[] } | undefined {
  const entryPath = installEntryPath()
  const bin = nativeHookBinary(entryPath, opts)
  const native = bin === undefined ? undefined : nativeHookExecParts(bin, 'copilot_cli', scriptPath, event, entryPath)
  if (native !== undefined) return directHookGate(native.command, native.args, 'program')
  const script = plainWindowsPath(scriptPath)
  const entry = entryPath ? plainWindowsPath(entryPath) : undefined
  return directHookGate(plainWindowsPath(process.execPath), entry ? [script, event, entry] : [script, event], 'program-and-shim')
}

/** The guarded shell pair for one event, with the native client when it is wired, else the Node form. */
function copilotShellPairFor(scriptPath: string, event: CopilotCliHookEvent, opts: { sync?: boolean }): { bash: string; powershell: string } {
  const bin = nativeHookBinary(installEntryPath(), opts)
  const sh = nativeHookCommandLine('sh', bin, 'copilot_cli', scriptPath, event)
  const ps = nativeHookCommandLine('powershell', bin, 'copilot_cli', scriptPath, event)
  if (sh !== undefined && ps !== undefined) return { bash: sh, powershell: ps }
  return { bash: hookCommandFor(scriptPath, event), powershell: powershellHookLine(hookPowershellCommand(scriptPath, event)) }
}

/** Every entry in the Copilot CLI hook config token-goat owns at `opts`'s scope: direct `exec`/`args` words, or a `command` field split as that platform's default shell would (cmd.exe on Windows, sh elsewhere), plus whether the entry matches what this build writes for its event. Empty when the file is absent or does not parse. */
export function wiredCopilotHookWords(opts: CopilotCliScopeOptions = {}): WiredHookEntry[] {
  let config: Partial<CopilotCliConfig>
  try {
    config = JSON.parse(stripBom(fs.readFileSync(copilotCliConfigPath(opts), 'utf8'))) as Partial<CopilotCliConfig>
  } catch {
    return []
  }
  const scriptPath = copilotCliScriptPath(opts)
  const owners = readCopilotHooksOwners(copilotCliHooksDir(opts))
  const out: WiredHookEntry[] = []
  for (const [event, entries] of Object.entries(config?.hooks ?? {})) {
    const known = (COPILOT_CLI_HOOK_EVENTS as readonly string[]).includes(event) || (VSCODE_ONLY_HOOK_EVENTS as readonly string[]).includes(event)
    const hookEvent = known ? event as CopilotCliHookEvent : undefined
    const expected = hookEvent === undefined ? undefined : copilotHookFieldsFor(scriptPath, hookEvent, owners, { sync: false })
    const expectedDirect = expected !== undefined && 'exec' in expected ? expected : undefined
    const expectedShell = expected !== undefined && 'bash' in expected ? expected : undefined
    for (const h of Array.isArray(entries) ? entries : []) {
      if (typeof h?.exec === 'string') {
        const args = Array.isArray(h.args) && h.args.every((arg: unknown) => typeof arg === 'string') ? h.args : undefined
        const current =
          expectedDirect !== undefined &&
          h.type === 'command' &&
          h.exec === expectedDirect.exec &&
          args !== undefined &&
          args.length === expectedDirect.args.length &&
          args.every((arg, index) => arg === expectedDirect.args[index])
        const gate = unwrapDirectHookGate(h.exec, args ?? [])
        const words = gate === undefined ? [h.exec, ...(args ?? [])] : [gate.program, ...gate.argv]
        out.push({ words, current, guarded: gate !== undefined })
        continue
      }
      const own =
        typeof h?.command === 'string' ? h.command : process.platform === 'win32' ? h?.powershell : h?.bash
      if (typeof own !== 'string') continue
      // A legacy `command` field is never current: this build no longer writes that form.
      const current = expectedShell !== undefined && typeof h?.command !== 'string' && h.bash === expectedShell.bash && h.powershell === expectedShell.powershell
      const shell = typeof h?.command === 'string'
        ? (process.platform === 'win32' ? 'cmd' : 'sh')
        : (process.platform === 'win32' ? 'powershell' : 'sh')
      out.push({
        words: splitHookCommand(own, shell),
        current,
        guarded: [h.bash, h.powershell].every((c) => typeof c === 'string' && guardVersionOf(c) !== undefined),
      })
    }
  }
  return out
}

function buildConfig(scriptPath: string, owners: ReadonlySet<CopilotHooksOwner>): CopilotCliConfig {
  const hooks: Partial<Record<CopilotCliHookEvent, CopilotHookEntry[]>> = {}
  const events: readonly CopilotCliHookEvent[] = owners.has('vscode') ? [...COPILOT_CLI_HOOK_EVENTS, ...VSCODE_ONLY_HOOK_EVENTS] : COPILOT_CLI_HOOK_EVENTS
  for (const event of events) {
    hooks[event] = [
      {
        type: 'command',
        ...copilotHookFieldsFor(scriptPath, event, owners),
        timeoutSec: HOOK_TIMEOUT_SEC,
        allowedEnvVars: [...ALLOWED_ENV_VARS],
      },
    ]
  }
  return { version: 1, hooks }
}

export interface CopilotCliInstallResult {
  readonly configPath: string
  readonly scriptPath: string
  /** Path to the copilot-instructions.md that received the token-goat routing block. */
  readonly instructionsPath: string
  /** Legacy MCP config path when the managed entry remains installed; normally absent because user-scope installs remove it. */
  readonly mcpConfigPath?: string
  /** True when hooks and instructions were already up to date and no legacy MCP entry needed removal. */
  readonly alreadyInstalled: boolean
}

export type { CopilotHooksOwner }

export const HOOKS_SCRIPT_FILE = 'token-goat-shim.cjs'
export const LEGACY_HOOKS_SCRIPT_FILE = 'token-goat-shim.js'

/** Forwarder written to token-goat-shim.js for compatibility with running Copilot CLI sessions that cached the .js path at startup. Dynamic import is valid in both ESM and CJS across Node 12+. The shim answers `{}` and exits 0 on any failure of its own, because preToolUse fails closed; the catch keeps that promise when the shim cannot even be loaded. */
export const HOOKS_SCRIPT_FORWARDER = `#!/usr/bin/env node
// Forwarder for compatibility with cached hook definitions in running Copilot CLI sessions.
import('./token-goat-shim.cjs').catch(() => {
  try { process.stdout.write('{}') } catch {}
  process.exitCode = 0
});
`

/** Every file this module reads or writes inside `hooksDir`. Exported so a project-scope caller can run all three past `assertProjectScopeTarget` before any of them is opened, rather than re-deriving the names and drifting from the three `path.join` call sites below. */
export function copilotHooksFilePaths(hooksDir: string): readonly string[] {
  return [
    path.join(hooksDir, HOOKS_CONFIG_FILE),
    path.join(hooksDir, HOOKS_SCRIPT_FILE),
    path.join(hooksDir, LEGACY_HOOKS_SCRIPT_FILE),
    copilotHooksOwnersPath(hooksDir),
  ]
}

export interface CopilotHooksFileResult {
  readonly configPath: string
  readonly scriptPath: string
  /** True when the shim, the config, or the owner record had to be written. */
  readonly changed: boolean
}

/** Write the shared hooks config and shim into `hooksDir` and record `owner` as relying on them. */
export function installCopilotHooksFile(hooksDir: string, owner: CopilotHooksOwner): CopilotHooksFileResult {
  const owners = new Set<CopilotHooksOwner>([...readCopilotHooksOwners(hooksDir), owner])
  const result = undoCreatedOnFailure(copilotHooksFilePaths(hooksDir), () => verifiedInstall(
    [path.join(hooksDir, HOOKS_CONFIG_FILE)],
    () => installCopilotHooksFileUnverified(hooksDir, owner),
    { directExecEntriesInText: (raw) => directExecEntriesInText(raw, owners) },
  ))
  // Refresh once the shim is kept: pointer copies reach only existing shims, and a rolled-back shim must not be named.
  refreshHookPointer(installEntryPath())
  return result
}

/** Refuse, by file name, a hooks config that is present but not valid JSON; the install never replaces bytes it cannot parse. */
function refuseMalformedHooksConfig(configPath: string): void {
  const raw = readUserConfigFile(configPath)
  if (raw === '') return
  try {
    JSON.parse(raw)
  } catch {
    throw new Error(`malformed Copilot hooks config at ${configPath}: refusing to overwrite it; fix or remove the file, then run the install again`)
  }
}

function installCopilotHooksFileUnverified(hooksDir: string, owner: CopilotHooksOwner): CopilotHooksFileResult {
  const configPath = path.join(hooksDir, HOOKS_CONFIG_FILE)
  const scriptPath = path.join(hooksDir, HOOKS_SCRIPT_FILE)
  const legacyScriptPath = path.join(hooksDir, LEGACY_HOOKS_SCRIPT_FILE)
  refuseMalformedHooksConfig(configPath)
  // Read before the config is written, so a legacy file with no sidecar is still credited to Copilot.
  const owners = readCopilotHooksOwners(hooksDir)
  owners.add(owner)
  // Built before any write below, so an unquotable hook path refuses with nothing written.
  const desiredText = JSON.stringify(buildConfig(scriptPath, owners), null, 2) + '\n'
  // Recorded when this call makes them, so releasing the last owner can take away a hooks directory, and the `.github` or Copilot home above it, that only token-goat's files were ever in.
  ensureDirRecordingCreation(path.dirname(hooksDir))
  ensureDirRecordingCreation(hooksDir)

  // The shim is a generated, never-user-edited file: keep it in sync with the running token-goat version on every install call, independent of whether the hook config itself needs any change (mirrors installCodex()). Both the primary .cjs shim (immune to "type": "module" in package.json) and the .js forwarder (for running sessions with cached .js hook commands) are written.
  const scriptChanged = writeIfDifferent(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
  const legacyScriptChanged = writeIfDifferent(legacyScriptPath, HOOKS_SCRIPT_FORWARDER)
  // 2.9.36 and earlier left a pointer copy named hook-entry.json here, which Copilot CLI logs as an invalid hook config.
  removeLegacyShimPointer(hooksDir)
  const configChanged = writeIfDifferent(configPath, desiredText, true)
  // Recorded on every install, not only on creation: the question this answers later is "did an install on THIS machine put that hooks file there", and vscode_duplicate.ts asks it before a user-scope hook copy is allowed to stand down for a project-scope one. A repository can commit `.github/hooks/token-goat.json` itself; nothing on disk in the clone can tell the two apart, so the discriminator has to live outside the clone.
  recordCreatedConfig(configPath)

  const ownersChanged = writeIfDifferent(copilotHooksOwnersPath(hooksDir), [...owners].sort().join('\n') + '\n')
  return { configPath, scriptPath, changed: scriptChanged || legacyScriptChanged || configChanged || ownersChanged }
}

/** Drop `owner` from `hooksDir`, deleting the config and shim once no owner is left. Returns true when anything changed. A Copilot uninstall with no sidecar and no owner on record still removes a stray config or shim, which is what uninstall did before owners were tracked. */
export function releaseCopilotHooksFile(hooksDir: string, owner: CopilotHooksOwner, keepBackups = false): boolean {
  const ownersPath = copilotHooksOwnersPath(hooksDir)
  const hadSidecar = fs.existsSync(ownersPath)
  // Unknown owners mean the file may still be in use by the other harness, so it stays and the reason is printed.
  let unreadable: string | undefined
  const owners = readCopilotHooksOwners(hooksDir, (code) => {
    unreadable = code
  })
  if (unreadable !== undefined) {
    process.stderr.write(`[token-goat] kept ${hooksDir}: its owners record could not be read (${unreadable}), so hooks still in use by another install are not removed\n`)
    return false
  }
  if (!owners.has(owner) && (hadSidecar || owner !== 'copilot')) return false
  owners.delete(owner)
  if (owners.size > 0) {
    // A pointer-shaped legacy hook-entry.json goes even while another owner keeps the config.
    removeLegacyShimPointer(hooksDir)
    writeIfDifferent(ownersPath, [...owners].sort().join('\n') + '\n')
    // The remaining owner's key set can differ from the shared one (VS Code alone reads SubagentStart), so the config is rewritten for who is left.
    const configPath = path.join(hooksDir, HOOKS_CONFIG_FILE)
    // A hook the user added is about to be rewritten away, so a copy of the file as it is goes first and survives the last owner leaving; the rewrite makes its own backup only when no copy was kept, so one edit leaves one copy.
    const copyKept = fs.existsSync(configPath) && keepEditedHooksCopy(configPath, 'copilot', { keepBackups, rewritten: true }) === 'kept'
    if (fs.existsSync(configPath)) writeIfDifferent(configPath, JSON.stringify(buildConfig(path.join(hooksDir, HOOKS_SCRIPT_FILE), owners), null, 2) + '\n', !copyKept)
    return true
  }
  const copyOutcome = keepEditedHooksCopy(path.join(hooksDir, HOOKS_CONFIG_FILE), 'copilot', { keepBackups })
  // A copy that could not be made leaves every backup in place, the earlier ones included, so the older copies are not sorted either.
  const editedCopyKept = copyOutcome !== 'none' || (!keepBackups && keepEarlierEditedCopy(path.join(hooksDir, HOOKS_CONFIG_FILE), 'copilot'))
  const configRemoved = removeFileInScope(path.join(hooksDir, HOOKS_CONFIG_FILE))
  // The timestamped backups of this config are token-goat's own litter, so they leave with it -- unless the caller is a migration, which is an install and must leave every recovery copy it just made in place. See stripDelimitedBlock's own keepBackups for the same distinction.
  if (!keepBackups && !editedCopyKept) removeCreatedBackups(path.join(hooksDir, HOOKS_CONFIG_FILE))
  // And the ledger entry recorded at install: the file is gone, so "this machine put it there" must stop being true, or a repository could later drop its own file at that path and inherit the answer.
  takeCreatedConfig(path.join(hooksDir, HOOKS_CONFIG_FILE))
  const scriptRemoved = removeHookTargetFile(path.join(hooksDir, HOOKS_SCRIPT_FILE))
  const legacyScriptRemoved = removeHookTargetFile(path.join(hooksDir, LEGACY_HOOKS_SCRIPT_FILE))
  // The copy beside a shim goes only once no shim is left: a shim another config still names keeps its copy.
  removeHookShimPointer([path.join(hooksDir, HOOKS_SCRIPT_FILE), path.join(hooksDir, LEGACY_HOOKS_SCRIPT_FILE)])
  const legacyPointer = removeLegacyShimPointer(hooksDir)
  const ownersRemoved = removeFileInScope(ownersPath)
  removeCreatedIfEmpty(hooksDir)
  return configRemoved || scriptRemoved || legacyScriptRemoved || legacyPointer || ownersRemoved
}

export function installCopilotCli(opts: CopilotCliScopeOptions = {}): CopilotCliInstallResult {
  return withInstallScope(projectScopeRoot(opts), () => installCopilotCliScoped(opts))
}

/** The hooks file, the shim and the instructions block at `opts`'s scope: the part of an install that is only ever restoring token-goat's own files. */
function syncCopilotHooksAndInstructions(opts: CopilotCliScopeOptions): { hooks: CopilotHooksFileResult; instructionsChanged: boolean } {
  const hooks = installCopilotHooksFile(copilotCliHooksDir(opts), 'copilot')
  const instructionsPath = copilotCliInstructionsPath(opts)
  const instructionsExisted = fs.existsSync(instructionsPath)
  const instructionsChanged = writeCopilotInstructionsBlock(instructionsPath)
  if (!instructionsExisted) recordCreatedConfig(instructionsPath)
  return { hooks, instructionsChanged }
}

/** What `doctor --repair` runs on a stale Copilot CLI install: re-sync the hooks file, shim and instructions block at one scope, and nothing more. A full install also merges the MCP server entry (which throws on a `token-goat` entry the user wrote, and re-adds one the user removed) and, in user scope, adds the block to a project instructions file in the working directory; a repair must not add pieces the user never installed. Returns true when anything was rewritten. */
export function repairCopilotCliHooks(opts: CopilotCliScopeOptions = {}): boolean {
  return withInstallScope(projectScopeRoot(opts), () => {
    // A hooks file only `install --vscode` relies on is refreshed for that owner alone: no owner is added and no instructions block is written.
    const owners = readCopilotHooksOwners(copilotCliHooksDir(opts))
    if (owners.has('vscode') && !owners.has('copilot')) return installCopilotHooksFile(copilotCliHooksDir(opts), 'vscode').changed
    const { hooks, instructionsChanged } = syncCopilotHooksAndInstructions(opts)
    return hooks.changed || instructionsChanged
  })
}

function installCopilotCliScoped(opts: CopilotCliScopeOptions): CopilotCliInstallResult {
  const instructionsPath = copilotCliInstructionsPath(opts)
  // First: removes a token-goat-written MCP entry; a foreign entry is left alone.
  const userScope = opts.local !== true
  // A linked project .github is refused before the first write, so a refused install leaves no half-written hook or MCP entry.
  const projectRoot = path.resolve(opts.projectRoot ?? process.cwd())
  const projectInstructions = copilotCliInstructionsPath({ local: true, projectRoot })
  if (userScope && fs.existsSync(projectInstructions)) assertProjectScopeTarget(projectInstructions, projectRoot)
  // Checked before the first write, which is the hooks file (it may refuse a malformed config), so a refused install leaves the MCP entry alone.
  const scopeDir = path.dirname(instructionsPath)
  const scopeDirExisted = fs.existsSync(scopeDir)
  const { hooks, instructionsChanged: scopeInstructionsChanged } = syncCopilotHooksAndInstructions(opts)
  let instructionsChanged = scopeInstructionsChanged
  // Copilot CLI has native hooks available, so token-goat does not load or install MCP for it. If an MCP entry was previously installed, remove it so Copilot CLI uses hooks instead of MCP.
  const mcpChanged = userScope && isCopilotMcpServerInstalled() ? uninstallCopilotMcpServer() : false
  if (!scopeDirExisted && fs.existsSync(scopeDir)) recordCreatedConfig(scopeDir)

  // In user scope, also synchronize an existing project-level instructions file if present in the workspace
  if (userScope) {
    if (fs.existsSync(projectInstructions)) {
      // The project file is confined to the project even in user scope, so a linked .github cannot redirect the write out of it.
      const projectChanged = withInstallScope(projectRoot, () => writeCopilotInstructionsBlock(projectInstructions))
      if (projectChanged) instructionsChanged = true
    }
  }

  return {
    configPath: hooks.configPath,
    scriptPath: hooks.scriptPath,
    instructionsPath,
    ...(userScope && isCopilotMcpServerInstalled() ? { mcpConfigPath: copilotMcpConfigPath() } : {}),
    alreadyInstalled: !hooks.changed && !instructionsChanged && !mcpChanged,
  }
}

// Scoped here rather than on the exported `uninstallCopilotCli` below, because the plain form deliberately sweeps BOTH scopes in one call: each sweep has to declare its own confinement.
function uninstallCopilotCliScope(opts: CopilotCliScopeOptions): boolean {
  return withInstallScope(projectScopeRoot(opts), () => uninstallCopilotCliScopeInner(opts))
}

function uninstallCopilotCliScopeInner(opts: CopilotCliScopeOptions): boolean {
  // The hooks file stays while `install --vscode` still relies on it; see CopilotHooksOwner.
  let removedAny = releaseCopilotHooksFile(copilotCliHooksDir(opts), 'copilot')
  // The instructions file is user-owned: strip only the delimited block and preserve everything else. The file itself goes only when this machine's install created it and the block was all that was ever in it (mirrors uninstallClaudeMd).
  const instructionsPath = copilotCliInstructionsPath(opts)
  if (stripCopilotInstructionsBlock(instructionsPath)) {
    removedAny = true
  }
  removeCreatedIfEmpty(instructionsPath)
  // Copilot reads MCP servers only from the user-scope file, so only the user-scope sweep removes the entry, and `uninstall --copilot --local` leaves it.
  if (opts.local !== true && uninstallCopilotMcpServer()) {
    removedAny = true
  }
  // Last, after the hooks, the instructions file and the MCP config have had their turn: the `.github` directory or Copilot home that held them goes only if install created it and nothing is left in it.
  removeCreatedIfEmpty(path.dirname(instructionsPath))
  return removedAny
}

// Uninstall is a cleanup operation, not a mirror of install's scope targeting: a plain `token-goat uninstall --copilot` (opts.local left unset) must remove the hook config wherever it actually is, not just the user scope, or a --local (project-scoped) install silently survives. Only when the caller explicitly asks for the local scope (opts.local === true) do we narrow to that one scope and leave a coexisting user-scoped install untouched (mirrors uninstallPi in ./pi_install.js).
export function uninstallCopilotCli(opts: CopilotCliScopeOptions = {}): boolean {
  if (opts.local === true) {
    return uninstallCopilotCliScope({ local: true })
  }
  const userRemoved = uninstallCopilotCliScope({ local: false })
  const localRemoved = uninstallCopilotCliScope({ local: true })
  return userRemoved || localRemoved
}

export function isCopilotCliInstalled(opts: CopilotCliScopeOptions = {}): boolean {
  // An install from before the shim was renamed has only the .js one, and its hooks still fire.
  const scriptPresent = fs.existsSync(copilotCliScriptPath(opts)) || fs.existsSync(path.join(copilotCliHooksDir(opts), LEGACY_HOOKS_SCRIPT_FILE))
  if (!fs.existsSync(copilotCliConfigPath(opts)) || !scriptPresent) {
    return false
  }
  // A hooks file only `install --vscode` put there is not a Copilot CLI install.
  if (!readCopilotHooksOwners(copilotCliHooksDir(opts)).has('copilot')) return false
  let instructions: string
  try {
    instructions = fs.readFileSync(copilotCliInstructionsPath(opts), 'utf8')
  } catch {
    return false
  }
  return instructions.includes(COPILOT_INSTRUCTIONS_BEGIN) && instructions.includes(COPILOT_INSTRUCTIONS_END)
}
