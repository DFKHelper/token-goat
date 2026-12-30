import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { atomicWriteText, ensureDirSync, removeFileInScope } from '../util.js';
import { backupFile } from '../backup_files.js';
import { echoedValue } from '../hint_suggestion_guard.js';
import { readUserConfigFile } from '../util_config.js';
import { assertProjectScopeTarget, withInstallScope } from './project_scope_guard.js';

export const NEOVIM_GUIDANCE_BEGIN = '-- [[ TOKEN_GOAT_NEOVIM_BEGIN ]]';
export const NEOVIM_GUIDANCE_END = '-- [[ TOKEN_GOAT_NEOVIM_END ]]';

export interface NeovimScopeOptions {
  readonly project?: boolean;
  readonly projectRoot?: string;
}

export interface NeovimInstallResult {
  readonly configPath: string;
  readonly alreadyInstalled: boolean;
  readonly scope: 'user';
  /** Set when the project flag was given: Neovim never loads a plugin file from a project folder. */
  readonly note?: string;
}

/** The path an older version wrote; Neovim never loads it, so it is only ever removed. */
export function neovimProjectConfigPath(projectRoot: string = process.cwd()): string {
  return path.join(projectRoot, '.nvim', 'token-goat.lua');
}

export function neovimUserConfigPath(): string {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return path.join(home, 'AppData', 'Local', 'nvim', 'after', 'plugin', 'token-goat.lua');
  }
  return path.join(home, '.config', 'nvim', 'after', 'plugin', 'token-goat.lua');
}

function hasNeovimMarker(cfgPath: string): boolean {
  if (!fs.existsSync(cfgPath)) return false;
  try {
    return readUserConfigFile(cfgPath).includes('TOKEN_GOAT_NEOVIM_BEGIN');
  } catch {
    return false;
  }
}

/** True when the user file holds the block; with `project`, true when an older version's project file does. */
export function isNeovimInstalled(options: NeovimScopeOptions = {}): boolean {
  if (options.project === true) return hasNeovimMarker(neovimProjectConfigPath(options.projectRoot ?? process.cwd()));
  return hasNeovimMarker(neovimUserConfigPath());
}

export function buildNeovimLuaModule(): string {
  return [
    NEOVIM_GUIDANCE_BEGIN,
    '-- token-goat integration for Neovim (Avante.nvim, CopilotChat, CodeCompanion)',
    'local M = {}',
    '',
    'M.search = function(query)',
    '  local ok, res = pcall(function()',
    '    local done = vim.system({ "token-goat", "search", query, "--json" }, { text = true }):wait()',
    '    return vim.json.decode(done.stdout)',
    '  end)',
    '  if not ok or type(res) ~= "table" then',
    '    vim.notify("token-goat search failed", vim.log.levels.WARN)',
    '    return nil',
    '  end',
    '  return res',
    'end',
    '',
    'M.symbol = function(name)',
    '  local cmd = string.format("token-goat symbol %s", vim.fn.shellescape(name))',
    '  return vim.fn.system(cmd)',
    'end',
    '',
    'M.read_symbol = function(spec)',
    '  local cmd = string.format("token-goat read %s", vim.fn.shellescape(spec))',
    '  return vim.fn.system(cmd)',
    'end',
    '',
    '-- Register token-goat user commands in Neovim',
    'if vim.api and vim.api.nvim_create_user_command then',
    '  vim.api.nvim_create_user_command("TokenGoatSearch", function(opts)',
    '    local res = M.search(opts.args)',
    '    if res and res.results then',
    '      vim.notify(string.format("Found %d results for %s", #res.results, opts.args), vim.log.levels.INFO)',
    '    end',
    '  end, { nargs = 1 })',
    'end',
    '',
    'return M',
    NEOVIM_GUIDANCE_END,
  ].join('\n');
}

export function installNeovim(options: NeovimScopeOptions = {}): NeovimInstallResult {
  const cfgPath = neovimUserConfigPath();
  ensureDirSync(path.dirname(cfgPath));

  let alreadyInstalled = false;
  if (fs.existsSync(cfgPath)) {
    const existing = readUserConfigFile(cfgPath);
    // A file without the marker is the user's own: refuse before any backup or write, so it stays as it was.
    if (!existing.includes(NEOVIM_GUIDANCE_BEGIN)) {
      throw new Error(`Neovim Lua file ${echoedValue(cfgPath)} was not written by token-goat: it has no token-goat marker. Install left it untouched; move it aside or remove it, then run install again.`);
    }
    backupFile(cfgPath);
    alreadyInstalled = true;
  }

  const content = buildNeovimLuaModule();
  atomicWriteText(cfgPath, `${content}\n`, { flush: true });

  const note = options.project === true ? 'Neovim loads plugins only from your user config, so the Neovim integration was installed there and nothing was written into the project.' : undefined;
  return { configPath: cfgPath, alreadyInstalled, scope: 'user', ...(note === undefined ? {} : { note }) };
}

function removeMarkedLuaFile(cfgPath: string): boolean {
  if (!fs.existsSync(cfgPath)) return false;

  try {
    const raw = readUserConfigFile(cfgPath);
    if (!raw.includes(NEOVIM_GUIDANCE_BEGIN)) {
      return false; // Not a token-goat managed file
    }
    backupFile(cfgPath);
    removeFileInScope(cfgPath);
    return true;
  } catch (err: unknown) {
    // A file that is there but cannot be read or backed up may still hold the block, so this is a failure to report, not "nothing to remove".
    throw new Error(`Cannot remove the token-goat Neovim config at ${echoedValue(cfgPath)}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Removes the user file and, when an older version wrote one, the project file. */
export function uninstallNeovim(options: NeovimScopeOptions = {}): boolean {
  const root = options.projectRoot ?? process.cwd();
  const legacyPath = neovimProjectConfigPath(root);
  let removedLegacy = false;
  if (fs.existsSync(legacyPath)) {
    removedLegacy = withInstallScope(root, () => {
      assertProjectScopeTarget(legacyPath, root);
      return removeMarkedLuaFile(legacyPath);
    });
  }
  // A project-scope uninstall leaves the user's own folders alone, so it ends with the older project file.
  if (options.project === true) return removedLegacy;
  return removeMarkedLuaFile(neovimUserConfigPath()) || removedLegacy;
}
