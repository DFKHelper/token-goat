import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { displaySafePath } from '../paths.js'
import { stripDelimitedBlock, upsertDelimitedBlock } from '../util_config.js'
import { readUserConfigFile } from '../util_config.js'
import { recordCreatedBy, removeCreatedIfEmpty } from './created_configs.js'
import { buildGuidanceBlock } from './guidance_block.js'
import { assertProjectScopeTarget, withInstallScope } from './project_scope_guard.js'

export const AIDER_CONVENTIONS_BEGIN = '<!-- token-goat-aider-begin -->'
export const AIDER_CONVENTIONS_END = '<!-- token-goat-aider-end -->'

export interface AiderScopeOptions {
  readonly project?: boolean
  readonly user?: boolean
  readonly projectRoot?: string
}

export interface AiderInstallResult {
  readonly conventionsPath: string
  readonly alreadyInstalled: boolean
  readonly scope: 'project' | 'user'
  /** What the user still has to do: Aider loads no conventions file by itself, so this names the `read:` line unless the Aider config already names the file. */
  readonly notices: readonly string[]
}

/** The `read:` line Aider needs for the file, as a notice; empty when the Aider config in the same scope already names the file. */
function aiderReadNotices(scope: 'project' | 'user', root: string, conventionsPath: string): string[] {
  const configPath = scope === 'project' ? path.join(root, '.aider.conf.yml') : path.join(path.dirname(conventionsPath), '.aider.conf.yml')
  const fileName = path.basename(conventionsPath)
  try {
    if (fs.existsSync(configPath) && readUserConfigFile(configPath).includes(fileName)) return []
  } catch {
    // An unreadable config is treated as not naming the file, so the line is still shown.
  }
  const target = scope === 'project' ? displaySafePath(fileName) : displaySafePath(conventionsPath).replace(/\\/g, '/')
  return [`Aider does not load this file by itself: add the line "read: ${target}" to ${displaySafePath(configPath)}, or start Aider with --read ${target}.`]
}

export function resolveScope(options: AiderScopeOptions = {}): 'project' | 'user' {
  if (options.user === true || options.project === false) return 'user'
  if (options.project === true) return 'project'
  const root = options.projectRoot ?? process.cwd()
  if (
    fs.existsSync(path.join(root, '.aider.conf.yml')) ||
    fs.existsSync(path.join(root, '.aider.conventions.md')) ||
    fs.existsSync(path.join(root, 'CONVENTIONS.md'))
  ) {
    return 'project'
  }
  return 'user'
}

export function aiderProjectConventionsPath(projectRoot: string = process.cwd()): string {
  const customMd = path.join(projectRoot, '.aider.conventions.md')
  if (fs.existsSync(customMd)) return customMd
  return path.join(projectRoot, 'CONVENTIONS.md')
}

export function aiderUserConventionsPath(): string {
  return path.join(os.homedir(), '.aider.conventions.md')
}

export function aiderConventionsPath(options: AiderScopeOptions = {}): string {
  const scope = resolveScope(options)
  const root = options.projectRoot ?? process.cwd()
  return scope === 'project' ? aiderProjectConventionsPath(root) : aiderUserConventionsPath()
}

export function buildAiderGuidanceBlock(): string {
  return buildGuidanceBlock({
    beginMarker: AIDER_CONVENTIONS_BEGIN,
    endMarker: AIDER_CONVENTIONS_END,
    fallbackToolClause: "Aider's own file-reading, repomap, and chat commands",
  })
}

function installAiderScoped(options: AiderScopeOptions = {}): AiderInstallResult {
  const scope = resolveScope(options)
  const root = options.projectRoot ?? process.cwd()
  const conventionsPath = scope === 'project' ? aiderProjectConventionsPath(root) : aiderUserConventionsPath()

  if (scope === 'project') {
    assertProjectScopeTarget(conventionsPath, root)
  }

  const alreadyInstalled = fileHoldsAiderBlock(conventionsPath)
  // Refreshes the block on a reinstall; upsertDelimitedBlock writes nothing when the block is already current.
  recordCreatedBy([conventionsPath], () => upsertDelimitedBlock(conventionsPath, AIDER_CONVENTIONS_BEGIN, AIDER_CONVENTIONS_END, buildAiderGuidanceBlock()))

  return {
    conventionsPath,
    alreadyInstalled,
    scope,
    notices: aiderReadNotices(scope, root, conventionsPath),
  }
}

export function installAider(options: AiderScopeOptions = {}): AiderInstallResult {
  const scope = resolveScope(options)
  if (scope === 'project') {
    const root = options.projectRoot ?? process.cwd()
    return withInstallScope(root, () => installAiderScoped(options))
  }
  return installAiderScoped(options)
}

function uninstallAiderScoped(options: AiderScopeOptions = {}): boolean {
  const scope = resolveScope(options)
  const root = options.projectRoot ?? process.cwd()
  // Install writes to whichever of the two project files exists when it runs, so a block can sit in the one that is not chosen now (or in both).
  const candidates = scope === 'project' ? [path.join(root, 'CONVENTIONS.md'), path.join(root, '.aider.conventions.md')] : [aiderUserConventionsPath()]
  let any = false
  for (const conventionsPath of candidates) {
    if (scope === 'project') assertProjectScopeTarget(conventionsPath, root)
    if (!fs.existsSync(conventionsPath)) continue
    if (!stripDelimitedBlock(conventionsPath, AIDER_CONVENTIONS_BEGIN, AIDER_CONVENTIONS_END)) continue
    // Deleted only when this machine's install created the file and nothing but whitespace is left; a file the user already had stays.
    removeCreatedIfEmpty(conventionsPath)
    any = true
  }
  return any
}

export function uninstallAider(options: AiderScopeOptions = {}): boolean {
  if (options.user !== true && options.project === undefined) {
    // No scope named: remove from both, as uninstallCopilotCli does, so a project file does not outlive a plain uninstall.
    const userRemoved = uninstallAider({ ...options, user: true })
    const projectRemoved = uninstallAider({ ...options, project: true })
    return userRemoved || projectRemoved
  }
  const scope = resolveScope(options)
  if (scope === 'project') {
    const root = options.projectRoot ?? process.cwd()
    return withInstallScope(root, () => uninstallAiderScoped(options))
  }
  return uninstallAiderScoped(options)
}

function fileHoldsAiderBlock(conventionsPath: string): boolean {
  if (!fs.existsSync(conventionsPath)) return false
  try {
    return readUserConfigFile(conventionsPath).includes(AIDER_CONVENTIONS_BEGIN)
  } catch {
    return false
  }
}

/** True when a block sits in any file uninstall would strip: both project files in project scope, the home file in user scope. */
export function isAiderInstalled(options: AiderScopeOptions = {}): boolean {
  const scope = resolveScope(options)
  const root = options.projectRoot ?? process.cwd()
  const candidates = scope === 'project' ? [path.join(root, 'CONVENTIONS.md'), path.join(root, '.aider.conventions.md')] : [aiderUserConventionsPath()]
  return candidates.some(fileHoldsAiderBlock)
}
