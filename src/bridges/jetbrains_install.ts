import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ensureDirSync, extractErrorMessage } from '../util.js';
import { backupFile } from '../backup_files.js';
import { readUserConfigFile, userConfigText, writeConfigText, writeJsonSettings } from '../util_config.js';
import { recordCreatedBy, removeCreatedBackups, removeCreatedBackupsKeepingUserText, removeCreatedIfEmpty, removeCreatedTree } from './created_configs.js';
import { assertProjectScopeTarget, withInstallScope } from './project_scope_guard.js';
import { isDeepStrictEqual } from 'node:util';
import { bundledCliPath, managedServerEntry, mergeUserKeys, noteLeftServer } from './mcp_servers_json.js';
import { installNodePath } from '../process_util.js';
import { stripBom } from '../jsonc_text.js';
import { echoedValue } from '../hint_suggestion_guard.js'

/** What install and `doctor --probe` say for JetBrains: no JetBrains product reads the files this module once wrote, so nothing is wired. */
export const JETBRAINS_NOT_WIRED_MESSAGE =
  'Nothing is wired for JetBrains: token-goat has no hooks, MCP server or terminal filter for it today, so install wrote no file. See the JetBrains paragraph of the README.'

export const JETBRAINS_GUIDANCE_BEGIN ='<!-- TOKEN_GOAT_JETBRAINS_BEGIN -->';
export const JETBRAINS_GUIDANCE_END = '<!-- TOKEN_GOAT_JETBRAINS_END -->';

export interface JetbrainsScopeOptions {
  readonly project?: boolean;
  readonly projectRoot?: string;
}

export interface JetbrainsInstallResult {
  readonly mcpPath: string;
  readonly instructionsPath: string;
  readonly alreadyInstalled: boolean;
  readonly scope: 'project' | 'user';
}

function resolveScope(options: JetbrainsScopeOptions = {}): 'project' | 'user' {
  if (options.project === true) return 'project';
  const root = options.projectRoot ?? process.cwd();
  if (fs.existsSync(path.join(root, '.idea'))) return 'project';
  return 'user';
}

export function jetbrainsProjectMcpPath(projectRoot: string = process.cwd()): string {
  return path.join(projectRoot, '.idea', 'mcp.json');
}

export function jetbrainsUserMcpPath(): string {
  return path.join(os.homedir(), '.config', 'JetBrains', 'mcp.json');
}

export function jetbrainsInstructionsPath(scope: 'project' | 'user', projectRoot: string = process.cwd()): string {
  if (scope === 'project') {
    return path.join(projectRoot, '.idea', 'copilot-instructions.md');
  }
  return path.join(os.homedir(), '.config', 'JetBrains', 'copilot-instructions.md');
}

export function isJetbrainsInstalled(options: JetbrainsScopeOptions = {}): boolean {
  const scope = resolveScope(options);
  const root = options.projectRoot ?? process.cwd();
  const mcpPath = scope === 'project' ? jetbrainsProjectMcpPath(root) : jetbrainsUserMcpPath();
  if (!fs.existsSync(mcpPath)) return false;
  try {
    const raw = readUserConfigFile(mcpPath);
    const parsed = JSON.parse(stripBom(raw));
    return Boolean(parsed.mcpServers?.['token-goat']);
  } catch {
    return false;
  }
}

export function buildJetbrainsGuidanceBlock(): string {
  return [
    JETBRAINS_GUIDANCE_BEGIN,
    '## token-goat: JetBrains Suite & Copilot Integration',
    'Before reading or searching full files, run token-goat commands to reduce token burn:',
    '- `token-goat symbol <name>`: Resolve definitions without loading whole files.',
    '- `token-goat read "file::symbol"`: Read only the targeted function or class.',
    '- `token-goat section "file::Heading"`: Extract targeted documentation or sections.',
    '- `token-goat search <query>`: Run parallel multi-angle search across symbols, headings, and text.',
    '- `token-goat outline <file>`: Inspect structure before reading full content.',
    JETBRAINS_GUIDANCE_END,
  ].join('\n');
}

/** True for an entry token-goat wrote for JetBrains: `args` is exactly `[<...>/token-goat.mjs, 'mcp-serve']` and `env` names the JetBrains harness. A `token-goat` entry the user wrote does not match, so install refuses it and uninstall leaves it alone. */
function isJetbrainsManagedServer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const args = entry['args'];
  const env = entry['env'];
  return (
    Array.isArray(args) &&
    args.length === 2 &&
    typeof args[0] === 'string' &&
    path.basename(args[0]).toLowerCase() === 'token-goat.mjs' &&
    args[1] === 'mcp-serve' &&
    typeof env === 'object' &&
    env !== null &&
    !Array.isArray(env) &&
    (env as Record<string, unknown>)['TOKEN_GOAT_HARNESS_OVERRIDE'] === 'jetbrains'
  );
}

/** The command and bundle path of the token-goat entry in a JetBrains `mcp.json`, or null when the file holds none or cannot be read. */
export function jetbrainsManagedEntry(mcpPath: string): { command: string; bundlePath: string } | null {
  const entry = managedServerEntry(mcpPath, 'JetBrains', 'mcpServers', isJetbrainsManagedServer);
  if (entry === null) return null;
  const command = entry['command'];
  return { command: typeof command === 'string' ? command : '', bundlePath: (entry['args'] as string[])[0] ?? '' };
}

function installJetbrainsScoped(options: JetbrainsScopeOptions = {}): JetbrainsInstallResult {
  const scope = resolveScope(options);
  const root = options.projectRoot ?? process.cwd();
  const mcpPath = scope === 'project' ? jetbrainsProjectMcpPath(root) : jetbrainsUserMcpPath();
  const instrPath = jetbrainsInstructionsPath(scope, root);

  if (scope === 'project') {
    assertProjectScopeTarget(mcpPath, root);
    assertProjectScopeTarget(instrPath, root);
  }

  let alreadyInstalled = false;
  let currentConfig: Record<string, unknown> = {};

  if (fs.existsSync(mcpPath)) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(mcpPath);
    } catch (err: unknown) {
      throw new Error(`Failed to read JetBrains MCP configuration at ${echoedValue(mcpPath)}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    // Decoded in the file's own encoding, so a Windows-1252 value is written back as the same byte.
    const raw = userConfigText(bytes);
    if (raw === undefined) throw new Error(`Cannot modify JetBrains MCP configuration at ${echoedValue(mcpPath)}: the file is not readable as text. Fix or remove the file manually.`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(raw));
    } catch (err: unknown) {
      throw new Error(`Cannot modify JetBrains MCP configuration at ${mcpPath}: file contains invalid JSON. Please fix or remove the file manually.`, { cause: err });
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Cannot modify JetBrains MCP configuration at ${mcpPath}: root JSON must be an object.`);
    }
    currentConfig = parsed as Record<string, unknown>;
    const existingServers = currentConfig['mcpServers'];
    if (existingServers !== undefined) {
      if (typeof existingServers !== 'object' || existingServers === null || Array.isArray(existingServers)) {
        throw new Error(`Cannot modify JetBrains MCP configuration at ${mcpPath}: 'mcpServers' must be a JSON object.`);
      }
      const existingEntry = (existingServers as Record<string, unknown>)['token-goat'];
      if (existingEntry !== undefined) {
        if (!isJetbrainsManagedServer(existingEntry)) {
          throw new Error(`Cannot modify JetBrains MCP configuration at ${mcpPath}: 'mcpServers.token-goat' is an entry token-goat did not write. Rename or remove it, then install again.`);
        }
        alreadyInstalled = true;
      }
    }
  }

  // Register token-goat MCP server for JetBrains
  const mcpServers = (currentConfig['mcpServers'] as Record<string, unknown> | undefined) ?? {};
  const existingEntry = mcpServers['token-goat'];
  const nextEntry = mergeUserKeys(existingEntry, {
    command: installNodePath(),
    args: [bundledCliPath(), 'mcp-serve'],
    env: {
      TOKEN_GOAT_HARNESS_OVERRIDE: 'jetbrains',
    },
  });
  mcpServers['token-goat'] = nextEntry;

  // Written (and backed up) only when the entry changes, so a repeat run does not push the copy of the original out of the kept backups.
  if (!isDeepStrictEqual(existingEntry, nextEntry)) {
    recordCreatedBy([mcpPath], () => writeJsonSettings(mcpPath, { ...currentConfig, mcpServers }));
  }

  // Update or write JetBrains Copilot instructions
  const instrDir = path.dirname(instrPath);
  ensureDirSync(instrDir);

  const guidanceBlock = buildJetbrainsGuidanceBlock();
  const instrExisted = fs.existsSync(instrPath);
  const priorContent = instrExisted ? readUserConfigFile(instrPath) : '';
  let instrContent = priorContent;

  if (instrContent.includes(JETBRAINS_GUIDANCE_BEGIN)) {
    const regex = new RegExp(`${JETBRAINS_GUIDANCE_BEGIN}[\\s\\S]*?${JETBRAINS_GUIDANCE_END}`, 'g');
    instrContent = instrContent.replace(regex, () => guidanceBlock);
  } else {
    instrContent = instrContent ? `${instrContent.trimEnd()}\n\n${guidanceBlock}\n` : `${guidanceBlock}\n`;
  }

  if (!instrExisted || instrContent !== priorContent) {
    if (instrExisted) backupFile(instrPath);
    recordCreatedBy([instrPath], () => writeConfigText(instrPath, instrContent));
  }

  return {
    mcpPath,
    instructionsPath: instrPath,
    alreadyInstalled,
    scope,
  };
}

// No longer called by `install`: it lays down the files an older release wrote, which the uninstall tests need as fixtures.
export function installJetbrains(options: JetbrainsScopeOptions = {}): JetbrainsInstallResult {
  const scope = resolveScope(options);
  if (scope === 'project') {
    const root = options.projectRoot ?? process.cwd();
    return withInstallScope(root, () => installJetbrainsScoped(options));
  }
  return installJetbrainsScoped(options);
}

function uninstallJetbrainsScoped(options: JetbrainsScopeOptions = {}): boolean {
  const scope = resolveScope(options);
  const root = options.projectRoot ?? process.cwd();
  const mcpPath = scope === 'project' ? jetbrainsProjectMcpPath(root) : jetbrainsUserMcpPath();
  const instrPath = jetbrainsInstructionsPath(scope, root);

  if (scope === 'project') {
    assertProjectScopeTarget(mcpPath, root);
    assertProjectScopeTarget(instrPath, root);
  }

  let uninstalled = false;

  // Read as install reads it: a file that is there but cannot be read or parsed may still register token-goat's server, so uninstall stops here with it and the instructions block as they were, rather than pass over it without a word and strip the block.
  const refuse = (problem: string, detail?: string): Error =>
    new Error(`JetBrains MCP configuration ${echoedValue(mcpPath)} is unreadable: it ${problem}. Uninstall left it and the Copilot instructions block untouched; fix the file and run uninstall again.${detail === undefined ? '' : ` (${detail})`}`);
  let raw: string | undefined;
  try {
    raw = userConfigText(fs.readFileSync(mcpPath));
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    // Only an absent file is nothing to remove; see install.ts's readSettings.
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw refuse('exists but cannot be read', code ?? extractErrorMessage(err));
  }
  if (raw === undefined && fs.existsSync(mcpPath)) throw refuse('exists but is not readable as text');
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(raw));
    } catch (err: unknown) {
      throw refuse('exists but contains invalid JSON', extractErrorMessage(err));
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw refuse('does not contain a JSON object at the top level');
    const servers = (parsed as Record<string, unknown>)['mcpServers'] as Record<string, unknown> | undefined;
    const isMap = servers !== undefined && servers !== null && typeof servers === 'object' && !Array.isArray(servers);
    if (isMap && !isJetbrainsManagedServer(servers['token-goat'])) noteLeftServer(mcpPath, servers['token-goat']);
    if (servers && isMap && isJetbrainsManagedServer(servers['token-goat'])) {
      delete servers['token-goat'];
      writeJsonSettings(mcpPath, parsed);
      // A file install created that now holds only the empty mcpServers stub is removed; the ledger, not emptiness, decides.
      removeCreatedIfEmpty(mcpPath);
      uninstalled = true;
    }
  }

  let instructionsError: unknown;
  if (fs.existsSync(instrPath)) {
    try {
      const raw = readUserConfigFile(instrPath);
      if (raw.includes(JETBRAINS_GUIDANCE_BEGIN)) {
        backupFile(instrPath);
        const regex = new RegExp(`\\n?${JETBRAINS_GUIDANCE_BEGIN}[\\s\\S]*?${JETBRAINS_GUIDANCE_END}\\n?`, 'g');
        const updated = raw.replace(regex, '\n').trimEnd();
        if (updated) {
          writeConfigText(instrPath, `${updated}\n`);
        } else {
          writeConfigText(instrPath, '');
          removeCreatedIfEmpty(instrPath);
        }
        uninstalled = true;
      }
    } catch (err: unknown) {
      // Held until the MCP entry and backups are handled below, then thrown, so a failure here is reported rather than read as nothing to remove.
      instructionsError = err;
    }
  }

  // The timestamped backups install and this uninstall made of mcp.json are token-goat's own litter, so they leave with it, as every other bridge's config backups do.
  removeCreatedBackups(mcpPath);

  if (instructionsError !== undefined) {
    throw new Error(`JetBrains Copilot instructions ${echoedValue(instrPath)} could not be updated: ${extractErrorMessage(instructionsError)}`);
  }
  // The instructions file's backups go with our block unless one holds a user line the file lost; the folders install made come out once nothing is left in them.
  const ourBlock = new RegExp(`\\n?${JETBRAINS_GUIDANCE_BEGIN}[\\s\\S]*?${JETBRAINS_GUIDANCE_END}\\n?`, 'g');
  removeCreatedBackupsKeepingUserText(instrPath, (text) => text.replace(ourBlock, '\n'));
  removeCreatedTree([mcpPath, instrPath]);
  return uninstalled;
}

export function uninstallJetbrains(options: JetbrainsScopeOptions = {}): boolean {
  const scope = resolveScope(options);
  if (scope === 'project') {
    const root = options.projectRoot ?? process.cwd();
    return withInstallScope(root, () => uninstallJetbrainsScoped(options));
  }
  return uninstallJetbrainsScoped(options);
}
