/** pi (pi-coding-agent) install / uninstall writer. `token-goat install --pi` drops a TypeScript extension file for pi in addition to the base Claude Code install (see README's "pi users" section: "The `--pi` flag patches Claude Code and drops a TypeScript extension into pi's global extensions directory"). This module only ever touches the one extension file path below -- the base Claude Code writer in `../install.ts` is unaffected and is always run separately by the caller, exactly like `../bridges/codex_install.ts`'s `installCodex`. Two install targets, both writing the exact same {@link PI_EXTENSION_SCRIPT} content: - Global: `~/.pi/agent/extensions/token-goat.ts`. pi auto-discovers this on its next launch (README: "approve the project-trust prompt the first time"). - Project-local (`opts.local: true`): `<project>/.pi/extensions/token-goat.ts` -- note this path has no `agent/` segment, unlike the global one. Verified against both README sections that document it ("pi users" prose: "This writes `.pi/extensions/token-goat.ts` in the current project only"; the "What gets installed?" table: "A project-local install writes `<project>/.pi/extensions/token-goat.ts` instead") -- the two agree, no discrepancy to reconcile. Unlike Codex's `config.toml` (structured TOML, merged entry-by-entry via `smol-toml`, `.bak`'d before every in-place edit) or its `AGENTS.md` (a delimited block inside a larger user-owned file), the pi extension is a single whole file with no merge target: pi loads it as one complete module, so there is nothing to merge into. README describes it as "a normal pi extension" that "pi auto-discovers" -- i.e. a generated, versioned artifact analogous to Codex's `token-goat-shim.cjs` (which `installCodex` also rewrites unconditionally on every call, comment: "a generated, never-user-edited file: keep it in sync with the running token-goat version on every install call"), not a file users are expected to hand-edit. {@link installPi} therefore always overwrites on a genuine content difference (upgraded template, or a user's local edits) with no `.bak` and no confirmation prompt -- there being no structured merge to preserve, a backup would just be a second stale copy to clean up later. It still keeps installs idempotent by skipping the write (and reporting `alreadyInstalled: true`) when the file on disk is already byte-identical to the current template, so a repeat `install --pi` does not touch the file's mtime for no reason. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { recordCreatedBy, removeCreatedTree } from './created_configs.js'
import { installSingleFilePlugin, isSingleFilePluginStale, uninstallSingleFilePlugin } from '../util.js'
import { PI_EXTENSION_SCRIPT } from './pi.js'
import { projectScopeRoot, withInstallScope } from './project_scope_guard.js'

/** Options shared by {@link installPi}, {@link uninstallPi}, and {@link isPiInstalled}. */
export interface PiScopeOptions {
  /** When true, target the project-local extension path instead of the global one. */
  local?: boolean
}

/** Absolute path to the global pi extension file: `~/.pi/agent/extensions/token-goat.ts`, or `extensions/token-goat.ts` inside `$PI_CODING_AGENT_DIR` when that is set and non-empty (pi's config directory when it is not `~/.pi/agent`, https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/CHANGELOG.md). */
export function piGlobalExtensionPath(): string {
  const agentDir = process.env['PI_CODING_AGENT_DIR']
  return path.join(agentDir !== undefined && agentDir !== '' ? path.resolve(agentDir) : path.join(os.homedir(), '.pi', 'agent'), 'extensions', 'token-goat.ts')
}

/** Absolute path to the project-local pi extension file: `<project>/.pi/extensions/token-goat.ts` (no `agent/` segment -- see the module doc comment above for why this differs from the global path). */
export function piLocalExtensionPath(): string {
  return path.join(process.cwd(), '.pi', 'extensions', 'token-goat.ts')
}

/** Resolve the target extension path for the given scope options. */
export function piExtensionPath(opts: PiScopeOptions = {}): string {
  return opts.local === true ? piLocalExtensionPath() : piGlobalExtensionPath()
}

/** Sidecar JSON file, written next to the extension, carrying the absolute path to the token-goat CLI entry that was running at install time (`process.argv[1]`). The extension has no per-invocation command line to bake this into the way Codex/Copilot's generated hook commands do (pi loads it once as a module), so `callHook`'s `resolveEntryPath()` reads this file at runtime instead, to invoke that entry directly via `process.execPath` rather than depending on PATH resolution for a bare `token-goat` lookup. */
export function piEntrySidecarPath(opts: PiScopeOptions = {}): string {
  return path.join(path.dirname(piExtensionPath(opts)), 'token-goat-entry.json')
}

/** Outcome of an {@link installPi} call. */
export interface PiInstallResult {
  readonly extensionPath: string
  /** True when the file on disk was already byte-identical to the current template (no write needed). */
  readonly alreadyInstalled: boolean
}

/** Install the pi extension: write {@link PI_EXTENSION_SCRIPT} to the resolved path (global by default, project-local when `opts.local` is true). Idempotent and always-overwrite-on-difference (see module doc comment for why this file has no merge/backup logic, unlike Codex's `config.toml`): a missing or stale file is written unconditionally; a file already byte-identical to the current template is left untouched and reported as `alreadyInstalled: true`. */
export function installPi(opts: PiScopeOptions = {}): PiInstallResult {
  return withInstallScope(projectScopeRoot(opts), () => {
    const extensionPath = piExtensionPath(opts)
    const { alreadyInstalled } = recordCreatedBy([extensionPath, piEntrySidecarPath(opts)], () => installSingleFilePlugin(extensionPath, piEntrySidecarPath(opts), PI_EXTENSION_SCRIPT))
    return { extensionPath, alreadyInstalled }
  })
}

/** Remove the pi extension file at the resolved path. Returns true when a file was actually present and removed; false when nothing was installed (no write occurs in that case). */
// Scoped per sweep, not on the exported entry point below, which deliberately visits BOTH scopes.
function uninstallPiScope(opts: PiScopeOptions): boolean {
  return withInstallScope(projectScopeRoot(opts), () => {
    const removed = uninstallSingleFilePlugin(piExtensionPath(opts), piEntrySidecarPath(opts))
    removeCreatedTree([piExtensionPath(opts), piEntrySidecarPath(opts)])
    return removed
  })
}

// Uninstall is a cleanup operation, not a mirror of install's scope targeting: a plain `token-goat uninstall --pi` (opts.local left unset) must remove the extension wherever it actually is, not just the global scope, or a --local install silently survives (the user has to remember to pass --local again at uninstall time, which they usually won't). Only when the caller explicitly asks for the local scope (opts.local === true) do we narrow to that one scope and leave a coexisting global install untouched.
export function uninstallPi(opts: PiScopeOptions = {}): boolean {
  if (opts.local === true) {
    return uninstallPiScope({ local: true })
  }
  const globalRemoved = uninstallPiScope({ local: false })
  const localRemoved = uninstallPiScope({ local: true })
  return globalRemoved || localRemoved
}

/** Is the pi extension currently present at the resolved path? Presence-only, mirroring how {@link isCodexInstalled} in `codex_install.ts` checks its own single-file shim script (`fs.existsSync`, not a content comparison) -- a present-but-outdated file still counts as installed, and {@link installPi} tops it up to the current template on the next call. */
export function isPiInstalled(opts: PiScopeOptions = {}): boolean {
  return fs.existsSync(piExtensionPath(opts))
}

/** Is an installed pi extension out of date (template or sidecar) in this scope? Read-only. */
export function isPiRewriteDue(opts: PiScopeOptions = {}): boolean {
  return isPiInstalled(opts) && isSingleFilePluginStale(piExtensionPath(opts), piEntrySidecarPath(opts), PI_EXTENSION_SCRIPT)
}
