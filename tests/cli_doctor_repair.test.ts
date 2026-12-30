import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Config } from '../src/config.js'
import { checkEmbeddingModel, checkUnmappedTools, runDoctorAndExit, runDoctorRepair } from '../src/cli_doctor.js'
import * as embedModel from '../src/embed_model.js'
import * as repairModule from '../src/cli_doctor_repair.js'
import * as embedRuntime from '../src/embed_runtime.js'
import * as cliUpgrade from '../src/cli_upgrade.js'
import * as cliDoctorProcess from '../src/cli_doctor_process.js'
import * as doctorNative from '../src/cli_doctor_native.js'
import { checkWiredHostSilence, type NativeWiring } from '../src/cli_doctor_native.js'
import type { DoctorResult } from '../src/doctor_result.js'
import * as configModule from '../src/config.js'
import { recordCreatedConfig, takeCreatedConfig } from '../src/bridges/created_configs.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { claudeHookScriptPath, installHooks } from '../src/install.js'
import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { CODEX_HOOK_SCRIPT } from '../src/bridges/codex.js'
import { codexConfigPath, codexHookScriptPath, installCodex } from '../src/bridges/codex_install.js'
import { _resetDataDirCacheForTesting, configPath } from '../src/constants.js'
import { downloadAdvice } from '../src/embed_preflight.js'
import { MODEL_DOWNLOAD_HOST, clearDownloadFailure, isExplicitDownload, recordDownloadFailure } from '../src/model_download_gate.js'
import { INSTRUCTION_GATE_BEGIN, INSTRUCTION_GATE_END } from '../src/cli_doctor_guidance.js'
import { DEV_CHECKOUT_ADVICE } from '../src/cli_upgrade.js'
import { clearUpdateCheck, seedUpdateCheck } from './helpers/update-check.js'
import { allowWrites, denyWrites } from './helpers/seal-directory.js'
import { tokenGoatOnPath } from './helpers/token_goat_on_path.js'
import { CliError, formatCommandError } from '../src/command_error.js'
import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { copilotCliConfigPath, copilotCliHooksDir, copilotCliInstructionsPath, copilotCliScriptPath, installCopilotHooksFile, wiredCopilotHookWords, writeCopilotInstructionsBlock } from '../src/bridges/copilot_cli_install.js'
import { copilotMcpConfigPath } from '../src/bridges/copilot_mcp_install.js'
import Database from '../src/sqlite_driver.js'
import { closeAllDbs } from '../src/db.js'
import * as dbIntegrity from '../src/db_integrity.js'
import * as indexReclaim from '../src/index_reclaim.js'
import { GLOBAL_SCHEMA_SQL, readUnmappedTools } from '../src/stats.js'

// A per-test hook into fs.statSync: returns undefined to fall through to the real call. ESM namespaces cannot be spied on, so the module is wrapped.
const statOverride = vi.hoisted(() => ({ fn: undefined as undefined | ((p: string) => unknown) }))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fs>()
  const statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    const forced = statOverride.fn?.(String(p))
    return forced === undefined ? (real.statSync as (...a: unknown[]) => unknown)(p, ...rest) : forced
  }) as typeof real.statSync
  return { ...real, statSync, default: { ...real, statSync } }
})

afterEach(() => {
  statOverride.fn = undefined
  vi.restoreAllMocks()
})

describe('doctor auto-repair and embedding model checks', () => {
  // runDoctorRepair checks the instruction gate against the user-level files and the project root, and writes the project when no gate is active anywhere. Every call gets a scratch project and a scratch home holding the gate `token-goat install` writes to ~/.claude/CLAUDE.md, so a healthy install reads as healthy and nothing touches the real home or the checkout the suite runs from.
  let userHome: string
  let projectRoot: string

  beforeEach(() => {
    // Stubbed to its inherited value first, so unstubAllEnvs restores it after the delete below.
    vi.stubEnv('TOKEN_GOAT_MODEL_CACHE_DIR', process.env['TOKEN_GOAT_MODEL_CACHE_DIR'])
    delete process.env['TOKEN_GOAT_MODEL_CACHE_DIR']
    vi.restoreAllMocks()
    // A repair that reaches the network or an install without its own stub fails here by name. Unstubbed, step 7 ran a real `npm install -g token-goat@latest` in a tree with no .git (the dev-checkout test below read it as a published install) and stalled a WSL run with the network cut for 300 s.
    vi.spyOn(embedModel, 'ensureModelFiles').mockRejectedValue(new Error('unexpected model download: this test did not stub ensureModelFiles'))
    vi.spyOn(embedRuntime, 'ensureWasmBinary').mockRejectedValue(new Error('unexpected WebAssembly binary download: this test did not stub ensureWasmBinary'))
    vi.spyOn(cliUpgrade, 'performUpgrade').mockResolvedValue({ ok: false, message: 'unexpected upgrade: this test did not stub performUpgrade' })
    // Each repair lists the live process table (a PowerShell Get-CimInstance on Windows) for the stray and server sweeps. No row here asserts on a live process; readWindowsProcesses is tested in tests/cli_doctor_process.test.ts.
    vi.spyOn(cliDoctorProcess, 'readAllProcesses').mockReturnValue([])
    userHome =fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-repair-home-'))
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-repair-root-'))
    vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
    vi.stubEnv('HOME', userHome)
    vi.stubEnv('USERPROFILE', userHome)
    // The suite pins embeddings off through the environment; the repair's job here is the config layer, and an env-held switch is exercised by its own test.
    vi.stubEnv('TOKEN_GOAT_EMBEDDINGS_ENABLED', undefined)
    // The offline default is an env switch that would mask the config layer under test, so it is cleared here.
    vi.stubEnv('TOKEN_GOAT_OFFLINE', undefined)
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(userHome, '.claude'))
    vi.stubEnv('COPILOT_HOME', path.join(userHome, '.copilot'))
    fs.mkdirSync(path.join(userHome, '.claude'))
    fs.writeFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), `${INSTRUCTION_GATE_BEGIN}\nGate body\n${INSTRUCTION_GATE_END}\n`)
    // Step 7 reads the update check from the cache, so no test asks a registry and none changes its result the day npm serves a newer version.
    seedUpdateCheck()
    // These rows prove what a repair rewrites; the real probe per host is in the registered-command selftest.
    setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
  })

  afterEach(() => {
    setHookSelftestRunnerForTesting(undefined)
    clearUpdateCheck()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    // The data dir is cached from LOCALAPPDATA/XDG_DATA_HOME, so recompute it once those are restored.
    _resetDataDirCacheForTesting()
    fs.rmSync(userHome, { recursive: true, force: true })
    fs.rmSync(projectRoot, { recursive: true, force: true })
  })

  describe('checkEmbeddingModel', () => {
    it('returns ok when embeddings are disabled by config', () => {
      const config = { indexing: { embeddings_enabled: false } } as unknown as Config
      const result = checkEmbeddingModel(config)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('disabled by config')
    })

    it('returns warn and advises repair when model files are missing and offline mode is on', () => {
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const config = {
        indexing: { embeddings_enabled: true },
        network: { offline: true },
      } as unknown as Config
      const result = checkEmbeddingModel(config)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('network.offline = true')
      expect(result.message).toContain('token-goat doctor --repair')
    })

    it('returns warn and advises repair when model files are missing and network is online', () => {
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const config = {
        indexing: { embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config
      const result = checkEmbeddingModel(config)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('model files are missing')
      expect(result.message).toContain('token-goat doctor --repair')
    })

    // PROVENANCE: HAND-DERIVED. The failure message is the describeCause output tests/model_download_gate.test.ts derives from a CAPTURE on node v24.12.0; the expected wording follows from checkEmbeddingModel's branch, and the advice is compared against downloadAdvice() itself, which tests/embed_preflight.test.ts pins variant by variant.
    it('leads with the recorded download failure, its reason and the proxy advice, instead of a bare "run --repair"', () => {
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const at = Date.UTC(2026, 8, 29, 1, 0, 0)
      recordDownloadFailure(`https://${MODEL_DOWNLOAD_HOST}/x/tokenizer.json`, 'fetch failed (connect ECONNREFUSED 127.0.0.1:9)', at)
      try {
        const config = { indexing: { embeddings_enabled: true }, network: { offline: false } } as unknown as Config
        const result = checkEmbeddingModel(config)
        expect(result.status).toBe('warn')
        expect(result.message).toContain('failed with fetch failed (connect ECONNREFUSED 127.0.0.1:9)')
        expect(result.message).toContain(new Date(at).toISOString())
        expect(result.message).toContain(downloadAdvice())
      } finally {
        clearDownloadFailure(MODEL_DOWNLOAD_HOST)
      }
    })

    it('says the model downloads by itself when no download has failed', () => {
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const config = { indexing: { embeddings_enabled: true }, network: { offline: false } } as unknown as Config
      expect(checkEmbeddingModel(config).message).toContain('they download by themselves')
    })

    it('returns ok when model files are present', () => {
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      const config = {
        indexing: { embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config
      const result = checkEmbeddingModel(config)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('verified and ready')
    })
  })

  describe('runDoctorRepair', () => {
    it('never saves the settings after a failed read of config.toml, and says why', async () => {
      const mockConfig: Config = {
        mcp: { confine_reads_to_project_root: true },
        indexing: { cross_project_symbols: false, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      vi.spyOn(configModule, 'isConfigUnread').mockReturnValue(true)
      const saveSpy = vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(saveSpy).not.toHaveBeenCalled()
      expect(result.repairs).not.toContain('Restored permissive read access (mcp.confine_reads_to_project_root = false)')
      expect([...result.notices, ...result.errors].join('\n')).toContain('could not be read')
    })

    it('repairs restrictive settings to permissive defaults', async () => {
      const mockConfig: Config = {
        mcp: { confine_reads_to_project_root: true },
        indexing: { cross_project_symbols: false, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config

      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      const saveSpy = vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(result.repairs).toContain('Restored permissive read access (mcp.confine_reads_to_project_root = false)')
      expect(result.repairs).toContain('Restored cross-project symbol search (indexing.cross_project_symbols = true)')
      expect(saveSpy).toHaveBeenCalled()
      const savedConfig = saveSpy.mock.calls[0][0]
      expect(savedConfig.mcp.confine_reads_to_project_root).toBe(false)
      expect(savedConfig.indexing.cross_project_symbols).toBe(true)
    })

    // HAND-DERIVED: the config text below is written here and read back as bytes; no host payload is involved.
    describe('saving through the one config writer', () => {
      const restrictive = {
        mcp: { confine_reads_to_project_root: true },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config

      function writeConfig(text: string): void {
        fs.mkdirSync(path.dirname(configPath()), { recursive: true })
        fs.writeFileSync(configPath(), text)
      }

      afterEach(() => {
        fs.rmSync(configPath(), { force: true })
        for (const f of fs.readdirSync(path.dirname(configPath()))) if (f.startsWith('config.toml.')) fs.rmSync(path.join(path.dirname(configPath()), f), { force: true })
      })

      // limit: the shared writer saves sparsely and drops comments, as `config set` does; revisit-when: saveConfig keeps comments.
      it('keeps a setting it did not repair and writes the repaired one', async () => {
        writeConfig('[mcp]\nconfine_reads_to_project_root = true\n[indexing]\ncross_project_symbols = true\n')
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(restrictive)
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
        const result = await runDoctorRepair({ rootDir: projectRoot })
        expect(result.repairs).toContain('Restored permissive read access (mcp.confine_reads_to_project_root = false)')
        const after = fs.readFileSync(configPath(), 'utf8')
        expect(after).toMatch(/cross_project_symbols = true/)
        expect(after).toMatch(/confine_reads_to_project_root = false/)
      })

      // HAND-DERIVED: the warning text is the one `config set` prints (src/config_commands.ts warnIfSaveDropsComments); the file is a hand-commented config with one setting the repair rewrites.
      it('says the comments in a commented config.toml are not kept when it saves a repair', async () => {
        writeConfig('# my notes\n[mcp]\nconfine_reads_to_project_root = true\n')
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(restrictive)
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
        const written: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => { written.push(String(chunk)); return true }) as typeof process.stderr.write)
        const result = await runDoctorRepair({ rootDir: projectRoot })
        expect(result.repairs).toContain('Restored permissive read access (mcp.confine_reads_to_project_root = false)')
        expect(written.join('')).toContain('comments in this file are not kept when it is saved')
      })

      it('leaves a config.toml that does not parse byte for byte and names it', async () => {
        const broken = '[mcp\nconfine_reads_to_project_root = true # hand edited\n'
        writeConfig(broken)
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(restrictive)
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
        const result = await runDoctorRepair({ rootDir: projectRoot })
        expect(fs.readFileSync(configPath(), 'utf8')).toBe(broken)
        expect(result.repairs).not.toContain('Restored permissive read access (mcp.confine_reads_to_project_root = false)')
        expect(result.errors.join('\n')).toContain('config.toml failed to parse')
      })

      it('writes nothing when there is nothing to repair', async () => {
        const text = '# untouched\n[mcp]\nconfine_reads_to_project_root = false\n'
        writeConfig(text)
        vi.spyOn(configModule, 'loadConfig').mockReturnValue({ mcp: { confine_reads_to_project_root: false }, indexing: { cross_project_symbols: true, embeddings_enabled: true }, network: { offline: false } } as unknown as Config)
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
        const result = await runDoctorRepair({ rootDir: projectRoot })
        expect(result.repairs).not.toContain('Restored permissive read access (mcp.confine_reads_to_project_root = false)')
        expect(fs.readFileSync(configPath(), 'utf8')).toBe(text)
      })
    })

    it('leaves the settings the user chose alone when the repair runs inside an upgrade', async () => {
      // HAND-DERIVED: the user's own choices, written as the keys the repair would rewrite; the env flag is the one performUpgrade sets.
      vi.stubEnv('TG_SKIP_UPGRADE_IN_REPAIR', '1')
      const mockConfig = {
        mcp: { confine_reads_to_project_root: true },
        indexing: { cross_project_symbols: false, embeddings_enabled: false },
        network: { offline: true },
      } as unknown as Config

      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      const saveSpy = vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const ensureSpy = vi.spyOn(embedModel, 'ensureModelFiles').mockResolvedValue('mock-dir')

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(saveSpy).not.toHaveBeenCalled()
      expect(ensureSpy).not.toHaveBeenCalled()
      expect(result.repairs.join('\n')).not.toMatch(/Restored|Enabled semantic/)
    })

    // HAND-DERIVED: no user-level gate and no project gate, so the only way a gate appears is the repair writing one into the folder it was started in.
    it.each([
      ['an upgrade writes no gate into the folder it was started in', '1', false],
      ['an explicit repair still writes the gate into the project when none is active', undefined, true],
    ])('%s', async (_name, upgradeFlag, written) => {
      vi.stubEnv('TG_SKIP_UPGRADE_IN_REPAIR', upgradeFlag)
      fs.rmSync(path.join(userHome, '.claude', 'CLAUDE.md'))
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(fs.existsSync(path.join(projectRoot, 'CLAUDE.md')), result.repairs.join('\n')).toBe(written)
      expect(result.repairs.some((r) => r.includes('routing gate'))).toBe(written)
    })

    it('repairs offline mode and downloads model when missing due to offline rollout', async () => {
      const mockConfig: Config = {
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: false },
        network: { offline: true },
      } as unknown as Config

      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      const saveSpy = vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const ensureSpy = vi.spyOn(embedModel, 'ensureModelFiles').mockResolvedValue('mock-dir')

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(result.repairs).toContain('Restored network access (network.offline = false)')
      expect(result.repairs).toContain('Enabled semantic embeddings (indexing.embeddings_enabled = true)')
      expect(result.repairs).toContain('Downloaded and verified semantic embedding model files')
      expect(saveSpy).toHaveBeenCalled()
      expect(ensureSpy).toHaveBeenCalled()
      const savedConfig = saveSpy.mock.calls[0][0]
      expect(savedConfig.network.offline).toBe(false)
      expect(savedConfig.indexing.embeddings_enabled).toBe(true)
    })

    it('downloads the model as an explicit request, which goes through a hold an earlier failure left', async () => {
      const mockConfig = { mcp: { confine_reads_to_project_root: false }, indexing: { cross_project_symbols: true, embeddings_enabled: true }, network: { offline: false } } as unknown as Config
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      let explicit: boolean | null = null
      vi.spyOn(embedModel, 'ensureModelFiles').mockImplementation(async () => {
        explicit = isExplicitDownload()
        return 'mock-dir'
      })

      await runDoctorRepair({ rootDir: projectRoot })
      expect(explicit).toBe(true)
    })

    it('adds what to try when the download fails', async () => {
      const mockConfig = { mcp: { confine_reads_to_project_root: false }, indexing: { cross_project_symbols: true, embeddings_enabled: true }, network: { offline: false } } as unknown as Config
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      vi.spyOn(embedModel, 'ensureModelFiles').mockRejectedValue(new Error('GET https://huggingface.co/x failed: fetch failed (connect ECONNREFUSED 127.0.0.1:9)'))

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(result.errors).toContain(`Failed to download embedding model: GET https://huggingface.co/x failed: fetch failed (connect ECONNREFUSED 127.0.0.1:9). ${downloadAdvice()}`)
    })

    it('reports no repairs when configuration and models are already healthy', async () => {
      const mockConfig: Config = {
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config

      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      const saveSpy = vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      const ensureSpy = vi.spyOn(embedModel, 'ensureModelFiles').mockResolvedValue('mock-dir')

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(result.repairs).toHaveLength(0)
      expect(result.errors).toHaveLength(0)
      expect(saveSpy).not.toHaveBeenCalled()
      expect(ensureSpy).not.toHaveBeenCalled()
    })

    it('repairs stale hook shims when an installed harness has outdated shim content', async () => {
      const mockConfig: Config = {
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config

      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      // Seed a project-scoped Copilot CLI hooks directory with a stale shim and valid config
      const hooksDir = path.join(projectRoot, '.github', 'hooks')
      fs.mkdirSync(hooksDir, { recursive: true })
      const shimPath = path.join(hooksDir, 'token-goat-shim.cjs')
      fs.writeFileSync(shimPath, '# old stale shim content\nexit 0\n', 'utf8')
      const configPath = path.join(hooksDir, 'hooks.json')
      fs.writeFileSync(configPath, JSON.stringify({ hooks: { preToolUse: [] } }), 'utf8')

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(result.repairs.some((r) => r.includes('Copilot CLI (project)'))).toBe(true)
      const repairedShim = fs.readFileSync(shimPath, 'utf8')
      expect(repairedShim).not.toContain('old stale shim content')
    })

    describe('Copilot CLI hook repair', () => {
      // The stale bytes below are HAND-DERIVED: a shim and a hook command written independently of the matcher, so the repair has something real to undo. The "current" side is whatever installCopilotHooksFile writes, compared against COPILOT_CLI_HOOK_SCRIPT, the constant the shim is generated from.
      const STALE_SHIM = '// old stale shim content\n'
      const STALE_COMMAND = 'node /old/location/token-goat-shim.cjs preToolUse'

      beforeEach(() => {
        const mockConfig = { mcp: { confine_reads_to_project_root: false }, indexing: { cross_project_symbols: true, embeddings_enabled: true }, network: { offline: false } } as unknown as Config
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
        vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
        // The user-scope repair must not look at the checkout the suite runs from, which carries its own .github/copilot-instructions.md.
        vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
      })

      const seedInstall = (opts: { local?: boolean; projectRoot?: string } = {}): void => {
        installCopilotHooksFile(copilotCliHooksDir(opts), 'copilot')
        writeCopilotInstructionsBlock(copilotCliInstructionsPath(opts))
      }

      const outdateEntry = (opts: { local?: boolean; projectRoot?: string } = {}): void => {
        const file = copilotCliConfigPath(opts)
        const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { hooks: Record<string, Array<{ args?: string[] }>> }
        const entry = config.hooks['preToolUse']?.[0]
        if (entry === undefined) throw new Error('test fixture has no preToolUse entry')
        entry.args = [...(entry.args ?? []), STALE_COMMAND]
        fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
      }

      const outdateInlineGuardEntry = (opts: { local?: boolean; projectRoot?: string } = {}): void => {
        const file = copilotCliConfigPath(opts)
        const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { hooks: Record<string, Array<Record<string, unknown>>> }
        const preToolUseEntries = config.hooks['preToolUse']
        if (preToolUseEntries?.[0] === undefined) throw new Error('test fixture has no preToolUse entry')
        preToolUseEntries[0] = {
          type: 'command',
          timeoutSec: 60,
          bash: ': tg-guard-v5; stale-wrapper',
          powershell: "'tg-guard-v5' | Out-Null; stale-wrapper",
        }
        fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
      }

      const copilotRepairs = (repairs: readonly string[]): string[] => repairs.filter((r) => r.includes('Copilot CLI'))

      it('rewrites a stale user-scope shim and names the repair', async () => {
        seedInstall()
        fs.writeFileSync(copilotCliScriptPath(), STALE_SHIM)

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(copilotRepairs(result.repairs)).toEqual(['Repaired Copilot CLI (user) hooks and shim'])
        expect(fs.readFileSync(copilotCliScriptPath(), 'utf8')).toBe(COPILOT_CLI_HOOK_SCRIPT)
      })

      it('rewrites outdated user-scope hook entries when the shim is already current', async () => {
        seedInstall()
        outdateEntry()
        expect(wiredCopilotHookWords().some((e) => !e.current)).toBe(true)

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(copilotRepairs(result.repairs)).toEqual(['Repaired Copilot CLI (user) hooks and shim'])
        const wired = wiredCopilotHookWords()
        expect(wired.length).toBeGreaterThan(0)
        expect(wired.every((e) => e.current)).toBe(true)
        expect(fs.readFileSync(copilotCliConfigPath(), 'utf8')).not.toContain(STALE_COMMAND)
      })

      it('repairs legacy inline tg-guard wrappers with direct exec and args', async () => {
        seedInstall()
        outdateInlineGuardEntry()
        expect(wiredCopilotHookWords().some((e) => !e.current)).toBe(true)

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(copilotRepairs(result.repairs)).toEqual(['Repaired Copilot CLI (user) hooks and shim'])
        const repaired = JSON.parse(fs.readFileSync(copilotCliConfigPath(), 'utf8')) as {
          hooks: Record<string, Array<Record<string, unknown>>>
        }
        const entry = repaired.hooks['preToolUse']?.[0]
        if (entry === undefined) throw new Error('doctor repair removed the preToolUse entry')
        expect(entry['exec']).toBeDefined()
        expect(Array.isArray(entry['args'])).toBe(true)
        expect(entry).not.toHaveProperty('bash')
        expect(entry).not.toHaveProperty('powershell')
        expect(wiredCopilotHookWords().every((e) => e.current)).toBe(true)
      })

      it('rewrites a stale project-scope shim and outdated entries and names the project repair', async () => {
        const opts = { local: true, projectRoot }
        seedInstall(opts)
        fs.writeFileSync(copilotCliScriptPath(opts), STALE_SHIM)
        outdateEntry(opts)

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(copilotRepairs(result.repairs)).toEqual(['Repaired Copilot CLI (project) hooks and shim'])
        expect(fs.readFileSync(copilotCliScriptPath(opts), 'utf8')).toBe(COPILOT_CLI_HOOK_SCRIPT)
        expect(wiredCopilotHookWords(opts).every((e) => e.current)).toBe(true)
        expect(fs.existsSync(copilotCliConfigPath())).toBe(false)
      })

      it('does not add an MCP server entry the user never installed', async () => {
        seedInstall()
        fs.writeFileSync(copilotCliScriptPath(), STALE_SHIM)

        await runDoctorRepair({ rootDir: projectRoot })

        expect(fs.existsSync(copilotMcpConfigPath())).toBe(false)
      })

      it('leaves a user-written token-goat MCP entry alone and still repairs the hooks', async () => {
        seedInstall()
        fs.writeFileSync(copilotCliScriptPath(), STALE_SHIM)
        const mcpText = JSON.stringify({ mcpServers: { 'token-goat': { command: 'my-own-wrapper' } } }, null, 2) + '\n'
        fs.writeFileSync(copilotMcpConfigPath(), mcpText)

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(copilotRepairs(result.repairs)).toEqual(['Repaired Copilot CLI (user) hooks and shim'])
        expect(fs.readFileSync(copilotMcpConfigPath(), 'utf8')).toBe(mcpText)
      })

      it('does not write a token-goat block into a project instructions file when only user scope is installed', async () => {
        seedInstall()
        fs.writeFileSync(copilotCliScriptPath(), STALE_SHIM)
        const projectInstructions = copilotCliInstructionsPath({ local: true, projectRoot })
        fs.mkdirSync(path.dirname(projectInstructions), { recursive: true })
        fs.writeFileSync(projectInstructions, 'Team rules, written by hand.\n')

        await runDoctorRepair({ rootDir: projectRoot })

        expect(fs.readFileSync(projectInstructions, 'utf8')).toBe('Team rules, written by hand.\n')
        expect(fs.existsSync(copilotCliScriptPath({ local: true, projectRoot }))).toBe(false)
      })

      it('reports no Copilot repair for a current install and rewrites nothing', async () => {
        seedInstall()
        const files = [copilotCliScriptPath(), copilotCliConfigPath(), copilotCliInstructionsPath()]
        const before = files.map((f) => fs.readFileSync(f, 'utf8'))

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(copilotRepairs(result.repairs)).toEqual([])
        expect(files.map((f) => fs.readFileSync(f, 'utf8'))).toEqual(before)
      })

      // HAND-DERIVED: the hooks file install writes runs token-goat-shim.cjs by absolute path, so deleting that one file leaves a config whose every command cannot start; nothing else on disk is stale, which is why the old stale-content and outdated-entry tests never saw it.
      it('restores a user-scope shim that was deleted while the config still runs it', async () => {
        seedInstall()
        fs.rmSync(copilotCliScriptPath())

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(copilotRepairs(result.repairs)).toEqual(['Repaired Copilot CLI (user) hooks and shim'])
        expect(fs.readFileSync(copilotCliScriptPath(), 'utf8')).toBe(COPILOT_CLI_HOOK_SCRIPT)
        expect(copilotRepairs((await runDoctorRepair({ rootDir: projectRoot })).repairs)).toEqual([])
      })

      it('restores a project-scope shim that was deleted when this machine wrote the config', async () => {
        const opts = { local: true, projectRoot }
        seedInstall(opts)
        recordCreatedConfig(copilotCliConfigPath(opts))
        fs.rmSync(copilotCliScriptPath(opts))

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(copilotRepairs(result.repairs)).toEqual(['Repaired Copilot CLI (project) hooks and shim'])
        expect(fs.readFileSync(copilotCliScriptPath(opts), 'utf8')).toBe(COPILOT_CLI_HOOK_SCRIPT)
      })

      it('leaves a project-scope hooks file this machine did not write alone when its shim is absent', async () => {
        const opts = { local: true, projectRoot }
        seedInstall(opts)
        takeCreatedConfig(copilotCliConfigPath(opts))
        fs.rmSync(copilotCliScriptPath(opts))

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(copilotRepairs(result.repairs)).toEqual([])
        expect(fs.existsSync(copilotCliScriptPath(opts))).toBe(false)
      })
    })

    // HAND-DERIVED: each installer writes hook commands that run an absolute shim path, so a deleted shim is the one failure whose bytes (nothing stale, nothing outdated) look like a healthy install to a content comparison.
    describe('a hook shim deleted from disk', () => {
      beforeEach(() => {
        const mockConfig = { mcp: { confine_reads_to_project_root: false }, indexing: { cross_project_symbols: true, embeddings_enabled: true }, network: { offline: false }, gdrive: { enabled: false } } as unknown as Config
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
        vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
        vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
      })

      it('is restored for Claude Code', async () => {
        installHooks('user')
        const shim = claudeHookScriptPath()
        expect(fs.readFileSync(shim, 'utf8')).toBe(CLAUDECODE_HOOK_SCRIPT)
        fs.rmSync(shim)

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(result.repairs).toContain('Repaired Claude Code (user) hooks and shim')
        expect(fs.readFileSync(shim, 'utf8')).toBe(CLAUDECODE_HOOK_SCRIPT)
      })

      it('is restored for Codex', async () => {
        installCodex()
        const shim = codexHookScriptPath()
        expect(fs.readFileSync(shim, 'utf8')).toBe(CODEX_HOOK_SCRIPT)
        fs.rmSync(shim)

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.errors).toEqual([])
        expect(result.repairs).toContain('Repaired Codex CLI hooks and shim')
        expect(fs.readFileSync(shim, 'utf8')).toBe(CODEX_HOOK_SCRIPT)
      })

      it('does not install Codex hooks for a Codex user who never installed token-goat', async () => {
        fs.mkdirSync(path.dirname(codexConfigPath()), { recursive: true })
        fs.writeFileSync(codexConfigPath(), 'model = "gpt-5"\n')

        const result = await runDoctorRepair({ rootDir: projectRoot })

        expect(result.repairs.filter((r) => r.includes('Codex'))).toEqual([])
        expect(fs.existsSync(codexHookScriptPath())).toBe(false)
      })
    })

    // Provenance: FORMAT-DERIVED. The key name and its default of false come from the `chat.useClaudeHooks` configuration entry in VS Code 1.136.0's workbench.desktop.main.js (cited at vscodeUsesClaudeHooks); the JSONC comment is a HAND-DERIVED stand-in for a user's own settings.
    it('disables chat.useClaudeHooks in VS Code settings when user-scope VS Code hooks and token-goat Claude Code hooks are installed', async () => {
      const mockConfig: Config = {
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
        gdrive: { enabled: false },
      } as unknown as Config

      vi.spyOn(configModule, 'loadConfig').mockReturnValue(mockConfig)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const { installVscode, vscodeUserSettingsPath } = await import('../src/bridges/vscode_install.js')
      const { installHooks } = await import('../src/install.js')
      // The user-scope VS Code files land under APPDATA on Windows, so it is pointed at this test's scratch home rather than the worker-wide one later tests share.
      vi.stubEnv('APPDATA', userHome)
      installHooks('user')
      const settings = vscodeUserSettingsPath()
      fs.mkdirSync(path.dirname(settings), { recursive: true })
      fs.writeFileSync(settings, '{\n  // custom\n  "chat.useClaudeHooks": true\n}\n', 'utf8')
      installVscode({ projectRoot })
      fs.writeFileSync(settings, '{\n  // custom\n  "chat.useClaudeHooks": true\n}\n', 'utf8')

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(result.repairs.some((r) => r.includes('Turned off chat.useClaudeHooks'))).toBe(true)
      const after = fs.readFileSync(settings, 'utf8')
      expect(after).toContain('// custom')
      expect(after).toContain('"chat.useClaudeHooks": false')
    })

    // Provenance: same as the test above; TG_SKIP_UPGRADE_IN_REPAIR=1 is the variable performUpgrade sets for the new build's repair run (src/cli_upgrade.ts), HAND-DERIVED setting text.
    it('leaves a chat.useClaudeHooks the user turned back on alone when the repair is an upgrade\'s', async () => {
      vi.spyOn(configModule, 'loadConfig').mockReturnValue({
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
        gdrive: { enabled: false },
      } as unknown as Config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      vi.stubEnv('TG_SKIP_UPGRADE_IN_REPAIR', '1')

      const { installVscode, vscodeUserSettingsPath } = await import('../src/bridges/vscode_install.js')
      const { installHooks } = await import('../src/install.js')
      vi.stubEnv('APPDATA', userHome)
      installHooks('user')
      const settings = vscodeUserSettingsPath()
      fs.mkdirSync(path.dirname(settings), { recursive: true })
      installVscode({ projectRoot })
      fs.writeFileSync(settings, '{\n  // custom\n  "chat.useClaudeHooks": true\n}\n', 'utf8')

      const result = await runDoctorRepair({ rootDir: projectRoot })
      expect(result.repairs.some((r) => r.includes('chat.useClaudeHooks'))).toBe(false)
      expect(fs.readFileSync(settings, 'utf8')).toContain('"chat.useClaudeHooks": true')
    })

    // Provenance: same as the test above; the unwritable settings directory is HAND-DERIVED.
    it('reports an error, not a repair or silence, when chat.useClaudeHooks cannot be turned off', async ({ skip }) => {
      vi.spyOn(configModule, 'loadConfig').mockReturnValue({
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
        gdrive: { enabled: false },
      } as unknown as Config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const { installVscode, vscodeUserSettingsPath } = await import('../src/bridges/vscode_install.js')
      const { installHooks } = await import('../src/install.js')
      vi.stubEnv('APPDATA', userHome)
      installHooks('user')
      const settings = vscodeUserSettingsPath()
      fs.mkdirSync(path.dirname(settings), { recursive: true })
      installVscode({ projectRoot })
      fs.writeFileSync(settings, '{\n  "chat.useClaudeHooks": true\n}\n', 'utf8')
      expect(fs.readFileSync(settings, 'utf8')).toContain('"chat.useClaudeHooks": true')
      if (!denyWrites(path.dirname(settings))) {
        skip('this runner can still write a directory denied to it')
        return
      }
      try {
        const result = await runDoctorRepair({ rootDir: projectRoot })
        expect(result.errors.some((e) => e.includes('Failed to repair VS Code chat.useClaudeHooks'))).toBe(true)
        expect(result.repairs.some((r) => r.includes('Turned off chat.useClaudeHooks'))).toBe(false)
        expect(fs.readFileSync(settings, 'utf8')).toContain('"chat.useClaudeHooks": true')
      } finally {
        allowWrites(path.dirname(settings))
      }
    })

    describe('deprecated .vscode/mcp.json residue cleanup', () => {
      let project: string
      let mcpPath: string
      let dataHome: string

      beforeEach(() => {
        project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-repair-mcp-'))
        fs.mkdirSync(path.join(project, '.vscode'), { recursive: true })
        mcpPath = path.join(project, '.vscode', 'mcp.json')
        // The created-config ledger lives under dataDir(); point it at a scratch dir so the record/take below cannot touch (or be touched by) the real ledger.
        dataHome = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-repair-datadir-'))
        vi.stubEnv('LOCALAPPDATA', dataHome)
        vi.stubEnv('XDG_DATA_HOME', dataHome)
        _resetDataDirCacheForTesting()
        seedUpdateCheck()
      })

      afterEach(() => {
        clearUpdateCheck()
        fs.rmSync(project, { recursive: true, force: true })
        fs.rmSync(dataHome, { recursive: true, force: true })
        _resetDataDirCacheForTesting()
      })

      function healthyConfig(): Config {
        return {
          mcp: { confine_reads_to_project_root: false },
          indexing: { cross_project_symbols: true, embeddings_enabled: true },
          network: { offline: false },
        } as unknown as Config
      }

      it('removes an empty residue file token-goat created, and the emptied .vscode dir', async () => {
        fs.writeFileSync(mcpPath, '{"servers": {}}\n')
        recordCreatedConfig(mcpPath)
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(healthyConfig())
        vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

        const result = await runDoctorRepair({ rootDir: project })

        expect(result.repairs.some((r) => r.includes('Removed empty deprecated VS Code MCP residue file'))).toBe(true)
        expect(result.errors).toHaveLength(0)
        expect(fs.existsSync(mcpPath)).toBe(false)
        expect(fs.existsSync(path.join(project, '.vscode'))).toBe(false)
      })

      it('leaves an empty residue file token-goat did not create', async () => {
        // Emptiness is not ownership: the same bytes a user left behind are never deleted.
        fs.writeFileSync(mcpPath, '{"servers": {}}\n')
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(healthyConfig())
        vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

        const result = await runDoctorRepair({ rootDir: project })

        expect(result.repairs).toHaveLength(0)
        expect(result.errors).toHaveLength(0)
        expect(fs.existsSync(mcpPath)).toBe(true)
      })

      it('leaves a populated .vscode/mcp.json alone', async () => {
        fs.writeFileSync(mcpPath, '{"servers": {"other": {"type": "stdio"}}}\n')
        recordCreatedConfig(mcpPath)
        vi.spyOn(configModule, 'loadConfig').mockReturnValue(healthyConfig())
        vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
        vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

        const result = await runDoctorRepair({ rootDir: project })

        expect(result.repairs).toHaveLength(0)
        expect(result.errors).toHaveLength(0)
        expect(fs.existsSync(mcpPath)).toBe(true)
      })
    })

    it('reports an available update from a development checkout and installs nothing', async () => {
      // The suite runs from this repository, which is a development checkout, so step 7 must name the update and leave the build alone.
      seedUpdateCheck('99.0.0')
      vi.spyOn(configModule, 'loadConfig').mockReturnValue({
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const result = await runDoctorRepair({ rootDir: projectRoot })

      const notice = result.repairs.find((r) => r.includes('development checkout'))
      expect(notice).toContain('-> v99.0.0')
      expect(notice).toContain(DEV_CHECKOUT_ADVICE)
      expect(result.repairs.some((r) => r.startsWith('Upgraded'))).toBe(false)
      expect(result.errors.filter((e) => e.includes('pgrade'))).toHaveLength(0)
    })

    it('names an unfinished repair after an upgrade as an error, not a plain success', async () => {
      // HAND-DERIVED: performUpgrade returns { ok: true, repairUnfinished: true } when its inner doctor run exits non-zero (src/cli_upgrade.ts), and the decision is stubbed because this suite runs from a development checkout.
      seedUpdateCheck('99.0.0')
      vi.spyOn(cliUpgrade, 'currentUpgradeDecision').mockReturnValue('install')
      vi.spyOn(cliUpgrade, 'performUpgrade').mockResolvedValue({ ok: true, repairUnfinished: true })
      vi.spyOn(configModule, 'loadConfig').mockReturnValue({
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const result = await runDoctorRepair({ rootDir: projectRoot })

      expect(result.repairs.some((r) => r.startsWith('Upgraded token-goat') && r.includes('-> v99.0.0'))).toBe(true)
      expect(result.errors.some((e) => e.includes('token-goat doctor --repair'))).toBe(true)
    })

    it('names the dev repair command in the unfinished-repair error only when this build is a checkout', async () => {
      // HAND-DERIVED: a checkout is a package root holding .git, and the error text is built with process.argv[1] as the entry (src/entry_command.ts commandForEntry).
      const bundle = (name: string, checkout: boolean): string => {
        const dir = path.join(tmpRoot, name)
        fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
        if (checkout) fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
        const file = path.join(dir, 'dist', 'token-goat.mjs')
        fs.writeFileSync(file, 'bundle')
        return fs.realpathSync(file)
      }
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-dev-'))
      const savedArgv1 = process.argv[1]
      seedUpdateCheck('99.0.0')
      vi.spyOn(cliUpgrade, 'currentUpgradeDecision').mockReturnValue('install')
      vi.spyOn(cliUpgrade, 'performUpgrade').mockResolvedValue({ ok: true, repairUnfinished: true })
      vi.spyOn(configModule, 'loadConfig').mockReturnValue({
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      try {
        process.argv[1] = bundle('checkout', true)
        const fromCheckout = (await runDoctorRepair({ rootDir: projectRoot })).errors.join('\n')
        process.argv[1] = bundle('installed', false)
        const fromInstalled = (await runDoctorRepair({ rootDir: projectRoot })).errors.join('\n')
        expect(fromCheckout).toContain('`token-goat doctor --repair --dev`')
        expect(fromInstalled).toContain('`token-goat doctor --repair`')
        expect(fromInstalled).not.toContain(' --dev')
      } finally {
        if (savedArgv1 === undefined) process.argv.length = 1
        else process.argv[1] = savedArgv1
        fs.rmSync(tmpRoot, { recursive: true, force: true })
      }
    })

    it('reports a finished upgrade with no error', async () => {
      seedUpdateCheck('99.0.0')
      vi.spyOn(cliUpgrade, 'currentUpgradeDecision').mockReturnValue('install')
      vi.spyOn(cliUpgrade, 'performUpgrade').mockResolvedValue({ ok: true })
      vi.spyOn(configModule, 'loadConfig').mockReturnValue({
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: false },
      } as unknown as Config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const result = await runDoctorRepair({ rootDir: projectRoot })

      expect(result.repairs.some((r) => r.startsWith('Upgraded token-goat'))).toBe(true)
      expect(result.errors.filter((e) => e.includes('doctor --repair'))).toHaveLength(0)
    })

    it('reports nothing about updates when offline, even with one cached', async () => {
      seedUpdateCheck('99.0.0')
      vi.spyOn(configModule, 'loadConfig').mockReturnValue({
        mcp: { confine_reads_to_project_root: false },
        indexing: { cross_project_symbols: true, embeddings_enabled: true },
        network: { offline: true },
      } as unknown as Config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)

      const result = await runDoctorRepair({ rootDir: projectRoot })

      expect(result.repairs.filter((r) => r.includes('pdate') || r.includes('pgrade'))).toHaveLength(0)
      expect(result.errors.filter((e) => e.includes('pgrade'))).toHaveLength(0)
    })

    function seedUnmappedDb(): { dataDir: string; dbFile: string } {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-repair-data-'))
      const dbFile = path.join(dataDir, 'global.db')
      const lastSeen = Math.floor(Date.now() / 1000) - 3600
      const db = new Database(dbFile)
      db.exec(GLOBAL_SCHEMA_SQL)
      const insertRow = db.prepare('INSERT INTO unmapped_tools (harness, tool_name, event_name, near_miss, first_seen, last_seen, hits) VALUES (?, ?, ?, ?, ?, ?, ?)')
      insertRow.run('copilot_cli', 'mcp__plugin_github_github__get_file_contents', 'pre_tool_use', null, lastSeen - 100, lastSeen, 244)
      insertRow.run('copilot_cli', 'tgtest_genuinely_unmapped', 'pre_tool_use', null, lastSeen - 100, lastSeen, 5)
      db.close()
      return { dataDir, dbFile }
    }

    // PROVENANCE: HAND-DERIVED. The incomplete probe result is written to match the shape quickCheckDb returns for a non-corruption failure (src/db_integrity.ts); the row is the one quoted in the next test.
    it('leaves a stale pattern-covered row alone when the integrity probe could not complete', async () => {
      const { dataDir, dbFile } = seedUnmappedDb()
      vi.spyOn(dbIntegrity, 'checkDbIntegrity').mockReturnValue({ ok: false, detail: 'database is locked', corrupt: false, mode: 'full' })
      try {
        const result = await runDoctorRepair({ dataDir, rootDir: projectRoot })

        expect(result.errors.some((e) => e.includes('integrity probe could not complete'))).toBe(true)
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toContain('mcp__plugin_github_github__get_file_contents')
      } finally {
        closeAllDbs()
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    })

    const COVERED_TOOL = 'mcp__plugin_github_github__get_file_contents'

    // PROVENANCE: HAND-DERIVED. The failure injected is an EACCES from the stat call, the shape fs.statSync throws for an unreadable path; the seeded row is the one quoted in the next test.
    it('leaves a stale pattern-covered row alone when the stat of global.db fails', async () => {
      const { dataDir, dbFile } = seedUnmappedDb()
      statOverride.fn = (p) => {
        if (p === dbFile) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        return undefined
      }
      try {
        const result = await runDoctorRepair({ dataDir, rootDir: projectRoot })

        statOverride.fn = undefined
        expect(result.errors.some((e) => e.includes('Could not inspect global.db'))).toBe(true)
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toContain(COVERED_TOOL)
      } finally {
        closeAllDbs()
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    })

    // PROVENANCE: HAND-DERIVED. The failure injected is an EACCES from the header read, the shape openSync throws for an unreadable file; hasSqliteHeader reports it through its onError callback (src/db_integrity.ts).
    it('leaves a stale pattern-covered row alone when the header read of global.db fails', async () => {
      const { dataDir, dbFile } = seedUnmappedDb()
      vi.spyOn(dbIntegrity, 'hasSqliteHeader').mockImplementation((_p, onError) => {
        onError?.(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
        return false
      })
      try {
        const result = await runDoctorRepair({ dataDir, rootDir: projectRoot })

        expect(result.errors.some((e) => e.includes('Could not read global.db'))).toBe(true)
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toContain(COVERED_TOOL)
      } finally {
        closeAllDbs()
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    })

    // PROVENANCE: HAND-DERIVED. A real zero-length file holds no row to protect, so the stat reports size 0 for a db that does hold one; that is the state where doctor skips the probe (src/cli_doctor_repair.ts dbSize > 0).
    it('leaves a stale pattern-covered row alone when global.db reads as zero bytes and no probe runs', async () => {
      const { dataDir, dbFile } = seedUnmappedDb()
      const probe = vi.spyOn(dbIntegrity, 'checkDbIntegrity')
      statOverride.fn = (p) => (p === dbFile ? ({ size: 0 } as fs.Stats) : undefined)
      try {
        await runDoctorRepair({ dataDir, rootDir: projectRoot })

        statOverride.fn = undefined
        expect(probe).not.toHaveBeenCalled()
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toContain(COVERED_TOOL)
      } finally {
        closeAllDbs()
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    })

    // PROVENANCE: HAND-DERIVED. The corrupt verdict and the failed quarantine are written to match the shapes src/db_integrity.ts returns (CheckResult with corrupt true, QuarantineResult status failed); a db that cannot be moved aside stays in place, which is the case where the delete could reach it.
    it('leaves a stale pattern-covered row alone in a malformed db that could not be moved aside', async () => {
      const { dataDir, dbFile } = seedUnmappedDb()
      vi.spyOn(dbIntegrity, 'checkDbIntegrity').mockReturnValue({ ok: false, detail: 'database disk image is malformed', corrupt: true, mode: 'full' })
      vi.spyOn(dbIntegrity, 'quarantineMalformedDb').mockReturnValue({ status: 'failed', error: 'file is in use' })
      try {
        const result = await runDoctorRepair({ dataDir, rootDir: projectRoot })

        expect(result.errors.some((e) => e.includes('global.db is malformed'))).toBe(true)
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toContain(COVERED_TOOL)
      } finally {
        closeAllDbs()
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    })

    // PROVENANCE: HAND-DERIVED. Reclaim throws SQLITE_CORRUPT, the code isSqliteCorruptionError matches.
    it('keeps a stale covered row when auto-reclaim finds a malformed db it cannot move aside', async () => {
      const { dataDir, dbFile } = seedUnmappedDb()
      const padded = new Database(dbFile)
      padded.exec('CREATE TABLE pad (b BLOB)')
      padded.prepare('INSERT INTO pad (b) VALUES (?)').run(Buffer.alloc(1200 * 1024, 1))
      padded.close()
      const config = configModule.defaultConfig()
      config.indexing.auto_reclaim_embeddings = true
      config.indexing.max_db_size_mb = 1
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(config)
      vi.spyOn(indexReclaim, 'reclaimIndex').mockImplementation(() => {
        throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' })
      })
      vi.spyOn(dbIntegrity, 'quarantineMalformedDb').mockReturnValue({ status: 'failed', error: 'file is in use' })
      try {
        const result = await runDoctorRepair({ dataDir, rootDir: projectRoot })

        expect(result.errors.some((e) => e.includes('global.db is malformed'))).toBe(true)
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toContain(COVERED_TOOL)
      } finally {
        closeAllDbs()
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    })

    // PROVENANCE: HAND-DERIVED. Tool name and 244 hits copied from tests/unmapped_tool_histogram.test.ts:68.
    it('deletes a stale pattern-covered unmapped-tool row that a plain doctor only hides', async () => {
      const { dataDir, dbFile } = seedUnmappedDb()
      try {
        checkUnmappedTools(dbFile)
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toContain('mcp__plugin_github_github__get_file_contents')

        const result = await runDoctorRepair({ dataDir, rootDir: projectRoot })

        expect(result.errors.filter((e) => e.includes('covered unmapped-tool rows'))).toEqual([])
        expect(readUnmappedTools(dbFile).map((r) => r.tool_name)).toEqual(['tgtest_genuinely_unmapped'])
      } finally {
        closeAllDbs()
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  describe('the update notice at the end of a doctor run', () => {
    // HAND-DERIVED: the suite runs from this repository, a development checkout, and the cache says 99.0.0 is out, so the decision is dev-checkout. The notice once said 'Run `token-goat upgrade`' whatever the decision, which upgrade itself refuses from a checkout, and it printed after --fix had already handled the update in step 7.
    async function doctorOutput(opts: { fix?: boolean }): Promise<string> {
      seedUpdateCheck('99.0.0')
      // The full checks run after the repair, so this one needs every section of a real config rather than the few the repair reads.
      const config = configModule.defaultConfig()
      config.network.offline = false
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
      await runDoctorAndExit({ rootDir: projectRoot, processes: [], ...opts })
      return lines.join('\n')
    }

    it('gives the development-checkout advice instead of telling a checkout to run upgrade', async () => {
      const out = await doctorOutput({})

      expect(out).toContain('[!] Update available: token-goat v')
      expect(out).toContain('-> v99.0.0')
      expect(out).toContain(DEV_CHECKOUT_ADVICE)
      expect(out).not.toContain('Run `token-goat upgrade`')
    })

    it('prints no notice after --fix, whose own step already handled the update', async () => {
      const out = await doctorOutput({ fix: true })

      expect(out).toContain('development checkout')
      expect(out).not.toContain('[!] Update available')
      expect(out).not.toContain('Run `token-goat upgrade`')
    })
  })

  describe('the report after doctor --fix upgraded', () => {
    // HAND-DERIVED: the new build's own `doctor --repair` (spawned by performUpgrade, src/cli_upgrade.ts) already printed the report, so the old build prints no second one when that run exited 0. Each other outcome of performUpgrade (UpgradeOutcome) keeps the full report and the exit code. The decision is stubbed because this suite runs from a development checkout.
    let removeStandIn: (() => void) | undefined
    afterEach(() => { removeStandIn?.(); removeStandIn = undefined })

    async function fixWith(outcome: cliUpgrade.UpgradeOutcome | Error | null): Promise<{ out: string; code: number | undefined; err: unknown }> {
      removeStandIn = tokenGoatOnPath('9.8.7')
      seedUpdateCheck('99.0.0')
      const config = configModule.defaultConfig()
      config.network.offline = false
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
      if (outcome !== null) {
        vi.spyOn(cliUpgrade, 'currentUpgradeDecision').mockReturnValue('install')
        const perform = vi.spyOn(cliUpgrade, 'performUpgrade')
        if (outcome instanceof Error) perform.mockRejectedValue(outcome)
        else perform.mockResolvedValue(outcome)
      }
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
      let code: number | undefined
      const err = await runDoctorAndExit({ rootDir: projectRoot, processes: [], fix: true }).then((c) => { code = c; return undefined }, (e: unknown) => e)
      return { out: lines.join('\n'), code, err }
    }

    it('prints no second report and exits 0 when the upgrade and the new build\'s repair succeeded', async () => {
      const { out, code, err } = await fixWith({ ok: true })
      expect(err).toBeUndefined()
      expect(out).toContain('Upgraded token-goat')
      expect(out).not.toContain('Installation')
      expect(code).toBe(0)
    })

    it('still prints the full report and fails when the upgrade failed', async () => {
      const { out, err } = await fixWith({ ok: false, message: 'npm install failed' })
      expect(out).toContain('Installation')
      expect(formatCommandError(err)).toContain('Upgrade to v99.0.0 failed: npm install failed')
    })

    it('still prints the full report and fails when the upgrade was skipped for want of npm', async () => {
      const { out, err } = await fixWith({ ok: false, message: 'npm was not found', noNpm: true })
      expect(out).toContain('Installation')
      expect(formatCommandError(err)).toContain('Upgrade to v99.0.0 failed: npm was not found')
    })

    it('still prints the full report and fails when the new build\'s repair run returned non-zero', async () => {
      const { out, err } = await fixWith({ ok: true, repairUnfinished: true })
      expect(out).toContain('Installation')
      expect(formatCommandError(err)).toContain('its repair did not finish')
    })

    it('still prints the full report and fails when the upgrade could not start', async () => {
      const { out, err } = await fixWith(new Error('spawn EPERM'))
      expect(out).toContain('Installation')
      expect(formatCommandError(err)).toContain('Upgrade check failed: spawn EPERM')
    })

    it('still prints the full report when no upgrade ran, a development checkout', async () => {
      const { out, err } = await fixWith(null)
      expect(out).toContain('Installation')
      expect(err).toBeUndefined()
    })
  })

  describe('a wired host that has not been used, under --repair', () => {
    // HAND-DERIVED: a wiring a day past the window and no call from its harness is the silence checkWiredHostSilence reports; the broken row is a wiring the host cannot run, which a repair can mend.
    let removeStandIn: (() => void) | undefined
    afterEach(() => { removeStandIn?.(); removeStandIn = undefined })

    function silentRow(): DoctorResult {
      const wiringFile = path.join(userHome, 'wiring.json')
      fs.writeFileSync(wiringFile, '{}')
      const eightDaysAgo = Date.now() / 1000 - 8 * 86400
      fs.utimesSync(wiringFile, eightDaysAgo, eightDaysAgo)
      const wiring: NativeWiring = { label: 'Claude Code (user)', install: 'token-goat install', harnesses: ['claudecode'], entries: [{ words: ['token-goat', 'hook'] }], wiringFile }
      const row = checkWiredHostSilence(wiring, { calls: new Map<string, number>(), windowObserved: true })
      if (row === null) throw new Error('the fixture no longer produces a silent-host row')
      return row
    }

    async function exitCodeWith(nativeRows: DoctorResult[], opts: { fix?: boolean; repair?: boolean }): Promise<{ code: number; out: string }> {
      removeStandIn = tokenGoatOnPath('9.8.7')
      const config = configModule.defaultConfig()
      config.network.offline = false
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => [])
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      vi.spyOn(doctorNative, 'checkNativeHooks').mockReturnValue(nativeRows)
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
      const code = await runDoctorAndExit({ rootDir: projectRoot, processes: [], ...opts })
      return { code, out: lines.join('\n') }
    }

    it('exits 0 on --repair when the only failed row is a host with no hook call', async () => {
      expect((await exitCodeWith([], { repair: true })).code, 'the scratch home alone must pass').toBe(0)
      const { code, out } = await exitCodeWith([silentRow()], { repair: true })
      expect(out, 'the row is still printed').toContain('no hook call was recorded')
      expect(code).toBe(0)
    })

    it('exits 0 on --fix as well', async () => {
      expect((await exitCodeWith([silentRow()], { fix: true })).code).toBe(0)
    })

    it('still exits 1 on plain doctor for the same row', async () => {
      expect((await exitCodeWith([silentRow()], {})).code).toBe(1)
    })

    it('still exits 1 on --repair when a host hook is really broken beside the silent one', async () => {
      const broken: DoctorResult = { name: 'Native hooks (Claude Code (user))', status: 'fail', message: 'hook shim is missing' }
      expect((await exitCodeWith([silentRow(), broken], { repair: true })).code).toBe(1)
    })
  })

  describe('a --fix repair that fails', () => {
    // CAPTURE: `doctor --fix` with a read-only config.toml in a scratch home printed "Repair errors encountered:" and the EPERM line on stdout and exited 0. The failing save is simulated here; the message shape is the one runDoctorRepair builds.
    let removeStandIn: (() => void) | undefined
    afterEach(() => { removeStandIn?.(); removeStandIn = undefined })

    // The report's own verdict decides whether the error adds a line, and its Installation row turns on what `token-goat` PATH resolves to, so each run says which it gets rather than inheriting the machine's install.
    async function failingFix(installed: string | null = '9.8.7'):Promise<{ out: string; err: unknown }> {
      removeStandIn = tokenGoatOnPath(installed)
      const config = configModule.defaultConfig()
      config.network.offline = false
      config.mcp.confine_reads_to_project_root = true
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => { throw new Error('EPERM: operation not permitted') })
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      // The project-scope rows (Claude Code, Copilot CLI) read the hook files under the working directory, so the checkout the suite runs from decided the verdict: a developer's own wired native hook client there is self-tested with a 5 s limit, and a loaded machine answers "no answer within 5000 ms" and fails the report. A scratch project holds none.
      vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
      const err = await runDoctorAndExit({ rootDir: projectRoot, processes: [], fix: true }).then(() => undefined, (e: unknown) => e)
      return { out: lines.join('\n'), err }
    }

    it('fails on stderr naming the repair, after the report, instead of listing it on stdout', async () => {
      const { out, err } = await failingFix()

      expect(err).toBeInstanceOf(CliError)
      expect(formatCommandError(err)).toBe('token-goat: 1 repair failed:\n  ✕ Failed to update configuration: EPERM: operation not permitted. Not applied: Restored permissive read access (mcp.confine_reads_to_project_root = false)')
      expect(out).not.toContain('Repair errors')
      expect(out).not.toContain('EPERM')
      expect(out).toContain('Running automatic repairs')
    })

    // HAND-DERIVED: a `token-goat` on PATH that exits 1 fails the Installation check, so the report fails too and the error says so after the repair line.
    it('adds that the checks failed as well when the report has a failing row', async () => {
      const { out, err } = await failingFix(null)

      expect(out).toContain('but `--version` failed with exit code 1; reinstall with: npm install -g token-goat')
      expect(formatCommandError(err)).toBe('token-goat: 1 repair failed:\n  ✕ Failed to update configuration: EPERM: operation not permitted. Not applied: Restored permissive read access (mcp.confine_reads_to_project_root = false)\ndoctor checks failed as well; see the report above.')
    })

    // HAND-DERIVED: a repair line and a left-unchanged note can carry a name from a config or a path; an escape byte in it would reach the terminal as a control sequence.
    it('prints a repair line and a left-unchanged note with an escape byte in the name escaped', async () => {
      const ESC = String.fromCharCode(27)
      removeStandIn = tokenGoatOnPath('9.8.7')
      vi.spyOn(repairModule, 'runDoctorRepair').mockResolvedValue({ repairs: [`fixed a${ESC}[2Jb`], errors: [], notices: [`kept c${ESC}[2Jd`] })
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(true)
      vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
      await runDoctorAndExit({ rootDir: projectRoot, processes: [], fix: true }).then(() => undefined, () => undefined)
      const printed = lines.join('\n')
      expect(printed).toContain('fixed a')
      expect(printed).toContain('kept c')
      expect(printed).not.toContain(ESC)
    })

    // CAPTURE: the same scratch-home run listed "✓ Enabled semantic embeddings (indexing.embeddings_enabled = true)" under "Repairs applied:" although the save that would apply it had failed.
    it('does not list a config repair as applied when the config could not be saved', async () => {
      const { out } = await failingFix()

      expect(out).not.toContain('Restored permissive read access')
      expect(out).toContain('No automatic repairs needed.')
    })

    it('does not download the model against an offline switch it failed to turn off', async () => {
      const config = configModule.defaultConfig()
      config.network.offline = true
      config.indexing.embeddings_enabled = false
      vi.spyOn(configModule, 'loadConfig').mockReturnValue(config)
      vi.spyOn(configModule, 'saveConfig').mockImplementation(() => { throw new Error('EPERM: operation not permitted') })
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const ensureSpy = vi.spyOn(embedModel, 'ensureModelFiles').mockResolvedValue('mock-dir')

      const result = await runDoctorRepair({ rootDir: projectRoot })

      expect(ensureSpy).not.toHaveBeenCalled()
      expect(result.repairs.filter((r) => r.includes('network.offline') || r.includes('embeddings_enabled'))).toEqual([])
      expect(result.errors[0]).toBe('Failed to update configuration: EPERM: operation not permitted. Not applied: Restored network access (network.offline = false); Enabled semantic embeddings (indexing.embeddings_enabled = true)')
    })
  })

  describe('runDoctorRepair against the real config layering', () => {
    // No loadConfig/saveConfig spies: the repair loads the effective config and saves through the real config module into the isolated TOKEN_GOAT_HOME. Provenance: CAPTURE (a scratch-home run of 2.9.29 where an env var and a repo's .token-goat.toml landed in the global config.toml); 4321 is HAND-DERIVED, inside the 50-100000 clamp of bash_compress.max_lines.
    function writeProjectToml(): void {
      fs.writeFileSync(path.join(projectRoot, '.token-goat.toml'), '[bash_compress]\nmax_lines = 4321\n')
    }

    function captureLog(): string[] {
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
      return lines
    }

    afterEach(() => {
      configModule.invalidateConfigCache()
      try { fs.rmSync(configPath(), { force: true }) } catch { /* nothing written */ }
    })

    it('persists neither an env override nor the repo file, and names the variable instead of claiming a fix', async () => {
      writeProjectToml()
      // A global setting the repair does flip, so the save happens and whatever else the effective config carried would ride along with it.
      fs.mkdirSync(path.dirname(configPath()), { recursive: true })
      fs.writeFileSync(configPath(), '[indexing]\ncross_project_symbols = false\n')
      vi.stubEnv('TOKEN_GOAT_OFFLINE', '1')
      vi.stubEnv('TOKEN_GOAT_REDACTION_STRICT', '1')
      configModule.invalidateConfigCache()
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const ensureSpy = vi.spyOn(embedModel, 'ensureModelFiles').mockResolvedValue('mock-dir')
      captureLog()

      const result = await runDoctorRepair({ rootDir: projectRoot })

      const saved = fs.existsSync(configPath()) ? fs.readFileSync(configPath(), 'utf8') : ''
      expect(saved).toMatch(/cross_project_symbols\s*=\s*true/)
      expect(saved).not.toContain('4321')
      expect(saved).not.toContain('strict = true')
      expect(result.repairs.join('\n')).not.toContain('Restored network access')
      expect(result.notices.join('\n')).toContain('TOKEN_GOAT_OFFLINE')
      expect(ensureSpy).not.toHaveBeenCalled()
      expect(result.errors).toHaveLength(0)
    })

    it('has the model check name the environment variable rather than advise a repair that cannot lift it', () => {
      vi.stubEnv('TOKEN_GOAT_OFFLINE', '1')
      configModule.invalidateConfigCache()
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)

      const result = checkEmbeddingModel(configModule.loadConfig(projectRoot), projectRoot)

      expect(result.status).toBe('warn')
      expect(result.message).toContain('TOKEN_GOAT_OFFLINE')
      expect(result.message).not.toContain('doctor --repair')
    })

    it('still restores network access when the global file is what turned offline mode on', async () => {
      fs.mkdirSync(path.dirname(configPath()), { recursive: true })
      fs.writeFileSync(configPath(), '[network]\noffline = true\n')
      configModule.invalidateConfigCache()
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      const ensureSpy = vi.spyOn(embedModel, 'ensureModelFiles').mockResolvedValue('mock-dir')
      captureLog()

      const result = await runDoctorRepair({ rootDir: projectRoot })

      expect(result.repairs).toContain('Restored network access (network.offline = false)')
      expect(fs.readFileSync(configPath(), 'utf8')).toMatch(/offline\s*=\s*false/)
      expect(ensureSpy).toHaveBeenCalled()
    })

    it('never persists embeddings_enabled = true over an environment switch that turns embeddings off', async () => {
      vi.stubEnv('TOKEN_GOAT_EMBEDDINGS_ENABLED', '0')
      configModule.invalidateConfigCache()
      vi.spyOn(embedModel, 'modelFilesPresent').mockReturnValue(false)
      vi.spyOn(embedModel, 'ensureModelFiles').mockResolvedValue('mock-dir')
      captureLog()

      const result = await runDoctorRepair({ rootDir: projectRoot })

      const saved = fs.existsSync(configPath()) ? fs.readFileSync(configPath(), 'utf8') : ''
      expect(saved).not.toMatch(/embeddings_enabled\s*=\s*true/)
      expect(result.repairs.join('\n')).not.toContain('Enabled semantic embeddings')
      expect(result.notices.join('\n')).toContain('TOKEN_GOAT_EMBEDDINGS_ENABLED')
    })
  })
})
