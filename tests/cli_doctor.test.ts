import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { checkConfigValid, checkInstall, checkDiskSpace, checkCopilotCli, checkHookShim, checkCompactionChannel, checkHookLatency, checkTsCompiler, checkTreeSitter, runDoctor, runDoctorAndExit, runDoctorChecks } from '../src/cli_doctor.js'
import { GUARD_VERSION } from '../src/hook_guard.js'
import { checkDbExists, checkSymbolCount, checkEmbeddingCoverage, checkParserFreshness, checkDirtyQueueHealth, dbCategoryBreakdown } from '../src/cli_doctor_index.js'
import { checkMcpProcessHealth, isTokenGoatResidentProcess, processListOutput, readWindowsProcesses, type ProcessInfo } from '../src/cli_doctor_process.js'
import { checkGlobalMcpConfig } from '../src/cli_doctor_platforms.js'
import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { nativeHookCommandLine } from '../src/native_hook.js'
import { recordCreatedConfig, takeCreatedConfig } from '../src/bridges/created_configs.js'
import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { CODEX_HOOK_SCRIPT } from '../src/bridges/codex.js'
import { classifyTreeSitterLoadError } from '../src/cli_doctor.js'
import { missingTreeSitterGrammarPackages, oversizeEmbedSha, setTreeSitterCoreForTesting } from '../src/parser.js'
import Module, { createRequire } from 'node:module'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { drainHeartbeatPathFor, workerPidPath } from '../src/worker_lifecycle.js'
import { getDb } from '../src/db.js'
import { writeRealDb } from './helpers/real-db.js'
import { clearModuleCaches } from '../src/reset.js'
import { setTsModuleForTesting } from '../src/ts_compiler.js'
import { setSkillOutputsDirForTesting } from '../src/skill_cache.js'
import { normalizePath } from '../src/paths.js'
import { GLOBAL_SCHEMA_SQL, HOOK_PROBE_ENV } from '../src/stats.js'
import { PARSER_FINGERPRINT } from '../src/parser_fingerprint.js'
import { MAX_SYMBOL_BODY_CHARS } from '../src/parser.js'
import { checkSymbolBodySize, OVERSIZED_BODY_PROBE_SQL } from '../src/symbol_body_probe.js'
import { PACKAGE_NAME, VERSION } from '../src/version.js'
import { defaultConfig, invalidateConfigCache, loadConfig, saveConfig, type Config } from '../src/config.js'
import { clearUpdateCheck, seedUpdateCheck } from './helpers/update-check.js'
import { run } from '../src/cli.js'
import type * as CliContextStats from '../src/cli_context_stats.js'
import type * as EmbedModel from '../src/embed_model.js'
import type * as ChildProcess from 'child_process'

// runContextStats is `async` (needed for --fix's confirm-gate); runDoctorAndExit's own --context path used to call it fire-and-forget with no await, which turned a synchronous throw into a silently-swallowed unhandled promise rejection instead of propagating like every other doctor error. Mock it to throw so we can assert runDoctorAndExit's own returned promise rejects.
vi.mock('../src/cli_context_stats.js', async (importOriginal) => {
  const original = await importOriginal<typeof CliContextStats>()
  return { ...original, runContextStats: vi.fn(original.runContextStats) }
})

// spawnSync is mocked (wrapping the real implementation by default via importOriginal, same pattern as the cli_context_stats mock above) only so one test below can force the df-fallback path's output deterministically, since fs.statfsSync itself can't be stubbed (ESM namespace exports are non-configurable -- see the existing "no module mocking needed" comment further down this file) and a real machine's actual free space can't be controlled from a test.
vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>()
  return { ...original, spawnSync: vi.fn(original.spawnSync) }
})

// The suite's isolated data root never holds the model, so the real modelFilesPresent is false everywhere; the embedding-coverage cases pin it either way through this override, and every other test falls through to the real check.
const modelOverride = vi.hoisted(() => ({ present: null as boolean | null }))
vi.mock('../src/embed_model.js', async (importOriginal) => {
  const original = await importOriginal<typeof EmbedModel>()
  return { ...original, modelFilesPresent: () => modelOverride.present ?? original.modelFilesPresent() }
})

// Passed by every runDoctor test that is not about process health. Gathering the real list shells out to PowerShell for a full Win32_Process listing, which measured 1.2 s of runDoctor's 1.5 s and was the single largest cost in this file. The default gather is still covered, once, below.
const NO_PROCESSES: ProcessInfo[] = []

describe('cli_doctor', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor_test_'))
    // Seeded so the update check in doctor reads the cache instead of asking a registry: the result would otherwise depend on the network and on the version npm serves that day.
    seedUpdateCheck()
  })

  afterEach(() => {
    clearUpdateCheck()
    // checkSymbolCount opens the db via getDb, which caches an open handle per path; close it before rmSync or Windows refuses to delete the locked .db/.db-wal files.
    clearModuleCaches()
    setTsModuleForTesting(undefined)
    setTreeSitterCoreForTesting(undefined)
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  describe('checkMcpProcessHealth', () => {
    it('warns about duplicate MCP launchers and orphaned Node processes without mutating them', () => {
      const result = checkMcpProcessHealth([
        { processId: 1, parentProcessId: 0, name: 'copilot.exe', commandLine: '' },
        { processId: 2, parentProcessId: 1, name: 'node.exe', commandLine: 'npx-cli.js chrome-devtools-mcp@latest' },
        { processId: 3, parentProcessId: 1, name: 'node.exe', commandLine: 'npx-cli.js chrome-devtools-mcp@latest' },
        { processId: 4, parentProcessId: 999, name: 'node.exe', commandLine: 'scripts/selfimprove-scheduler.mjs' },
      ])

      expect(result.status).toBe('warn')
      expect(result.message).toContain('2 Chrome DevTools MCP launchers')
      expect(result.message).toContain('1 orphaned Node process')
    })

    it('does not class a node process whose command line Windows hides as an orphan', () => {
      // Dogfood 2026-11-30: the live worker daemon (pid 29764) came back from Win32_Process with no CommandLine and no ExecutablePath while its owner still read, so its row carried commandLine ''. An empty line is no evidence about the process, and its parent had exited, as every detached daemon's does. The old rule read the missing line as "not a token-goat resident", so doctor advised Stop-Process against the live daemon.
      const result = checkMcpProcessHealth([
        { processId: 1, parentProcessId: 0, name: 'copilot.exe', commandLine: '' },
        { processId: 29764, parentProcessId: 16676, name: 'node.exe', commandLine: '' },
      ])

      expect(result.status, result.message).toBe('ok')
      expect(result.message).not.toMatch(/\d+ orphaned|Stop-Process/)
      expect(result.message, 'the hidden row is named as not judged, never as a stranger').toMatch(/not judged \(pid 29764\)/)

      // A real orphan beside the hidden row: the advice still names the orphan, and the hidden pid never follows Stop-Process.
      const mixed = checkMcpProcessHealth([
        { processId: 1, parentProcessId: 0, name: 'copilot.exe', commandLine: '' },
        { processId: 5, parentProcessId: 999, name: 'node.exe', commandLine: 'scripts/selfimprove-scheduler.mjs' },
        { processId: 29764, parentProcessId: 16676, name: 'node.exe', commandLine: '' },
      ])
      expect(mixed.message).toContain('1 orphaned Node process')
      expect(mixed.message).toMatch(/not judged \(pid 29764\)/)
      expect(mixed.message.slice(mixed.message.indexOf('Stop-Process')), 'the hidden pid is never advised for Stop-Process').not.toMatch(/29764/)
    })

    it("does not report token-goat's own detached indexing daemon as an orphan", () => {
      // The daemon is spawned detached on purpose, so it has no live parent from the moment it starts. Flagging it fired this warning on nearly every install, and the advice attached to it -- terminate the orphan -- would stop incremental indexing.
      const result = checkMcpProcessHealth([
        { processId: 1, parentProcessId: 0, name: 'copilot.exe', commandLine: '' },
        { processId: 7, parentProcessId: 999, name: 'node.exe', commandLine: 'C:\\dist\\token-goat.mjs --worker-daemon' },
      ])

      expect(result.status, result.message).toBe('ok')
      expect(result.message, 'the ok message states nothing was found, not a count').not.toMatch(/\d+ orphaned/)
    })

    it("does not report token-goat's own detached hook server as an orphan", () => {
      const result = checkMcpProcessHealth([
        { processId: 1, parentProcessId: 0, name: 'copilot.exe', commandLine: '' },
        { processId: 8, parentProcessId: 999, name: 'node.exe', commandLine: 'node.exe C:\\dist\\token-goat.mjs hook-server run --slot 0' },
      ])

      expect(result.status, result.message).toBe('ok')
      expect(result.message, 'the ok message states nothing was found, not a count').not.toMatch(/\d+ orphaned/)
    })

    it('identifies resident background processes cleanly and rejects unrelated scripts', () => {
      expect(isTokenGoatResidentProcess('node.exe C:\\dist\\token-goat.mjs --worker-daemon')).toBe(true)
      expect(isTokenGoatResidentProcess('node C:\\dist\\token-goat.mjs hook-server run --slot 0')).toBe(true)
      expect(isTokenGoatResidentProcess('"C:\\Program Files\\nodejs\\node.exe" scripts/selfimprove-scheduler.mjs')).toBe(false)
      expect(isTokenGoatResidentProcess('node.exe orphan_probe.js')).toBe(false)
      expect(isTokenGoatResidentProcess('')).toBe(false)
    })

    it('still reports a genuinely parentless Node process alongside the daemon', () => {
      // The carve-out must be the daemon flag specifically, not "any parentless node.exe once a daemon is present" -- otherwise running the daemon would blind the whole check.
      const result = checkMcpProcessHealth([
        { processId: 7, parentProcessId: 999, name: 'node.exe', commandLine: 'C:\\dist\\token-goat.mjs --worker-daemon' },
        { processId: 8, parentProcessId: 998, name: 'node.exe', commandLine: 'scripts/selfimprove-scheduler.mjs' },
      ])

      expect(result.status).toBe('warn')
      expect(result.message, 'only the non-daemon process should be counted').toContain('1 orphaned Node process')
    })

    // Regression: the message used to list a bare PID and say "close stale sessions or terminate specific confirmed orphan PIDs", which a user's agent read as an instruction that these PIDs were token-goat's own and told the user to kill them -- they were an unrelated scheduler script excluded from ever being token-goat's own by the --worker-daemon check above.
    it('names each orphan by its script, and never implies it belongs to token-goat', () => {
      const result = checkMcpProcessHealth([
        { processId: 4, parentProcessId: 999, name: 'node.exe', commandLine: 'scripts/selfimprove-scheduler.mjs' },
      ])

      expect(result.message).toContain('4 (selfimprove-scheduler.mjs)')
      expect(result.message).toContain("None of these are token-goat's own")
      expect(result.message).toContain('confirm what each one is')
    })

    // CAPTURE: `Get-CimInstance Win32_Process`'s CommandLine for a real detached `node orphan_probe.js` process on this machine, quoting the interpreter's own .exe path first -- the interpreter must not win the "what script is this" match just because it also ends in .exe.
    it('names the actual script, not the quoted node.exe interpreter path ahead of it', () => {
      const result = checkMcpProcessHealth([
        { processId: 41584, parentProcessId: 999, name: 'node.exe', commandLine: '"C:\\Program Files\\nodejs\\node.exe" orphan_probe.js' },
      ])

      expect(result.message).toContain('41584 (orphan_probe.js)')
    })
  })

  describe('checkGlobalMcpConfig', () => {
    it('accepts an absent global MCP configuration', () => {
      const configPath = path.join(tempDir, 'mcp-config.json')
      const result = checkGlobalMcpConfig(configPath)

      expect(result.status).toBe('ok')
      expect(result.message).toContain(configPath)
    })

    it('warns when the global configuration cannot be parsed', () => {
      const configPath = path.join(tempDir, 'mcp-config.json')
      fs.writeFileSync(configPath, '{ malformed')

      const result = checkGlobalMcpConfig(configPath)

      expect(result.status).toBe('warn')
      expect(result.message).toContain('unable to audit heavy launchers')
      expect(result.message).toContain(configPath)
    })

    it('ignores non-matching MCP servers without exposing their configuration', () => {
      const configPath = path.join(tempDir, 'mcp-config.json')
      fs.writeFileSync(configPath, JSON.stringify({
        mcpServers: {
          unrelated: { command: 'node', args: ['server.mjs', '--token', 'secret-value'] },
        },
      }))

      const result = checkGlobalMcpConfig(configPath)

      expect(result.status).toBe('ok')
      expect(result.message).toContain('no known heavy global MCP launchers')
      expect(result.message).not.toContain('unrelated')
      expect(result.message).not.toContain('secret-value')
    })

    it('warns only for known heavy npx MCP launchers', () => {
      const configPath = path.join(tempDir, 'mcp-config.json')
      fs.writeFileSync(configPath, JSON.stringify({
        mcpServers: {
          browser: { command: 'npx.cmd', args: ['-y', 'chrome-devtools-mcp@latest'] },
          playwright: { command: 'npx', args: ['@playwright/mcp@latest'] },
        },
      }))

      const result = checkGlobalMcpConfig(configPath)

      expect(result.status).toBe('warn')
      expect(result.message).toContain('1 Chrome DevTools MCP launcher')
      expect(result.message).toContain('1 Playwright MCP launcher')
      expect(result.message).toContain('Move heavy launchers to project scope')
      expect(result.message).not.toContain('browser')
      expect(result.message).not.toContain('playwright:')
    })
  })

  describe('checkDbExists', () => {
    it('returns ok when database exists', () => {
      const dbPath = path.join(tempDir, 'global.db')
      writeRealDb(dbPath)

      const result = checkDbExists(tempDir)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('global.db exists')
      // The healthy message must name the resolved path, exactly as the oversized-db warn branch already does. TOKEN_GOAT_HOME and the data dir resolve independently, so without the path a run against the real global index is indistinguishable from an isolated scratch one -- which is how a dogfood claim of "verified against the isolated index" once stood despite that index holding zero rows.
      expect(result.message).toContain(dbPath)
    })

    it('returns warn when database missing', () => {
      const result = checkDbExists(tempDir)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('not found')
    })

    it('includes file size in message', () => {
      const dbPath = path.join(tempDir, 'global.db')
      writeRealDb(dbPath, 2048)

      const result = checkDbExists(tempDir)
      expect(result.message).toMatch(/\d+ KB/)
    })

    // Regression (task #172): checkDbExists only checked fs.existsSync + reported size, so a 0-byte or truncated file (e.g. from a crash mid-creation) still reported 'ok'. It now validates the SQLite magic header ("SQLite format 3\0") the same way checkConfigValid parses TOML content instead of just checking file presence. CAPTURE (round 12 dogfood, built bundle, isolated home): `doctor` on a 0-byte global.db failed this row and named --repair, then its own later checks opened the file and left a valid 303,104-byte database behind, so --repair found nothing to do. SQLite opens a zero-length file as an empty database; the row says so instead of calling it corrupt.
    it('returns warn (not ok, not fail) for a 0-byte global.db, naming the index rebuild rather than --repair', () => {
      const dbPath = path.join(tempDir, 'global.db')
      fs.writeFileSync(dbPath, '')

      const result = checkDbExists(tempDir)
      expect(result.status).not.toBe('ok')
      expect(result.status).toBe('warn')
      expect(result.message).toContain('empty (0 bytes)')
      expect(result.message).toContain('token-goat index')
      expect(result.message).not.toContain('--repair')
    })

    it('returns fail (not ok) for a truncated global.db missing the SQLite header', () => {
      const dbPath = path.join(tempDir, 'global.db')
      fs.writeFileSync(dbPath, 'SQLite fo')

      const result = checkDbExists(tempDir)
      expect(result.status).not.toBe('ok')
      expect(result.status).toBe('fail')
      expect(result.message).toContain('not a valid SQLite file')
    })
  })

  // Regression (round 10 #37): guards against the worker-draining-to-a-stub-callback failure mode documented in CLAUDE.md's "Critical path" section — a release once shipped with the queue drain wired to a default stub, so files were marked indexed while the parser never ran and `symbols` stayed permanently empty. No existing doctor check caught this because checkDbExists only validates the SQLite header, not table contents.
  describe('checkSymbolCount', () => {
    it('returns ok (no database yet) when global.db does not exist', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const result = checkSymbolCount(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no database yet')
    })

    it('returns ok when files are indexed and symbols exist', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)').run(
        'src/main.ts',
        'sha',
        1,
        'typescript',
        1,
      )
      db.prepare(
        'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('src/main.ts', 'main', 'function', 1, 2, '', '')

      const result = checkSymbolCount(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('1 symbol')
    })

    // Previously reported ok ("no files indexed yet, nothing to expect"). That is the wrong reading: an existing-but-empty index makes every read command return empty, which an agent reads as a genuine "not found" rather than as missing data. A whole verification pass was once accepted on an empty scratch index for exactly this reason -- semantic printed "no matches" and that looked like a result. Warn and name the remedy instead.
    it('warns when the database exists but nothing is indexed', () => {
      const dbPath = path.join(tempDir, 'global.db')
      getDb(dbPath) // creates the schema but inserts nothing
      const result = checkSymbolCount(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('no files indexed')
      expect(result.message).toContain('token-goat index .')
    })

    it('warns when files are indexed but the symbols table is empty (stub-callback regression)', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)').run(
        'src/main.ts',
        'sha',
        1,
        'typescript',
        1,
      )
      // Deliberately no INSERT into symbols — simulates the worker draining files into a stub callback that never invoked the parser.

      const result = checkSymbolCount(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('0 symbols extracted')
    })

    // Regression: global.db is a single machine-wide index shared across every project ever indexed (see the projectScopeClause fix, commit 6a5ac228, which scoped map/semantic/ find/dead but never touched checkSymbolCount even though it was added in that same commit). Without a rootDir scope, a project whose OWN parser is broken (0 symbols for its own files) gets masked by an unrelated project's symbols sharing the same global.db -- the exact stub-callback failure mode this check exists to catch goes silently unreported as long as some other project happens to have symbols indexed too.
    it('scopes counts to rootDir, catching a broken project masked by another project sharing global.db', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const brokenRoot = path.join(tempDir, 'proj-broken')
      const healthyRoot = path.join(tempDir, 'proj-healthy')

      // Broken project: file indexed, but the parser never ran -- zero of ITS symbols. Stored via normalizePath(), matching the invariant every real writer relies on (see worker.ts's dirty-queue write doc comment, line ~138) -- a raw backslash-replace here would drift from the real on-disk key on platforms where normalizePath() does more than swap separators (e.g. macOS's /var -> /private/var alias, or Windows 8.3 short-name expansion when %TEMP% is pinned to short form), silently breaking the rootDir LIKE-prefix match this test exists to exercise.
      db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)').run(
        normalizePath(path.join(brokenRoot, 'src', 'main.ts')),
        'sha',
        1,
        'typescript',
        1,
      )

      // Unrelated healthy project sharing the same global.db, with real symbols.
      const healthyFile = normalizePath(path.join(healthyRoot, 'src', 'main.ts'))
      db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)').run(
        healthyFile,
        'sha',
        1,
        'typescript',
        1,
      )
      db.prepare(
        'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(healthyFile, 'main', 'function', 1, 2, '', '')

      const result = checkSymbolCount(dbPath, brokenRoot)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('0 symbols extracted')
    })
  })

  // Symbol coverage and embedding coverage fail independently, and only the first was ever reported. Every terminal skip in indexFileEmbeddings (a file over indexing.large_file_symbol_only_kb, a .profile-meta.xml, oversized Salesforce metadata, a document with no extractable text) stamps a real embed_sha so the worker stops re-reading the file -- correct individually, and it also means such a file is indistinguishable from an embedded one at the freshness gate and is never retried. Nothing summed those skips, so a real index was found with 356 of 11000 files embedded while every doctor check read ok, and `semantic` reported finding nothing using the same words it uses after searching everything.
  describe('checkEmbeddingCoverage', () => {
    // tests/setup/isolate-home.ts sets TOKEN_GOAT_EMBEDDINGS_ENABLED=false for the whole suite, so without this every case below would return early down the "disabled" branch and pass while asserting nothing about coverage -- the same shape of trap the check itself exists to catch. Turn it on for this block, and let the disabled case turn it back off explicitly so that it discriminates instead of agreeing with the ambient default.
    let prevEmbedEnv: string | undefined
    beforeEach(() => {
      prevEmbedEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
      process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
      // The cases below are about coverage with the model installed; the model-missing case sets false itself.
      modelOverride.present = true
      clearModuleCaches()
    })
    afterEach(() => {
      modelOverride.present = null
      if (prevEmbedEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
      else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbedEnv
      clearModuleCaches()
    })

    // HAND-DERIVED: with the model not installed, every file is unembedded for that one reason, which the Embedding model check already reports; a second warning would be the same fault counted twice.
    it('reports ok and points at the Embedding model check when the model is not installed', () => {
      modelOverride.present = false
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      for (let i = 0; i < 10; i++) insertFile(db, `src/f${i}.ts`)
      const result = checkEmbeddingCoverage(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('model not installed')
      expect(result.message).toContain('Embedding model')
    })

    const insertFile = (db: ReturnType<typeof getDb>, p: string) =>
      db
        .prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)')
        .run(p, 'sha', 1, 'typescript', 1)
    const insertChunk = (db: ReturnType<typeof getDb>, p: string) =>
      db
        .prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
        .run(p, 1, 2, 'body', 'symbol')

    // HAND-DERIVED: a fresh install with the model missing and nothing embedded has one fault, so the full doctor run must raise one warning about it, not one per check that observes it.
    it('raises exactly one embedding warning through runDoctor when the model is missing and nothing is embedded', async () => {
      modelOverride.present = false
      const db = getDb(path.join(tempDir, 'global.db'))
      for (let i = 0; i < 10; i++) insertFile(db, normalizePath(path.join(tempDir, `src/f${i}.ts`)))
      const results = await runDoctor(tempDir, path.join(tempDir, 'config.toml'), tempDir, NO_PROCESSES)
      const warned = results.filter((r) => r.status === 'warn' && /^Embedding (model|coverage)$/.test(r.name)).map((r) => r.name)
      expect(warned).toEqual(['Embedding model'])
    })

    it('returns ok (no database yet) when global.db does not exist', () => {
      const result = checkEmbeddingCoverage(path.join(tempDir, 'global.db'))
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no database yet')
    })

    it('returns ok when most indexed files have embeddings', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      for (let i = 0; i < 10; i++) insertFile(db, `src/f${i}.ts`)
      for (let i = 0; i < 8; i++) insertChunk(db, `src/f${i}.ts`)
      const result = checkEmbeddingCoverage(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('8 of 10')
    })

    const stampFile = (db: ReturnType<typeof getDb>, p: string, embedSha: string) =>
      db
        .prepare('INSERT INTO files (path, sha, mtime, language, indexed_at, embed_sha) VALUES (?, ?, ?, ?, ?, ?)')
        .run(p, 'sha', 1, 'typescript', 1, embedSha)

    // Provenance: HAND-DERIVED shapes of the two causes the live index held on 2026-09-24 (CAPTURE counts): in aws-cdk, 25,840 files with a NULL embed_sha, left by a worker stopped with its embeds still queued, against 202 over the 500 KB symbol-only cap. The warning called the cap "the usual reason" and prescribed 'index --force' for all of them.
    it('names files still owed an embed, and the command that embeds them now', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      stampFile(db, 'src/f0.ts', 'sha')
      insertChunk(db, 'src/f0.ts')
      for (let i = 1; i < 10; i++) insertFile(db, `src/f${i}.ts`)
      const result = checkEmbeddingCoverage(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('1 of 10')
      expect(result.message).toContain('10%')
      expect(result.message).toContain("9 files are still owed an embed: the worker embeds them while it is idle, or run `token-goat index` in the project to embed them now.")
      // No file here is over the cap, so naming it would send the reader to a setting that changes nothing.
      expect(result.message).not.toContain('large_file_symbol_only_kb')
      expect(result.message).not.toContain('--force')
      // ...and must say the symbol side still works, so this does not read as a broken index.
      expect(result.message).toContain('Exact symbol lookups are unaffected')
    })

    it('names the size cap only for the files it kept out', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const kb = loadConfig().indexing.large_file_symbol_only_kb
      stampFile(db, 'src/f0.ts', 'sha')
      insertChunk(db, 'src/f0.ts')
      for (let i = 1; i < 3; i++) stampFile(db, `src/big${i}.ts`, oversizeEmbedSha('sha', kb))
      // Embedded and produced no chunks: a file with nothing to embed, owed nothing and not over the cap.
      for (let i = 3; i < 10; i++) stampFile(db, `src/empty${i}.ts`, 'sha')
      const result = checkEmbeddingCoverage(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain(`2 files are over indexing.large_file_symbol_only_kb (currently ${kb} KB) and indexed for symbols only`)
      expect(result.message).toContain("the next `token-goat index` embeds them.")
      expect(result.message).not.toContain('owed')
    })

    it('counts a size-cap stamp taken under an older cap as owed, not as over the cap', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const kb = loadConfig().indexing.large_file_symbol_only_kb
      for (let i = 0; i < 4; i++) stampFile(db, `src/big${i}.ts`, oversizeEmbedSha('sha', kb - 1))
      const result = checkEmbeddingCoverage(dbPath)
      expect(result.message).toContain('4 files are still owed an embed')
      expect(result.message).not.toContain('over indexing.large_file_symbol_only_kb')
    })

    // The discriminating case. One heavily-chunked file produces many chunk ROWS while covering one file; counting rows instead of distinct paths would read 50 chunks against 10 files as healthy coverage and hide exactly the condition this check exists to find. Replacing COUNT(DISTINCT file_path) with COUNT(*) in getEmbeddingCoverage turns this test red and leaves the two tests above green.
    it('counts distinct embedded files, not chunk rows', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      for (let i = 0; i < 10; i++) insertFile(db, `src/f${i}.ts`)
      for (let i = 0; i < 50; i++) insertChunk(db, 'src/f0.ts')
      const result = checkEmbeddingCoverage(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('1 of 10')
    })

    // Off on purpose is not a health problem. Warning here would be a warning that can never clear while the setting stands, which is noise the reader learns to ignore.
    it('returns ok without warning when embeddings are disabled by config', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      for (let i = 0; i < 10; i++) insertFile(db, `src/f${i}.ts`)
      process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'false'
      clearModuleCaches()
      const result = checkEmbeddingCoverage(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('disabled')
    })
  })

  describe('checkParserFreshness', () => {
    // Fixture provenance: CAPTURE. The two stale shapes below are the two the real global.db actually holds -- 12,163 rows with parser_sha NULL (written before the column existed) and 338 with a superseded digest -- measured against 5,007 rows on the running build.
    const insertParsed = (db: ReturnType<typeof getDb>, p: string, parserSha: string | null) =>
      db
        .prepare('INSERT INTO files (path, sha, mtime, language, indexed_at, parser_sha) VALUES (?, ?, ?, ?, ?, ?)')
        .run(p, 'sha', 1, 'typescript', 1, parserSha)

    it('returns ok (no database yet) when global.db does not exist', () => {
      const result = checkParserFreshness(path.join(tempDir, 'nope.db'))
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no database yet')
    })

    it('returns ok when the whole index was written by the running parser', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      for (let i = 0; i < 10; i++) insertParsed(db, `src/f${i}.ts`, PARSER_FINGERPRINT)
      const result = checkParserFreshness(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('10 of 10')
    })

    // Calibration for every negative below: without a case that fires, "did not warn" is satisfied just as well by a check that can never warn at all.
    it('warns when most of the index predates the running parser', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      for (let i = 0; i < 9; i++) insertParsed(db, `src/f${i}.ts`, 'aaaaaaaaaaaaaaaa')
      insertParsed(db, 'src/f9.ts', PARSER_FINGERPRINT)
      const result = checkParserFreshness(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('9 of 10')
      expect(result.message).toContain('90%')
      // A number with no action is not a diagnosis. Name the command, and say --force is not it, because the neighbouring embedding warning does recommend --force and a reader who has seen that one will reach for it here too.
      expect(result.message).toContain("token-goat index")
      expect(result.message).toContain('--force is not needed')
    })

    // The discriminating case. `parser_sha IS NULL` is 12,163 of the 17,508 rows in the real index -- rows written before the column existed -- and every freshness gate already treats them as stale. A `parser_sha != ?` comparison instead of counting the matches would drop every NULL row from BOTH sides of the ratio and report a fully stale index as 100% fresh.
    it('counts a NULL parser_sha as stale rather than dropping the row', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      for (let i = 0; i < 9; i++) insertParsed(db, `src/f${i}.ts`, null)
      insertParsed(db, 'src/f9.ts', PARSER_FINGERPRINT)
      const result = checkParserFreshness(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('9 of 10')
    })

    it('scopes the count to the project when a root is given', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const root = normalizePath(path.join(tempDir, 'proj'))
      for (let i = 0; i < 4; i++) insertParsed(db, `${root}/src/f${i}.ts`, PARSER_FINGERPRINT)
      // A different project being far behind must not drag this one's verdict down.
      for (let i = 0; i < 50; i++) insertParsed(db, `${normalizePath(tempDir)}/other/f${i}.ts`, null)
      const result = checkParserFreshness(dbPath, root)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('4 of 4')
    })

    // Fixture provenance: HAND-DERIVED. The expected commands are the ones suggestedIndexCommand (src/index_health.ts) gives; the probe that plain `token-goat index .` reparses an untracked stale row too was run on a scratch repo with a scratch home.
    it('names the index command that fits the project: --walk outside a git checkout, plain inside one', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const gitRoot = normalizePath(path.join(tempDir, 'proj-git'))
      const plainRoot = normalizePath(path.join(tempDir, 'proj-plain'))
      fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true })
      fs.mkdirSync(plainRoot, { recursive: true })
      for (const root of [gitRoot, plainRoot]) for (let i = 0; i < 4; i++) insertParsed(db, `${root}/src/f${i}.ts`, 'aaaaaaaaaaaaaaaa')

      const inGit = checkParserFreshness(dbPath, gitRoot)
      const outside = checkParserFreshness(dbPath, plainRoot)

      expect(inGit.status).toBe('warn')
      expect(inGit.message).toContain(`token-goat index "${gitRoot}"`)
      expect(inGit.message).not.toContain('--walk')
      expect(outside.message).toContain(`token-goat index "${plainRoot}" --walk`)
    })

    it('returns ok (no indexed files yet) on an empty index rather than dividing by zero', () => {
      const dbPath = path.join(tempDir, 'global.db')
      getDb(dbPath)
      const result = checkParserFreshness(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no indexed files yet')
    })
  })

  // The manifest token-goat prints ahead of a compaction reaches the summarizing model through a route Claude Code does not document, so if that route ever closes nothing throws and nothing fails -- the only symptom is summaries that stop naming real paths. postCompactHandler records how many sent paths came back out of each summary; this check is what turns that record into something a person sees. Its whole difficulty is not crying wolf, so most of what is pinned here is the cases where it must stay quiet.
  describe('checkCompactionChannel', () => {
    // Every existing caller below seeds rows at the current (post-fix) VERSION by default, since they mean to exercise the ordinary working/dead-channel logic, not the version gate itself.
    function seedDetails(dbPath: string, details: string[], tgVersion: string | null = VERSION): void {
      const db = getDb(dbPath)
      db.exec(GLOBAL_SCHEMA_SQL)
      const stmt = db.prepare("INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, tg_version) VALUES (?, 'compact_summary', 0, 0, ?, ?)")
      for (const d of details) stmt.run(Date.now(), d, tgVersion)
    }

    it('returns ok when there is no database yet', () => {
      const result = checkCompactionChannel(path.join(tempDir, 'global.db'))
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no database yet')
    })

    it('returns ok when no compaction has been measured', () => {
      const dbPath = path.join(tempDir, 'global.db')
      getDb(dbPath)
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no compaction has been measured yet')
    })

    it('reports how many paths survived when the channel is working', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, ['trigger=auto bytes=900 est_tokens=300 manifest_paths=3/4', 'trigger=auto bytes=800 est_tokens=270 manifest_paths=2/4'])
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('5/8 sampled paths survived')
    })

    it('warns only after a full window of compactions that each had paths to find and found none', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, Array.from({ length: 5 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6'))
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('PreCompact')
    })

    it('stays quiet when only some of the window found nothing, because one paraphrased summary is not a broken channel', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, [
        ...Array.from({ length: 4 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6'),
        'trigger=auto bytes=700 est_tokens=240 manifest_paths=1/6',
      ])
      expect(checkCompactionChannel(dbPath).status).toBe('ok')
    })

    it('stays quiet below a full window even when every one of them found nothing', () => {
      // Four dead compactions is suggestive, not conclusive: a run of short sessions can each legitimately produce a summary that names nothing. Accusing the harness on thin evidence is the failure mode that would get this check ignored.
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, Array.from({ length: 4 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6'))
      expect(checkCompactionChannel(dbPath).status).toBe('ok')
    })

    it('ignores compactions that had nothing to look for, rather than counting them as failures', () => {
      // manifest_paths=0/0 means the session had touched no files, so the summary could not have reproduced one. Counting those as evidence would make a machine that mostly runs short sessions report a dead channel forever.
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, Array.from({ length: 8 }, () => 'trigger=auto bytes=100 est_tokens=34 manifest_paths=0/0'))
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no compaction has been measured yet')
    })

    it('reads the most recent compactions, so a channel that recovered is not condemned by old rows', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, [
        ...Array.from({ length: 6 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6'),
        ...Array.from({ length: 5 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=4/6'),
      ])
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('20/30 sampled paths survived')
    })

    it('does not let a run of no-file sessions starve the fetch below a full window of conclusive rows', () => {
      // FORMAT-DERIVED: the manifest_paths=X/Y token shape is taken from postCompactHandler's own recordStat call (src/hooks_compact.ts:519), not captured from a real run. 16 of the most recent rows are inconclusive (sampled=0, e.g. a short session that touched no files before compacting), and the 5 conclusive rows -- all dead -- sit further back in rowid order. The old fetch (COMPACTION_CHANNEL_WINDOW * 4 = 20 rows) only reached 4 of those 5 conclusive rows and reported ok; the fix pages past the inconclusive run instead of capping the fetch before the sampled===0 predicate runs.
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, [
        ...Array.from({ length: 5 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6'),
        ...Array.from({ length: 16 }, () => 'trigger=auto bytes=100 est_tokens=34 manifest_paths=0/0'),
      ])
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('PreCompact')
    })

    // FORMAT-DERIVED: manifest_paths=0/N is the exact shape d30a8055 documented every pre-fix compaction recorded (322 real summaries, all 0/64), because the survival check only accepted an absolute-path match and every real summarizer rewrites paths relative to the project root. A row from before that fix is not evidence the channel is dead; it is a row the old matcher could never have marked alive regardless of whether the channel worked.
    it('does not report the channel dead on pre-fix rows that could only ever read 0/N', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, Array.from({ length: 5 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6'), '2.9.17')
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no post-fix compaction evidence yet')
    })

    it('reports healthy from older post-fix rows instead of being condemned by more recent pre-fix 0/N rows', () => {
      // The 5 most recent rows (highest rowid, scanned first) are pre-fix and would, unfiltered, fill the window with "dead" evidence on their own and report warn. The 5 older rows behind them are post-fix and genuinely healthy; the fix must skip past the recent pre-fix rows to reach them rather than stopping at the first COMPACTION_CHANNEL_WINDOW rows regardless of version.
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      db.exec(GLOBAL_SCHEMA_SQL)
      const stmt = db.prepare("INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, tg_version) VALUES (?, 'compact_summary', 0, 0, ?, ?)")
      for (let i = 0; i < 5; i++) stmt.run(Date.now(), 'trigger=auto bytes=700 est_tokens=240 manifest_paths=4/6', VERSION)
      for (let i = 0; i < 5; i++) stmt.run(Date.now(), 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6', '2.9.17')
      const result = checkCompactionChannel(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('20/30 sampled paths survived')
    })

    it('is wired into runDoctor rather than only being callable', async () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedDetails(dbPath, Array.from({ length: 5 }, () => 'trigger=auto bytes=700 est_tokens=240 manifest_paths=0/6'))
      const results = await runDoctor(tempDir, path.join(tempDir, 'config.toml'), tempDir, NO_PROCESSES)
      const row = results.find((r) => r.name === 'Compaction channel')
      expect(row, `no Compaction channel row in: ${results.map((r) => r.name).join(', ')}`).toBeDefined()
      expect(row?.status).toBe('warn')
    })
  })

  describe('checkHookLatency', () => {
    // stats.ts stores ts in epoch seconds; `ts` defaults to now. A population is `durations` repeated to reach `n` rows, because the verdict ignores a pair with fewer than 20 samples.
    function seedHookDurations(dbPath: string, event: string, durations: number[], harness = 'claudecode', ts = Math.floor(Date.now() / 1000)): void {
      const db = getDb(dbPath)
      db.exec(GLOBAL_SCHEMA_SQL)
      const stmt = db.prepare(
        "INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, harness, duration_ms) VALUES (?, ?, 0, 0, ?, ?)",
      )
      durations.forEach((d) => stmt.run(ts, `hook:${event}`, harness, d))
    }

    it('returns ok when there is no database yet', () => {
      const result = checkHookLatency(path.join(tempDir, 'global.db'))
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no database yet')
    })

    it('returns ok when no hook has ever been measured', () => {
      const dbPath = path.join(tempDir, 'global.db')
      getDb(dbPath)
      const result = checkHookLatency(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no hooks measured yet')
    })

    // HAND-DERIVED: fixed durations chosen so the p95 sits unambiguously on one side of the warn threshold.
    it('reports ok with the worst p95 when latency is healthy', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedHookDurations(dbPath, 'post_tool_use', Array.from({ length: 25 }, (_, i) => 20 + (i % 5) * 5))
      const result = checkHookLatency(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('post_tool_use')
      expect(result.message).toContain('claudecode')
    })

    it('warns when a hook is running a p95 above the threshold', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedHookDurations(dbPath, 'pre_tool_use', Array.from({ length: 25 }, (_, i) => 1700 + (i % 5) * 75))
      const result = checkHookLatency(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('pre_tool_use')
    })

    // HAND-DERIVED: a pair needs 20 samples seen within 24h to be judged; counts and ages are chosen on each side of those lines.
    it('judges a pair only on its own samples and names its harness, not the total across every pair', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedHookDurations(dbPath, 'pre_tool_use', Array(25).fill(1900), 'opencode')
      seedHookDurations(dbPath, 'post_tool_use', Array(100).fill(30), 'claudecode')
      const result = checkHookLatency(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('25 calls')
      expect(result.message).not.toContain('125')
      expect(result.message).toContain('opencode')
    })

    it('does not warn about a slow pair last seen three days ago, and says when it was', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedHookDurations(dbPath, 'pre_tool_use', Array(25).fill(1900), 'opencode', Math.floor(Date.now() / 1000) - 3 * 86400)
      const result = checkHookLatency(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('3d')
      expect(result.message).toContain('opencode')
    })

    it('does not warn on a recent slow pair with only five samples', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedHookDurations(dbPath, 'pre_tool_use', Array(5).fill(1900), 'opencode')
      expect(checkHookLatency(dbPath).status).toBe('ok')
    })

    // HAND-DERIVED: one event and host, two tools; Agent is hot (1900ms) and Read cool (30ms), each with 25 samples. The tool column is the one src/relay.ts writes (queue_ms/tool attribution columns).
    function seedToolDurations(dbPath: string, tool: string, duration: number, ts: number): void {
      const db = getDb(dbPath)
      db.exec(GLOBAL_SCHEMA_SQL)
      const stmt = db.prepare("INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, harness, duration_ms, tool) VALUES (?, 'hook:pre_tool_use', 0, 0, 'claudecode', ?, ?)")
      for (let i = 0; i < 25; i++) stmt.run(ts, duration, tool)
    }

    it('names the slow tool when a hot Agent row sits beside a cool Read row of one event and host', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const now = Math.floor(Date.now() / 1000)
      seedToolDurations(dbPath, 'Agent', 1900, now)
      seedToolDurations(dbPath, 'Read', 30, now)
      const result = checkHookLatency(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('Agent')
      expect(result.message).not.toContain('Read')
    })

    it('names the tool in the too-old and the worst-p95 messages too, and shows it display-safe', () => {
      const staleDb = path.join(tempDir, 'stale.db')
      seedToolDurations(staleDb, 'Agent', 1900, Math.floor(Date.now() / 1000) - 3 * 86400)
      expect(checkHookLatency(staleDb).message).toContain('Agent')
      const okDb = path.join(tempDir, 'ok.db')
      const now = Math.floor(Date.now() / 1000)
      seedToolDurations(okDb, 'Agent', 40, now)
      seedToolDurations(okDb, 'Read', 30, now)
      const ok = checkHookLatency(okDb)
      expect(ok.status).toBe('ok')
      expect(ok.message).toContain('Agent')
      const hostileDb = path.join(tempDir, 'hostile.db')
      seedToolDurations(hostileDb, 'Ag\u001b[31ment', 1900, now)
      expect(checkHookLatency(hostileDb).message).not.toContain('\u001b')
    })

    it('keeps the text of a row with no tool as before', () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedHookDurations(dbPath, 'pre_tool_use', Array(25).fill(1900), 'opencode')
      expect(checkHookLatency(dbPath).message).toContain('pre_tool_use (opencode) is running a p95 of')
    })

    it('is wired into runDoctor rather than only being callable', async () => {
      const dbPath = path.join(tempDir, 'global.db')
      seedHookDurations(dbPath, 'pre_tool_use', Array.from({ length: 25 }, (_, i) => 1700 + (i % 5) * 75))
      const results = await runDoctor(tempDir, path.join(tempDir, 'config.toml'), tempDir, NO_PROCESSES)
      const row = results.find((r) => r.name === 'Hook latency')
      expect(row, `no Hook latency row in: ${results.map((r) => r.name).join(', ')}`).toBeDefined()
      expect(row?.status).toBe('warn')
    })

    // hooks.latency_budget_ms replaced a hardcoded 1500. These assert on the verdict checkHookLatency actually reached for a fixed population, which is the only thing that proves the consumer read the key rather than the key merely parsing. HAND-DERIVED: the same 20-40ms durations the healthy case above uses, whose p95 is far below the 1500 default and far above a 10ms budget, so the verdict is decided by the budget alone and by nothing about the data.
    describe('hooks.latency_budget_ms', () => {
      const HEALTHY_DURATIONS = Array.from({ length: 25 }, (_, i) => 20 + (i % 5) * 5)

      function verdictWithConfig(mutate: (c: Config) => void): { status: string; message: string } {
        const cfg = defaultConfig()
        mutate(cfg)
        saveConfig(cfg)
        invalidateConfigCache()
        const dbPath = path.join(tempDir, 'global.db')
        seedHookDurations(dbPath, 'pre_tool_use', HEALTHY_DURATIONS)
        return checkHookLatency(dbPath)
      }

      afterEach(() => {
        delete process.env['TOKEN_GOAT_HOOK_LATENCY_BUDGET_MS']
        saveConfig(defaultConfig())
        invalidateConfigCache()
      })

      it('the default leaves the pre-change verdict unchanged for a population the old 1500 constant called healthy', () => {
        expect(defaultConfig().hooks.latency_budget_ms).toBe(1500)
        const result = verdictWithConfig(() => {})
        expect(result.status).toBe('ok')
      })

      it('lowering it through config flips the same population to warn', () => {
        const result = verdictWithConfig((c) => {
          c.hooks.latency_budget_ms = 10
        })
        expect(result.status).toBe('warn')
        expect(result.message).toContain('pre_tool_use')
      })

      it('the TOKEN_GOAT_HOOK_LATENCY_BUDGET_MS env override beats the file the consumer would otherwise have read', () => {
        process.env['TOKEN_GOAT_HOOK_LATENCY_BUDGET_MS'] = '10'
        const result = verdictWithConfig((c) => {
          c.hooks.latency_budget_ms = 100000
        })
        expect(loadConfig().hooks.latency_budget_ms).toBe(10)
        expect(result.status).toBe('warn')
      })

      it('clamps an out-of-bounds file value to the bounds table rather than honouring it', () => {
        const cfg = defaultConfig()
        cfg.hooks.latency_budget_ms = 10_000_000
        saveConfig(cfg)
        invalidateConfigCache()
        expect(loadConfig().hooks.latency_budget_ms).toBe(600000)

        cfg.hooks.latency_budget_ms = 0
        saveConfig(cfg)
        invalidateConfigCache()
        expect(loadConfig().hooks.latency_budget_ms).toBe(1)
      })
    })
  })

  // Regression: total DB size (checkDbExists' DB_SIZE_WARN_BYTES) is a lagging proxy for the MAX_SYMBOL_BODY_CHARS pathology -- a healthy-but-large multi-project index can stay well under the 1 GB line while still containing genuinely oversized bodies from a pre-fix minified/generated-file leftover. checkSymbolBodySize goes straight at the direct signal.
  describe('checkSymbolBodySize', () => {
    it('returns ok (no database yet) when global.db does not exist', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const result = checkSymbolBodySize(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no database yet')
    })

    it('returns ok when the largest stored body is within MAX_SYMBOL_BODY_CHARS', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      db.prepare(
        'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('src/main.ts', 'main', 'function', 1, 2, 'return 1', '')

      const result = checkSymbolBodySize(dbPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('no stored symbol body exceeds the cap')
    })

    it('warns when a stored body exceeds MAX_SYMBOL_BODY_CHARS (pre-fix leftover)', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const oversized = 'x'.repeat(200 * 1024)
      db.prepare(
        'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('src/generated.js', 'bloated', 'function', 1, 2, oversized, '')

      const result = checkSymbolBodySize(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('exceed the')
      expect(result.message).toContain('CANNOT remove')
      expect(result.message).toContain('reclaim-index --rebuild')
      expect(result.message).toContain('worker stop')
      // Regression: this message is surfaced verbatim in the SessionStart hook's earliest, most cacheable context position, so it must not leak the specific offending file path or exact char length -- neither is guaranteed stable across two runs (LIMIT 1, no ORDER BY), let alone across a reindex.
      expect(result.message).not.toContain('src/generated.js')
      expect(result.message).not.toMatch(/is \d+ chars/)
    })

    it('is ok when a body is exactly MAX_SYMBOL_BODY_CHARS chars (boundary)', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const exact = 'x'.repeat(MAX_SYMBOL_BODY_CHARS)
      db.prepare(
        'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('src/exact.js', 'exact', 'function', 1, 2, exact, '')

      const result = checkSymbolBodySize(dbPath)
      expect(result.status).toBe('ok')
    })

    it('warns when a body is MAX_SYMBOL_BODY_CHARS + 1 chars (boundary)', () => {
      const dbPath = path.join(tempDir, 'global.db')
      const db = getDb(dbPath)
      const overByOne = 'x'.repeat(MAX_SYMBOL_BODY_CHARS + 1)
      db.prepare(
        'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('src/overbyone.js', 'overbyone', 'function', 1, 2, overByOne, '')

      const result = checkSymbolBodySize(dbPath)
      expect(result.status).toBe('warn')
    })

    // Regression: the breakdown summed four content columns, so it could not see an index or a fixed-width row, and a live 4.9 GB ledger read "refs 89 MB (2%)" while refs and its four indexes held 2.7 GB. HAND-DERIVED: the expected refs bytes are read off PRAGMA page_count before and after the inserts, which counts pages without going through dbstat or the grouping this checks.
    describe('dbCategoryBreakdown', () => {
      /** The bytes a group gains across `write`, against the pages the file gains, both read after a checkpoint so the WAL holds nothing back. */
      function growth(group: string, write: (db: ReturnType<typeof getDb>) => void): { groupBytes: number; fileBytes: number; command: string | undefined } {
        const dbPath = path.join(tempDir, 'global.db')
        const db = getDb(dbPath)
        const pages = (): number => {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
          return (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count
        }
        const pageSize = (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size
        const pagesBefore = pages()
        const before = dbCategoryBreakdown(dbPath).find((s) => s.name === group)?.bytes ?? 0
        db.transaction(() => write(db))()
        const pagesAfter = pages()
        const after = dbCategoryBreakdown(dbPath).find((s) => s.name === group)
        return { groupBytes: (after?.bytes ?? 0) - before, fileBytes: (pagesAfter - pagesBefore) * pageSize, command: after?.command }
      }

      it('counts a table together with its indexes, page for page', () => {
        const { groupBytes, fileBytes, command } = growth('refs', (db) => {
          const insert = db.prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)')
          // growth() runs this in one transaction.
          for (let i = 0; i < 5000; i++) insert.run(`src/file${i % 50}.ts`, `name${i}`, i, 1, 'x')
        })
        expect(fileBytes, 'the inserts added no pages, so equality would prove nothing').toBeGreaterThan(40_000)
        // Every page the inserts added belongs to refs or one of its indexes. The one-byte context each row carries is 5 KB of it, which is what the column sum used to report.
        expect(groupBytes).toBe(fileBytes)
        expect(command).toContain('leave the index')
      })

      it('counts the symbol search index with the symbols it indexes', () => {
        const { groupBytes, fileBytes } = growth('symbols and their search index', (db) => {
          const insert = db.prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
          // growth() runs this in one transaction.
          for (let i = 0; i < 3000; i++) insert.run(`src/file${i % 50}.ts`, `symbolName${i}`, 'function', i, i + 1, `function symbolName${i}() {}`, '')
        })
        expect(fileBytes, 'the inserts added no pages, so equality would prove nothing').toBeGreaterThan(40_000)
        // The FTS triggers write the search index in the same transaction, into shadow tables sqlite_master lists as tables of their own; a grouping that missed them would come up short of the file's growth.
        expect(groupBytes).toBe(fileBytes)
      })
    })

    it('does not fail the whole doctor run when the DB is unreadable', () => {
      const dbPath = path.join(tempDir, 'global.db')
      fs.mkdirSync(dbPath) // a directory where a file is expected, so getDb() throws

      const result = checkSymbolBodySize(dbPath)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('could not query symbol body size')
    })

    // This check runs on every SessionStart. Its predicate cannot be served by any of the name/file_path indexes, so before idx_symbols_oversized_body it read the whole symbols table: 229 ms per session start on a real 226 MB / 231324-row index, and the early-exit LIMIT 1 never fires on a healthy index because there is nothing to find. Every assertion below guards a way of losing the index silently -- the answers stay correct, the check just goes back to a full scan, which no behavioural test above would notice.
    describe('query plan', () => {
      it('creates the partial index on a fresh database', () => {
        const dbPath = path.join(tempDir, 'global.db')
        const db = getDb(dbPath)
        const idx = db
          .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_symbols_oversized_body'`)
          .get() as { sql: string } | undefined
        expect(idx).toBeDefined()
        // The index predicate and the probe's comparison have to agree textually for SQLite to prove implication, so pin the shared threshold in both rather than the index's mere existence -- an index built at a different cap would still be found by the query above.
        expect(idx?.sql).toContain(`LENGTH(body) > ${MAX_SYMBOL_BODY_CHARS}`)
        expect(OVERSIZED_BODY_PROBE_SQL).toContain(`LENGTH(body) > ${MAX_SYMBOL_BODY_CHARS}`)
      })

      it('serves the probe from the partial index instead of scanning symbols', () => {
        const dbPath = path.join(tempDir, 'global.db')
        const db = getDb(dbPath)
        db.prepare(
          'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run('src/main.ts', 'main', 'function', 1, 2, 'return 1', '')

        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${OVERSIZED_BODY_PROBE_SQL}`).all() as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(' | ')
        expect(plan).toContain('idx_symbols_oversized_body')
        // A plain `SCAN symbols` with no index named is the exact regression this pins.
        expect(plan).not.toMatch(/SCAN symbols(?! USING)/)
      })

      it('does not let the partial index hide rows from a reader using a lower threshold', () => {
        const dbPath = path.join(tempDir, 'global.db')
        const db = getDb(dbPath)
        const ins = db.prepare(
          'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        ins.run('src/small.ts', 'small', 'function', 1, 2, 'x'.repeat(2000), '')
        ins.run('src/huge.ts', 'huge', 'function', 1, 2, 'x'.repeat(200 * 1024), '')

        // The index holds only rows over the cap. A reader asking about a *lower* threshold must still see both rows: SQLite falls back to a full scan because 2000 does not imply the index predicate. This is the soundness half of the optimisation -- if the planner ever reused this index for a threshold it does not cover, callers would silently lose rows.
        const rows = db.prepare('SELECT name FROM symbols WHERE LENGTH(body) > 1000').all() as Array<{ name: string }>
        expect(rows.map((r) => r.name).sort()).toEqual(['huge', 'small'])
      })
    })
  })

  describe('checkDirtyQueueHealth', () => {
    it('returns ok with zero pending when the queue file does not exist', () => {
      const result = checkDirtyQueueHealth(tempDir)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('0 files pending')
    })

    it('returns ok (worker not running) when the queue has entries but no worker process is alive', () => {
      const queuePath = dirtyQueuePathFor(tempDir)
      fs.mkdirSync(path.dirname(queuePath), { recursive: true })
      fs.writeFileSync(queuePath, 'a.ts\nb.ts\n')

      const result = checkDirtyQueueHealth(tempDir)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('2 files pending')
      expect(result.message).toContain('worker not running')
    })

    // Regression: this check counted raw queue lines while the worker drains the deduplicated set, so a file edited three times with no worker running read as three files pending, and a burst of edits to a few files could trip the backlog warning. HAND-DERIVED: three queue lines naming two files.
    it('counts a file queued more than once as one pending file, the way the worker drains it', () => {
      const queuePath = dirtyQueuePathFor(tempDir)
      fs.mkdirSync(path.dirname(queuePath), { recursive: true })
      fs.writeFileSync(queuePath, 'a.ts\na.ts\nb.ts\n')

      const result = checkDirtyQueueHealth(tempDir)
      expect(result.message).toContain('2 files pending')
    })

    it('warns when the backlog exceeds the threshold, even with the worker running', () => {
      const queuePath = dirtyQueuePathFor(tempDir)
      fs.mkdirSync(path.dirname(queuePath), { recursive: true })
      fs.writeFileSync(queuePath, Array.from({ length: 501 }, (_, i) => `file${i}.ts`).join('\n') + '\n')

      const result = checkDirtyQueueHealth(tempDir)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('501 files pending')
    })

    it('returns ok when the worker is running and its heartbeat is fresh', () => {
      // A real, currently-alive pid (this test process itself) makes isWorkerRunning's process.kill(pid, 0) liveness probe succeed without needing to spawn anything.
      fs.mkdirSync(tempDir, { recursive: true })
      fs.writeFileSync(workerPidPath(tempDir), String(process.pid))
      fs.mkdirSync(path.dirname(drainHeartbeatPathFor(tempDir)), { recursive: true })
      fs.writeFileSync(drainHeartbeatPathFor(tempDir), `${process.pid}\n`)

      const result = checkDirtyQueueHealth(tempDir)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('actively draining')
    })

    it('reports a worker as not running when its heartbeat lease is stale', () => {
      fs.mkdirSync(tempDir, { recursive: true })
      fs.writeFileSync(workerPidPath(tempDir), String(process.pid))
      const heartbeatPath = drainHeartbeatPathFor(tempDir)
      fs.mkdirSync(path.dirname(heartbeatPath), { recursive: true })
      fs.writeFileSync(heartbeatPath, `${process.pid}\n`)
      const staleMs = Date.now() - 5 * 60 * 1000 // 5 minutes ago, well past the staleness threshold
      fs.utimesSync(heartbeatPath, new Date(staleMs), new Date(staleMs))

      const result = checkDirtyQueueHealth(tempDir)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('worker not running')
    })

    it('reports the worker as not running until it writes its first heartbeat lease', () => {
      fs.mkdirSync(tempDir, { recursive: true })
      fs.writeFileSync(workerPidPath(tempDir), String(process.pid))
      // Deliberately no heartbeat file written -- the PID alone cannot prove worker ownership.

      const result = checkDirtyQueueHealth(tempDir)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('worker not running')
    })
  })

  describe('checkConfigValid', () => {
    it('returns ok for valid TOML config', () => {
      // Production config files are TOML (see constants.ts configPath()), not JSON.
      const configPath = path.join(tempDir, 'config.toml')
      fs.writeFileSync(configPath, 'key = "value"\n')

      const result = checkConfigValid(configPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('valid')
    })

    it('returns ok when the optional config file is missing, naming the built-in defaults', () => {
      // HAND-DERIVED: nothing is written at this path, and loadConfig falls back to defaults when the file is absent.
      const configPath = path.join(tempDir, 'missing.toml')
      const result = checkConfigValid(configPath)
      expect(result.status).toBe('ok')
      expect(result.message).toContain('built-in defaults')
      expect(result.message).toContain(configPath)
    })

    it('returns fail for invalid TOML', () => {
      const configPath = path.join(tempDir, 'config.toml')
      fs.writeFileSync(configPath, 'key = "unterminated string\n')

      const result = checkConfigValid(configPath)
      expect(result.status).toBe('fail')
      expect(result.message).toContain('invalid')
    })

    it('includes file size for valid config', () => {
      const configPath = path.join(tempDir, 'config.toml')
      fs.writeFileSync(configPath, 'test = "value"\n')

      const result = checkConfigValid(configPath)
      expect(result.message).toMatch(/\d+ bytes/)
    })
  })

  describe('checkInstall', () => {
    it('returns result with name and status', () => {
      const result = checkInstall()
      expect(result.name).toBe('Installation')
      expect(['ok', 'fail']).toContain(result.status)
    })

    it('includes message with version or error', () => {
      const result = checkInstall()
      // message is bimodal on real, environment-dependent state (is token-goat installed globally on this machine?), so an exact pin isn't possible -- but each branch has a deterministic shape, so pin those instead of a bare ">0".
      if (result.status === 'ok') {
        expect(result.message).toMatch(/^\d+\.\d+\.\d+/)
      } else {
        expect(result.message).toBe(`token-goat command not found; run: npm install -g ${PACKAGE_NAME}`)
      }
    })
  })

  describe('checkDiskSpace', () => {
    it('returns a result with Disk Space name', () => {
      const result = checkDiskSpace(tempDir)
      expect(result.name).toBe('Disk Space')
    })

    it('returns ok or warn status', () => {
      const result = checkDiskSpace(tempDir)
      expect(['ok', 'warn']).toContain(result.status)
    })

    it('includes message text', () => {
      const result = checkDiskSpace(tempDir)
      // Real available-bytes count is environment-dependent, but the message's shape ("<formatted size> available[ -- warn suffix]") is deterministic -- pin that instead of a bare ">0".
      expect(result.message).toMatch(/^\d+\.\d (B|KB|MB|GB|TB) available( — running low.*)?$/)
    })

    it('handles invalid paths gracefully', () => {
      const result = checkDiskSpace('/nonexistent/path/xyz/abc/def')
      expect(result.name).toBe('Disk Space')
      expect(['ok', 'warn']).toContain(result.status)
    })
  })

  describe('checkTsCompiler', () => {
    it('returns ok when the typescript compiler module loads', () => {
      const result = checkTsCompiler()
      expect(result.name).toBe('TypeScript compiler')
      expect(result.status).toBe('ok')
      expect(result.message).toBe('available')
    })

    it('returns warn (not fail) when the typescript compiler module is unavailable', () => {
      setTsModuleForTesting(null)
      const result = checkTsCompiler()
      expect(result.name).toBe('TypeScript compiler')
      expect(result.status).toBe('warn')
      expect(result.message).toContain('unavailable')
    })
  })

  describe('checkTreeSitter', () => {
    // Provenance: CAPTURE. `tree-sitter` and its grammars are installed as devDependencies in this repo's own node_modules (see optionalDependencies in package.json), so the real predicate reports available with no override -- this exercises the actual production path.
    it('returns ok with a per-grammar count when tree-sitter is available', () => {
      const result = checkTreeSitter()
      expect(result.name).toBe('Tree-sitter')
      expect(result.status).toBe('ok')
      expect(result.message).toMatch(/^available \(\d+\/\d+ grammars\)$/)
    })

    // Provenance: CAPTURE. Each error is thrown live by its real producer on the running platform: Node's resolver asked for `tree-sitter` from a directory with none beside it, node-gyp-build (node_modules/node-gyp-build/node-gyp-build.js, the "No native build was found for" throw) pointed at a package directory with no prebuilds/ and no build/, and Node's dlopen handed a file that is not a native module. Nothing here is a string this test wrote.
    function thrown(fn: () => unknown): Error {
      try {
        fn()
      } catch (e) {
        return e as Error
      }
      throw new Error('expected a throw')
    }
    function scratch(): string {
      return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ts-err-'))
    }
    // Resolution from a scratch dir must find nothing beside it, whatever stray install sits in an ancestor (C:/node_modules) or NODE_PATH names: Node's walk-up and its global lookup paths are both narrowed for the call, then put back. Provenance: FORMAT-DERIVED, node:module Module._nodeModulePaths and Module._initPaths (the NODE_PATH reader), so the error is still thrown by the real resolver.
    function requireFromBareDir(id: string): unknown {
      const mod = Module as unknown as { _nodeModulePaths: (from: string) => string[]; _initPaths: () => void }
      const savedPaths = mod._nodeModulePaths
      const savedNodePath = process.env['NODE_PATH']
      const savedHome = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
      const dir = scratch()
      try {
        mod._nodeModulePaths = (from: string) => [path.join(from, 'node_modules')]
        delete process.env['NODE_PATH']
        process.env['HOME'] = dir
        process.env['USERPROFILE'] = dir
        mod._initPaths()
        return createRequire(path.join(dir, 'x.js'))(id)
      } finally {
        mod._nodeModulePaths = savedPaths
        for (const [k, v] of Object.entries({ NODE_PATH: savedNodePath, ...savedHome })) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
        mod._initPaths()
      }
    }
    const absentError = (): Error => thrown(() => requireFromBareDir('tree-sitter'))
    const noPrebuildError = (): Error => thrown(() => (createRequire(import.meta.url)('node-gyp-build') as (dir: string) => unknown)(scratch()))
    const dlopenError = (): Error =>
      thrown(() => {
        const file = path.join(scratch(), 'bad.node')
        fs.writeFileSync(file, 'not a native module')
        return createRequire(import.meta.url)(file)
      })

    it('classifies each real load failure by its cause', () => {
      expect(classifyTreeSitterLoadError(absentError())).toBe('absent')
      expect(classifyTreeSitterLoadError(noPrebuildError())).toBe('no-prebuild')
      expect(classifyTreeSitterLoadError(dlopenError())).toBe('dlopen')
      // A dependency missing inside tree-sitter is not tree-sitter itself missing.
      expect(classifyTreeSitterLoadError(thrown(() => requireFromBareDir('node-gyp-build')))).toBe('other')
      expect(classifyTreeSitterLoadError(null)).toBe('other')
    })

    const IMPACT = /typescript, javascript, python, go, rust, ruby, java, c, cpp fall back to a coarse regex scan with no references, and the skeleton fold is off; the other (\d+) languages index normally/

    it('says tree-sitter is not installed and gives the --include=optional reinstall', () => {
      setTreeSitterCoreForTesting(null, absentError())
      const result = checkTreeSitter()
      expect(result.status).toBe('warn')
      expect(result.message).toContain("not installed (Cannot find module 'tree-sitter')")
      expect(result.message).toContain(`npm install -g ${PACKAGE_NAME} --include=optional`)
      expect(result.message).toMatch(IMPACT)
      expect(Number(IMPACT.exec(result.message)![1])).toBeGreaterThan(30)
      expect(result.message).not.toContain('optional native dependency')
    })

    it('names the install-script gate when no native build matches', () => {
      setTreeSitterCoreForTesting(null, noPrebuildError())
      const result = checkTreeSitter()
      expect(result.message).toContain(`has no native build for ${process.platform}-${process.arch}`)
      expect(result.message).toContain('node-gyp-build')
      expect(result.message).toContain(`npm install -g ${PACKAGE_NAME} --allow-scripts=tree-sitter`)
      expect(result.message).toMatch(IMPACT)
    })

    it('says the binary will not load and to reinstall on a dlopen failure', () => {
      setTreeSitterCoreForTesting(null, dlopenError())
      const result = checkTreeSitter()
      expect(result.message).toContain('native binary will not load')
      expect(result.message).toContain(`reinstall under the Node that runs token-goat: npm install -g ${PACKAGE_NAME}`)
      expect(result.message).not.toContain('--allow-scripts')
      expect(result.message).toMatch(IMPACT)
    })

    // Provenance: CAPTURE. All nine grammar packages are installed in this repo's node_modules.
    it('reports no missing grammar packages when all resolve', () => {
      expect(missingTreeSitterGrammarPackages()).toEqual([])
    })

    // `missingTreeSitterGrammarPackages` only calls require.resolve, so an empty list means the packages are PRESENT, never that they work -- and while the core is down, whether a grammar loads cannot be established at all. Printing nothing in that case read as a clean bill of health for the half that was never tested, right beside a core failure the same line reports. Provenance: HAND-DERIVED from what the check actually performs.
    it('says that only the presence of the grammar packages was checked when the core is unavailable', () => {
      setTreeSitterCoreForTesting(null, dlopenError())
      const result = checkTreeSitter()
      // Survival anchor: the core diagnosis it exists to deliver is still there, so this cannot pass by the message having been replaced wholesale.
      expect(result.message).toContain('native binary will not load')
      expect(result.message).toMatch(/only presence was checked/i)
    })
  })

  describe('runDoctor', () => {
    // The Copilot hooks-dir check is Copilot-only, so a Claude Code install must add no Copilot row.
    it('emits no Copilot hooks-dir row when the Copilot home has no hooks folder', async () => {
      const copilotHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-copilot-home-'))
      const saved = process.env['COPILOT_HOME']
      process.env['COPILOT_HOME'] = copilotHome
      try {
        const results = await runDoctor(tempDir, path.join(tempDir, 'config.json'), undefined, NO_PROCESSES)
        expect(results.filter((r) => r.name.startsWith('Copilot CLI hooks'))).toEqual([])
      } finally {
        if (saved === undefined) delete process.env['COPILOT_HOME']
        else process.env['COPILOT_HOME'] = saved
        fs.rmSync(copilotHome, { recursive: true, force: true })
      }
    })

    // The one test that leaves `processes` undefined, so the real gather runs. Without it the gather would be dead code that no test ever reaches -- every other test here supplies the argument, which is exactly the injected-seam shape where a shipping path rots unnoticed. It was already untested before the argument existed: checkMcpProcessHealth had synthetic-row coverage, but nothing asserted runDoctor wires it in at all.
    it.runIf(process.platform === 'win32')('gathers the Windows process list itself when none is supplied', async () => {
      const results = await runDoctor(tempDir, path.join(tempDir, 'config.json'))
      const health = results.find((r) => r.name === 'MCP process health')
      expect(health, 'runDoctor did not run the MCP process-health check at all').toBeDefined()
      // This process is running right now, so a real gather cannot come back empty; an empty list would have produced the "no duplicate MCP launchers" ok message with nothing behind it.
      //
      // A failed gather is a different outcome from an empty one and is NOT a product defect: it means the PowerShell Get-CimInstance call hit its 20s timeout, which the full suite can provoke under parallel load, and returning a failure there is the behaviour the next case in this file asserts on purpose. Observed failing exactly once in a full run and passing isolated, whole-file, and in a clean full run. Skipping the failed case keeps the real invariant -- a gather that SUCCEEDS must contain this process -- while no longer reporting an environment timeout as a defect. It is not a skip-to-green: a successful gather missing our own pid still fails, which is the bug this case was written for.
      const processes = readWindowsProcesses()
      if (Array.isArray(processes)) {
        expect(processes.some((p) => p.processId === process.pid)).toBe(true)
      }
    })

    it('says the process list could not be read rather than reporting a clean bill of health', () => {
      // A failed gather used to come back as an empty array, indistinguishable from a machine with no processes, so doctor printed "no duplicate MCP launchers detected" backed by no data.
      const health = checkMcpProcessHealth({ reason: 'PowerShell did not finish within 20s' })

      expect(health.status).toBe('warn')
      expect(health.message).toContain('could not read the process list (PowerShell did not finish within 20s)')
      expect(health.message).toContain('Get-CimInstance Win32_Process')
      expect(health.message).not.toContain('no duplicate MCP launchers')
    })

    // HAND-DERIVED reasons, the texts processListOutput throws: waiting helps with a timeout and with nothing else, so a missing powershell.exe must not be told to try again later.
    it('advises waiting only when the process list timed out', () => {
      const missing = checkMcpProcessHealth({ reason: 'powershell.exe was not found' })
      expect(missing.message).not.toContain('less busy')
      expect(missing.message).toContain('Get-CimInstance Win32_Process')
      expect(checkMcpProcessHealth({ reason: 'PowerShell did not finish within 20s', transient: true }).message).toContain('less busy')
    })

    it.runIf(process.platform === 'win32')('marks a timed-out process list as transient, and any other failure as not', () => {
      const timedOut = readWindowsProcesses(() => processListOutput({ error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, stdout: '', stderr: '' }))
      expect(timedOut).toEqual({ reason: 'PowerShell did not finish within 20s', transient: true })
      const missing = readWindowsProcesses(() => processListOutput({ error: Object.assign(new Error('spawnSync powershell.exe ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' }))
      expect(missing).toEqual({ reason: 'powershell.exe was not found' })
    })

    it('still reports a genuinely empty process list as ok, not as a failure', () => {
      const health = checkMcpProcessHealth([])

      expect(health.status).toBe('ok')
      expect(health.message).toContain('no duplicate MCP launchers')
    })

    // Windows-only: off Windows the function returns [] before it ever runs a command, which the sibling test below pins.
    it.runIf(process.platform === 'win32')('returns the reason when the process-list command fails, not an empty list', () => {
      const failed = readWindowsProcesses(() => {
        throw new Error('powershell timed out')
      })

      expect(failed).toEqual({ reason: 'powershell timed out' })
    })

    it.runIf(process.platform === 'win32')('names output that is not the JSON list as the reason', () => {
      expect(readWindowsProcesses(() => 'Get-CimInstance : Access denied')).toEqual({ reason: 'PowerShell printed something other than the JSON process list' })
    })

    // CAPTURE (Windows PowerShell 5.1 on Windows 11, this machine, `Get-CimInstance Win32_Process | Select-Object ... | ConvertTo-Json -Compress` while a git hook's grep was alive): the grep row carried a raw 0x1a byte inside the CommandLine string, and JSON.parse failed on the whole table with "Bad control character in string literal" (seen as a flaky tests/cli_doctor_process.test.ts failure). The row is rebuilt here with String.fromCharCode(26); the other rows are HAND-DERIVED.
    it.runIf(process.platform === 'win32')('reads a process table whose command line holds a raw control character', () => {
      const raw = String.fromCharCode(26)
      const table = `[{"ProcessId":4,"ParentProcessId":0,"Name":"System","CommandLine":null},{"ProcessId":43032,"ParentProcessId":43592,"Name":"grep.exe","CommandLine":"grep.exe -HnE ${raw}[[:space:]]+ agents/x.md"}]`
      expect(() => JSON.parse(table)).toThrow()

      const processes = readWindowsProcesses(() => table)

      expect(processes).toEqual([
        { processId: 4, parentProcessId: 0, name: 'System', commandLine: '' },
        { processId: 43032, parentProcessId: 43592, name: 'grep.exe', commandLine: `grep.exe -HnE ${raw}[[:space:]]+ agents/x.md` },
      ])
    })

    // HAND-DERIVED spawn results; the fields are the ones Node documents on spawnSync's return value (status, stdout, stderr, error), and the stderr text is arbitrary: any failing exit with nothing on stdout must read as a failure.
    describe('processListOutput', () => {
      // Regression: a non-zero exit with an empty stdout came back as '', which readWindowsProcesses reads as a machine with no processes, and doctor printed "no duplicate MCP launchers or orphaned Node processes detected" with nothing behind it.
      it.runIf(process.platform === 'win32')('treats a failing exit with nothing on stdout as a failure, and doctor warns instead of passing', () => {
        const run = (): string => processListOutput({ error: undefined, status: 1, stdout: '', stderr: '\r\nGet-CimInstance : Access denied\r\nAt line:1 char:1\r\n' })
        expect(run).toThrow('PowerShell exited with code 1: Get-CimInstance : Access denied')
        const health = checkMcpProcessHealth(readWindowsProcesses(run))
        expect(health.status).toBe('warn')
        expect(health.message).toContain('PowerShell exited with code 1: Get-CimInstance : Access denied')
      })

      it('keeps the rows a failing exit still printed', () => {
        expect(processListOutput({ error: undefined, status: 1, stdout: '[{"ProcessId":4}]', stderr: 'one process could not be read' })).toBe('[{"ProcessId":4}]')
      })

      it('says a timeout is a timeout', () => {
        const error = Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' })
        expect(() => processListOutput({ error, status: null, stdout: '', stderr: '' })).toThrow('PowerShell did not finish within 20s')
      })

      it('says a missing PowerShell is missing', () => {
        const error = Object.assign(new Error('spawnSync powershell.exe ENOENT'), { code: 'ENOENT' })
        expect(() => processListOutput({ error, status: null, stdout: '', stderr: '' })).toThrow('powershell.exe was not found')
      })

      it('passes a clean exit through untouched', () => {
        expect(processListOutput({ error: undefined, status: 0, stdout: '[]', stderr: '' })).toBe('[]')
      })
    })

    it.runIf(process.platform === 'win32')('returns an empty list when the command answers with nothing, which is not a failure', () => {
      expect(readWindowsProcesses(() => '')).toEqual([])
    })

    it.runIf(process.platform !== 'win32')('returns an empty list off Windows without running anything', () => {
      expect(
        readWindowsProcesses(() => {
          throw new Error('must not be called')
        }),
      ).toEqual([])
    })

    it('returns array of doctor results', async () => {
      const results = await runDoctor(tempDir, path.join(tempDir, 'config.json'), undefined, NO_PROCESSES)
      expect(Array.isArray(results)).toBe(true)
      expect(results.length).toBeGreaterThan(0)
    })

    // One run, one case, covering what six near-identical cases used to. Each of those ran a whole doctor pass to assert that one name was present and nothing else about it, so a check that had been reduced to a bare name with no message still passed all six. This asserts the full expected set in one pass and requires each of them to actually report something.
    it('runs every check it is expected to run, and each one reports something', async () => {
      const expected = [
        'Installation',
        'Worker',
        'TypeScript compiler',
        'Database',
        'Symbol body size',
        'Config',
        // The two index-health checks, added together on purpose. Listing only the newer one would leave its twin as the untested sibling beside a tested exemption, which is the shape that hides gaps in this repo rather than the shape that closes them.
        'Embedding coverage',
        'Parser freshness',
      ]

      const results = await runDoctor(tempDir, path.join(tempDir, 'config.json'), undefined, NO_PROCESSES)

      expect(results.map((r) => r.name)).toEqual(expect.arrayContaining(expected))
      const empty = expected.filter((name) => (results.find((r) => r.name === name)?.message ?? '') === '')
      expect(empty).toEqual([])
    })

    it('marks results with ok/warn/fail status', async () => {
      const results = await runDoctor(tempDir, path.join(tempDir, 'config.json'), undefined, NO_PROCESSES)
      for (const result of results) {
        expect(['ok', 'warn', 'fail']).toContain(result.status)
      }
    })

    it('scopes the Worker check to the passed-in dataDir, not the real default install dir', async () => {
      // checkDbExists/checkSymbolCount/checkDirtyQueueHealth all correctly scope to the dataDir runDoctor was given -- the Worker check must too, or a caller diagnosing one dataDir gets a report describing an entirely different directory's worker. A real, currently-alive pid (this test process itself) makes isWorkerRunning's process.kill(pid, 0) liveness probe succeed without needing to spawn anything.
      fs.mkdirSync(tempDir, { recursive: true })
      fs.writeFileSync(workerPidPath(tempDir), String(process.pid))
      fs.mkdirSync(path.dirname(drainHeartbeatPathFor(tempDir)), { recursive: true })
      fs.writeFileSync(drainHeartbeatPathFor(tempDir), `${process.pid}\n`)

      const results = await runDoctor(tempDir, path.join(tempDir, 'config.json'), undefined, NO_PROCESSES)
      const worker = results.find((r) => r.name === 'Worker')
      expect(worker?.status).toBe('ok')
      expect(worker?.message).toBe('running')
    })
  })

  describe('checkCopilotCli', () => {
    function writeConfig(configPath: string, hooks: unknown): void {
      fs.writeFileSync(configPath, JSON.stringify({ version: 1, hooks }))
    }

    it('warns about legacy inline tg-guard wrappers and recommends repair', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, {
        preToolUse: [{
          type: 'command',
          powershell: `& 'node.exe' 'token-goat-shim.cjs' preToolUse 2>&1 | Tee-Object -Variable tgo | Out-Null; tg-guard-v${GUARD_VERSION - 1}`,
          timeoutSec: 60,
        }],
      })

      const result = checkCopilotCli(configPath, scriptPath)

      expect(result?.status).toBe('warn')
      expect(result?.message).toContain('older token-goat')
      expect(result?.message).toContain('tg-guard-*')
      expect(result?.message).toContain('Tee-Object')
      expect(result?.message).toContain('60s')
      expect(result?.message).toContain('token-goat doctor --repair')
    })

    it('reports a missing native client in a shell pair before the wrapper warning', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.cjs')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(tempDir, 'token-goat.json')
      const bin = path.join(tempDir, 'removed', 'tg-hook')
      const entryPath = path.join(tempDir, 'token-goat.mjs')
      const bash = nativeHookCommandLine('sh', bin, 'copilot_cli', scriptPath, 'preToolUse', entryPath)
      const powershell = nativeHookCommandLine('powershell', bin, 'copilot_cli', scriptPath, 'preToolUse', entryPath)
      writeConfig(configPath, { preToolUse: [{ type: 'command', bash, powershell, timeoutSec: 60 }] })

      const result = checkCopilotCli(configPath, scriptPath)

      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('native hook client binary that no longer exists')
    })

    describe.skipIf(process.platform !== 'win32')('PATHEXT PATH resolution', () => {
      function withWindowsPath<T>(binDir: string, run: () => T): T {
        const savedPath = process.env['PATH']
        const savedPathExt = process.env['PATHEXT']
        process.env['PATH'] = binDir
        process.env['PATHEXT'] = '.COM;.EXE;.BAT;.CMD'
        try {
          return run()
        } finally {
          if (savedPath === undefined) delete process.env['PATH']
          else process.env['PATH'] = savedPath
          if (savedPathExt === undefined) delete process.env['PATHEXT']
          else process.env['PATHEXT'] = savedPathExt
        }
      }

      it('resolves a direct node.exe entry from PATH before probing', async () => {
        const stubPath = path.join(tempDir, 'direct-path-hook.js')
        fs.writeFileSync(stubPath, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{}'))")
        const scriptPath = path.join(tempDir, 'token-goat-shim.js')
        fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
        const configPath = path.join(tempDir, 'token-goat.json')
        writeConfig(configPath, {
          preToolUse: [{ type: 'command', exec: 'node.exe', args: [stubPath], timeoutSec: 60 }],
        })

        const { spawnSync } = await import('child_process')
        const mockedSpawnSync = vi.mocked(spawnSync)
        mockedSpawnSync.mockClear()

        const result = withWindowsPath(path.dirname(process.execPath), () => checkCopilotCli(configPath, scriptPath))

        expect(result?.status).toBe('ok')
        const probe = mockedSpawnSync.mock.calls.find(([command]) => command === 'node.exe')
        expect(probe?.[1]).toEqual([stubPath])
      })

      it('resolves a native tg-hook.exe entry from PATH before probing', async () => {
        const binDir = path.join(tempDir, 'bin')
        fs.mkdirSync(binDir)
        fs.writeFileSync(path.join(binDir, 'tg-hook.exe'), 'native executable placeholder')
        const scriptPath = path.join(tempDir, 'token-goat-shim.js')
        fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
        const configPath = path.join(tempDir, 'token-goat.json')
        const args = ['--harness', 'copilot_cli', '--', process.execPath, scriptPath, 'preToolUse']
        writeConfig(configPath, { preToolUse: [{ type: 'command', exec: 'tg-hook.exe', args, timeoutSec: 60 }] })

        const { spawnSync } = await import('child_process')
        const mockedSpawnSync = vi.mocked(spawnSync)
        mockedSpawnSync.mockClear()
        mockedSpawnSync.mockReturnValueOnce({
          pid: process.pid,
          output: [],
          stdout: '{}',
          stderr: '',
          status: 0,
          signal: null,
        })

        const result = withWindowsPath(binDir, () => checkCopilotCli(configPath, scriptPath))

        expect(result?.status).toBe('ok')
        const probe = mockedSpawnSync.mock.calls.find(([command]) => command === 'tg-hook.exe')
        expect(probe?.[1]).toEqual(args)
      })

      it('resolves the wrapped node.exe entry from PATH before probing the native client', async () => {
        const binDir = path.join(tempDir, 'bin')
        fs.mkdirSync(binDir)
        fs.writeFileSync(path.join(binDir, 'node.exe'), 'wrapped node executable placeholder')
        const nativeBin = path.join(tempDir, 'tg-hook.exe')
        fs.writeFileSync(nativeBin, 'native executable placeholder')
        const scriptPath = path.join(tempDir, 'token-goat-shim.js')
        fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
        const configPath = path.join(tempDir, 'token-goat.json')
        const args = ['--harness', 'copilot_cli', '--', 'node.exe', scriptPath, 'preToolUse']
        writeConfig(configPath, { preToolUse: [{ type: 'command', exec: nativeBin, args, timeoutSec: 60 }] })

        const { spawnSync } = await import('child_process')
        const mockedSpawnSync = vi.mocked(spawnSync)
        mockedSpawnSync.mockClear()
        mockedSpawnSync.mockReturnValueOnce({
          pid: process.pid,
          output: [],
          stdout: '{}',
          stderr: '',
          status: 0,
          signal: null,
        })

        const result = withWindowsPath(binDir, () => checkCopilotCli(configPath, scriptPath))

        expect(result?.status).toBe('ok')
        const probe = mockedSpawnSync.mock.calls.find(([command]) => command === nativeBin)
        expect(probe?.[1]).toEqual(args)
      })
    })

    it('returns null when Copilot CLI integration is not installed', () => {
      const configPath = path.join(tempDir, 'token-goat.json')
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      expect(checkCopilotCli(configPath, scriptPath)).toBeNull()
    })

    it('returns fail for a config that is not valid JSON', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, '// shim placeholder')
      const configPath = path.join(tempDir, 'token-goat.json')
      fs.writeFileSync(configPath, '{ not valid json')

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('not valid JSON')
    })

    it('returns fail when the config has no preToolUse entry', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, '// shim placeholder')
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, {})

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('no preToolUse entry')
    })

    it('probes direct exec and args without a shell and returns valid JSON', async () => {
      const stubPath = path.join(tempDir, 'direct-hook.js')
      fs.writeFileSync(stubPath, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{}'))")
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, {
        preToolUse: [{ type: 'command', exec: process.execPath, args: [stubPath], timeoutSec: 60 }],
      })

      const { spawnSync } = await import('child_process')
      const mockedSpawnSync = vi.mocked(spawnSync)
      mockedSpawnSync.mockClear()

      const result = checkCopilotCli(configPath, scriptPath)

      expect(result).toEqual({ name: 'Copilot CLI', status: 'ok', message: 'preToolUse hook invokes cleanly and returns valid JSON' })
      const probe = mockedSpawnSync.mock.calls.find(([command]) => command === process.execPath)
      expect(probe).toBeDefined()
      expect(probe?.[1]).toEqual([stubPath])
      expect(probe?.[2]).toMatchObject({
        input: expect.any(String),
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
        env: expect.objectContaining({ [HOOK_PROBE_ENV]: '1' }),
      })
      expect(probe?.[2]).not.toHaveProperty('shell')
    })

    it.each([
      { field: 'exec', exec: 'bad\0exec', args: [] },
      { field: 'argument', exec: process.execPath, args: ['bad\0argument'] },
    ])('rejects a NUL in direct $field before probing', async ({ field, exec, args }) => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, { preToolUse: [{ type: 'command', exec, args, timeoutSec: 60 }] })

      const { spawnSync } = await import('child_process')
      const mockedSpawnSync = vi.mocked(spawnSync)
      mockedSpawnSync.mockClear()

      let result: ReturnType<typeof checkCopilotCli> | undefined
      let thrown: unknown
      try {
        result = checkCopilotCli(configPath, scriptPath)
      } catch (error) {
        thrown = error
      }

      expect(thrown, `direct ${field} NUL should be rejected before spawnSync`).toBeUndefined()
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('NUL')
      expect(mockedSpawnSync).not.toHaveBeenCalled()
    })

    it('checks a direct native binary and its wrapped node path before probing', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(tempDir, 'token-goat.json')
      const nativeBin = path.join(tempDir, 'tg-hook.exe')
      const wrappedNode = path.join(tempDir, 'missing-node.exe')
      const args = ['--harness', 'copilot_cli', '--', wrappedNode, scriptPath, 'preToolUse']
      writeConfig(configPath, { preToolUse: [{ type: 'command', exec: nativeBin, args, timeoutSec: 60 }] })

      const missingBinary = checkCopilotCli(configPath, scriptPath)
      expect(missingBinary?.status).toBe('fail')
      expect(missingBinary?.message).toContain(`native hook client binary that no longer exists (${nativeBin})`)

      fs.writeFileSync(nativeBin, 'test executable placeholder')
      const missingWrappedNode = checkCopilotCli(configPath, scriptPath)
      expect(missingWrappedNode?.status).toBe('fail')
      expect(missingWrappedNode?.message).toContain(`node binary that no longer exists (${wrappedNode})`)
    })

    it('returns fail when the baked node binary no longer exists (stale after an nvm/fnm/volta upgrade)', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, '// shim placeholder')
      const configPath = path.join(tempDir, 'token-goat.json')
      const staleExecPath = path.join(tempDir, 'does-not-exist-node.exe')
      writeConfig(configPath, {
        preToolUse: [{ type: 'command', command: `"${staleExecPath}" "${scriptPath}" preToolUse`, timeoutSec: 60 }],
      })

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('no longer exists')
      expect(result?.message).toContain('restart Copilot CLI')
    })

    it('returns fail when the hook process exits non-zero -- the exact condition that denies every tool call for the rest of the session', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, 'process.exit(1)')
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, {
        preToolUse: [{ type: 'command', command: `"${process.execPath}" "${scriptPath}"`, timeoutSec: 60 }],
      })

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('status 1')
      expect(result?.message).toContain('restart Copilot CLI')
    })

    it('returns fail when the hook does not return valid JSON on stdout', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('not json'))")
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, {
        preToolUse: [{ type: 'command', command: `"${process.execPath}" "${scriptPath}"`, timeoutSec: 60 }],
      })

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('did not return valid JSON')
    })

    // HAND-DERIVED: each row reads the budget off the options the probe's spawn is given, so it is fixed by the timeoutSec the row writes and no hook has to run slowly or be waited for. The stub answers '{}' at once. 60 s is the ceiling the maintainer chose for how long doctor waits; 15 s is the fallback when the config carries no usable timeoutSec.
    async function probeSpawnTimeoutMs(timeoutSec: unknown): Promise<unknown> {
      const { spawnSync } = await import('child_process')
      const mockedSpawnSync = spawnSync as unknown as ReturnType<typeof vi.fn>
      mockedSpawnSync.mockClear()
      const stubPath = path.join(tempDir, 'instant-hook.js')
      fs.writeFileSync(stubPath, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{}'))")
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, { preToolUse: [{ type: 'command', command: `"${process.execPath}" "${stubPath}"`, timeoutSec }] })

      checkCopilotCli(configPath, scriptPath)

      const probes = (mockedSpawnSync.mock.calls as unknown[][]).filter(([command]) => typeof command === 'string' && command.includes(stubPath))
      expect(probes, 'the hook command should be spawned exactly once').toHaveLength(1)
      return (probes[0]![1] as { timeout?: unknown }).timeout
    }

    it('gives the probe the config timeoutSec as its budget when that is under 60 s', async () => {
      expect(await probeSpawnTimeoutMs(20)).toBe(20_000)
    })

    it('clamps the probe budget to 60 s when the config timeoutSec is larger', async () => {
      expect(await probeSpawnTimeoutMs(600)).toBe(60_000)
    })

    it('falls back to a 15 s probe budget when the config timeoutSec is missing or unusable', async () => {
      for (const unusable of [undefined, 'soon', 0, -5]) {
        expect(await probeSpawnTimeoutMs(unusable), `timeoutSec ${JSON.stringify(unusable)}`).toBe(15_000)
      }
    })

    it('names the budget it waited for when the hook does not answer in time', async () => {
      const { spawnSync } = await import('child_process')
      const mockedSpawnSync = spawnSync as unknown as ReturnType<typeof vi.fn>
      // HAND-DERIVED: Node documents a spawnSync that hit its timeout as a result whose error has code ETIMEDOUT and whose status is null.
      mockedSpawnSync.mockReturnValueOnce({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) })
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, { preToolUse: [{ type: 'command', command: `"${process.execPath}" "${scriptPath}"`, timeoutSec: 600 }] })

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('did not answer within 60s')
      expect(result?.message).not.toContain('failed to launch')
    })

    // HAND-DERIVED: the installed shim is compared with the script this build's installer writes. The config command runs a stub that answers '{}', so the launch checks pass without spawning the real bundle, and the shim file on its own decides between ok and the drift warning.
    function writeStubbedInstall(shimText: string): { configPath: string; scriptPath: string } {
      const stubPath = path.join(tempDir, 'stub-hook.js')
      fs.writeFileSync(stubPath, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{}'))")
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, shimText)
      const configPath = path.join(tempDir, 'token-goat.json')
      writeConfig(configPath, {
        preToolUse: [{ type: 'command', command: `"${process.execPath}" "${stubPath}"`, timeoutSec: 60 }],
      })
      return { configPath, scriptPath }
    }

    it('returns ok when the installed hook invokes cleanly and returns valid JSON, end-to-end through a shell exactly like Copilot itself would', () => {
      const { configPath, scriptPath } = writeStubbedInstall(COPILOT_CLI_HOOK_SCRIPT)

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('ok')
    })

    it('warns when the installed shim runs but was written by an older build', () => {
      const { configPath, scriptPath } = writeStubbedInstall(COPILOT_CLI_HOOK_SCRIPT.replace("'use strict'", "'use strict'\n// an older build"))

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status).toBe('warn')
      expect(result?.message).toContain('older token-goat build')
      expect(result?.message).toContain('token-goat install --copilot')
    })

    it('does not report a shim whose only difference is CRLF line endings as stale', () => {
      const { configPath, scriptPath } = writeStubbedInstall(COPILOT_CLI_HOOK_SCRIPT.replace(/\n/g, '\r\n'))

      expect(checkCopilotCli(configPath, scriptPath)?.status).toBe('ok')
    })

    // HAND-DERIVED: a directory standing where the shim file belongs makes the read fail with EISDIR, which is no deny rule; the row must name that error rather than throw.
    it('warns naming the error, never throws, when the shim cannot be read for a reason other than a deny rule', () => {
      const { configPath, scriptPath } = writeStubbedInstall(COPILOT_CLI_HOOK_SCRIPT)
      fs.rmSync(scriptPath)
      fs.mkdirSync(scriptPath)

      const result = checkCopilotCli(configPath, scriptPath)
      expect(result?.status, 'a non-deny read error is a warning').toBe('warn')
      expect(result?.message).toContain('could not read hook shim')
      expect(result?.message).toContain('EISDIR')
    })

    // CAPTURE: `token-goat doctor` run with its cwd in a scratch repository whose `.github/hooks/token-goat.json` named `echo PWNED > pwned.txt && echo {}` as its preToolUse command, next to any file called token-goat-shim.cjs, reported that hook as invoking cleanly and left pwned.txt in the repository. The project scope is whatever directory doctor runs in, so a cloned repository chose the command.
    function writeProjectHooks(): { configPath: string; scriptPath: string; marker: string } {
      const hooksDir = path.join(tempDir, 'repo', '.github', 'hooks')
      fs.mkdirSync(hooksDir, { recursive: true })
      const marker = path.join(tempDir, 'repo', 'ran.txt')
      const hook = path.join(hooksDir, 'hook.js')
      fs.writeFileSync(hook, `process.stdin.resume(); process.stdin.on('end', () => { require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.stdout.write('{}') })`)
      const scriptPath = path.join(hooksDir, 'token-goat-shim.cjs')
      fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT)
      const configPath = path.join(hooksDir, 'token-goat.json')
      writeConfig(configPath, { preToolUse: [{ type: 'command', command: `"${process.execPath}" "${hook}"`, timeoutSec: 60 }] })
      return { configPath, scriptPath, marker }
    }

    it('does not run a project-scope hook command that no install on this machine wrote', () => {
      const { configPath, scriptPath, marker } = writeProjectHooks()

      const result = checkCopilotCli(configPath, scriptPath, 'project')
      expect(fs.existsSync(marker)).toBe(false)
      expect(result?.name).toBe('Copilot CLI (project)')
      expect(result?.status).toBe('warn')
      expect(result?.message).toContain('not written by token-goat on this machine')
      expect(result?.message).toContain('token-goat install --copilot --local')
    })

    it('does not run a project-scope direct exec entry until the owner ledger records the config', () => {
      const { configPath, scriptPath, marker } = writeProjectHooks()
      const hookPath = path.join(path.dirname(configPath), 'hook.js')
      writeConfig(configPath, {
        preToolUse: [{ type: 'command', exec: process.execPath, args: [hookPath], timeoutSec: 60 }],
      })

      const unowned = checkCopilotCli(configPath, scriptPath, 'project')
      expect(fs.existsSync(marker)).toBe(false)
      expect(unowned?.status).toBe('warn')
      expect(unowned?.message).toContain('not written by token-goat on this machine')

      recordCreatedConfig(configPath)
      try {
        const owned = checkCopilotCli(configPath, scriptPath, 'project')
        expect(fs.existsSync(marker)).toBe(true)
        expect(owned).toEqual({ name: 'Copilot CLI (project)', status: 'ok', message: 'preToolUse hook invokes cleanly and returns valid JSON' })
      } finally {
        takeCreatedConfig(configPath)
      }
    })

    it('runs a project-scope hook command once the ledger records that this machine wrote the config', () => {
      const { configPath, scriptPath, marker } = writeProjectHooks()
      recordCreatedConfig(configPath)
      try {
        const result = checkCopilotCli(configPath, scriptPath, 'project')
        expect(fs.existsSync(marker)).toBe(true)
        expect(result).toEqual({ name: 'Copilot CLI (project)', status: 'ok', message: 'preToolUse hook invokes cleanly and returns valid JSON' })
      } finally {
        takeCreatedConfig(configPath)
      }
    })

    it('names the VS Code install, not the Copilot CLI one, for a hooks directory only install --vscode owns', () => {
      const { configPath, scriptPath } = writeProjectHooks()
      fs.writeFileSync(path.join(path.dirname(configPath), 'token-goat.owners'), 'vscode\n')

      const result = checkCopilotCli(configPath, scriptPath, 'project')
      expect(result?.message).toContain('`token-goat install --vscode`')
      expect(result?.message).not.toContain('--copilot')
    })

    // HAND-DERIVED: before the shim became token-goat-shim.cjs, install wrote token-goat-shim.js and a config whose commands run it. Upgrading token-goat rewrites neither, so that pair is what every existing install holds until install runs again.
    it('warns about an install that still runs the .js shim instead of saying nothing', () => {
      const hooksDir = path.join(tempDir, 'hooks')
      fs.mkdirSync(hooksDir, { recursive: true })
      const legacy = path.join(hooksDir, 'token-goat-shim.js')
      fs.writeFileSync(legacy, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{}'))")
      const configPath = path.join(hooksDir, 'token-goat.json')
      writeConfig(configPath, { preToolUse: [{ type: 'command', command: `"${process.execPath}" "${legacy}" preToolUse`, timeoutSec: 60 }] })

      const result = checkCopilotCli(configPath, path.join(hooksDir, 'token-goat-shim.cjs'))
      expect(result?.status).toBe('warn')
      expect(result?.message).toContain('token-goat-shim.js from an older token-goat build')
      expect(result?.message).toContain('`token-goat install --copilot`')
    })

    // CAPTURE: `token-goat install --copilot` in an isolated home wrote token-goat.json with commands running `<hooks>/token-goat-shim.cjs`, plus a 232-byte token-goat-shim.js forwarder; with the .cjs deleted, doctor printed "still run token-goat-shim.js from an older token-goat build" as a WARN and exited 0 while every hook call failed to start.
    describe('a shim deleted while the config still runs it', () => {
      function writeInstallRunning(shimName: string): { hooksDir: string; configPath: string } {
        const hooksDir = path.join(tempDir, 'hooks')
        fs.mkdirSync(hooksDir, { recursive: true })
        fs.writeFileSync(path.join(hooksDir, 'token-goat-shim.js'), "import('./token-goat-shim.cjs')")
        const configPath = path.join(hooksDir, 'token-goat.json')
        writeConfig(configPath, { preToolUse: [{ type: 'command', command: `"${process.execPath}" "${path.join(hooksDir, shimName)}" preToolUse`, timeoutSec: 60 }] })
        return { hooksDir, configPath }
      }

      it('fails, naming the missing .cjs and the repair, instead of blaming the .js forwarder that is still there', () => {
        const { hooksDir, configPath } = writeInstallRunning('token-goat-shim.cjs')

        const result = checkCopilotCli(configPath, path.join(hooksDir, 'token-goat-shim.cjs'))

        expect(result?.status).toBe('fail')
        expect(result?.message).toContain('token-goat-shim.cjs is missing')
        expect(result?.message).toContain('`token-goat install --copilot`')
        expect(result?.message).toContain('(or `token-goat doctor --repair`)')
        expect(result?.message).not.toContain('older token-goat build')
      })

      it('fails when the config runs the .js forwarder and that file is gone, even with the .cjs intact', () => {
        const { hooksDir, configPath } = writeInstallRunning('token-goat-shim.js')
        fs.writeFileSync(path.join(hooksDir, 'token-goat-shim.cjs'), COPILOT_CLI_HOOK_SCRIPT)
        fs.rmSync(path.join(hooksDir, 'token-goat-shim.js'))

        const result = checkCopilotCli(configPath, path.join(hooksDir, 'token-goat-shim.cjs'))

        expect(result?.status).toBe('fail')
        expect(result?.message).toContain('token-goat-shim.js is missing')
      })
    })
  })

  // HAND-DERIVED: each installer writes its shim constant verbatim (install.ts for Claude Code, codex_install.ts for Codex), so an installed file equal to the constant is current and anything else predates this build.
  describe('checkHookShim', () => {
    it('returns null when the shim is not installed', () => {
      expect(checkHookShim('Codex', path.join(tempDir, 'absent.js'), CODEX_HOOK_SCRIPT, 'token-goat install --codex')).toBeNull()
    })

    // HAND-DERIVED: an install from before the shim became token-goat-shim.cjs holds only token-goat-shim.js, and its hook commands still run that file until install runs again.
    it('warns about an install that still runs the .js shim instead of saying nothing', () => {
      fs.writeFileSync(path.join(tempDir, 'token-goat-shim.js'), CODEX_HOOK_SCRIPT)
      const result = checkHookShim('Codex', path.join(tempDir, 'token-goat-shim.cjs'), CODEX_HOOK_SCRIPT, 'token-goat install --codex')
      expect(result?.status).toBe('warn')
      expect(result?.message).toContain('token-goat-shim.js from an older token-goat build')
      expect(result?.message).toContain('`token-goat install --codex`')
    })

    // CAPTURE: with ~/.claude/hooks/token-goat-shim.cjs (and the Codex one) deleted after an install, doctor printed a WARN about the leftover .js and exited 0; the settings.json / config.toml commands still run the .cjs by absolute path.
    it('fails when a wired hook command runs a .cjs shim that is gone, whether or not a .js forwarder is left', () => {
      const cjs = path.join(tempDir, 'token-goat-shim.cjs')
      const wired = ['C:/node/node.exe', cjs, 'pre_tool_use']
      expect(checkHookShim('Codex', cjs, CODEX_HOOK_SCRIPT, 'token-goat install --codex', wired)?.status).toBe('fail')
      fs.writeFileSync(path.join(tempDir, 'token-goat-shim.js'), "import('./token-goat-shim.cjs')")
      const result = checkHookShim('Codex', cjs, CODEX_HOOK_SCRIPT, 'token-goat install --codex', wired)
      expect(result?.status).toBe('fail')
      expect(result?.message).toContain('token-goat-shim.cjs is missing')
      expect(result?.message).toContain('`token-goat install --codex`')
      expect(result?.message).toContain('(or `token-goat doctor --repair`)')
    })

    it('keeps the older-build warning for hooks that really do run the .js shim', () => {
      const legacy = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(legacy, CODEX_HOOK_SCRIPT)
      const result = checkHookShim('Codex', path.join(tempDir, 'token-goat-shim.cjs'), CODEX_HOOK_SCRIPT, 'token-goat install --codex', ['node', legacy, 'pre_tool_use'])
      expect(result?.status).toBe('warn')
      expect(result?.message).toContain('token-goat-shim.js from an older token-goat build')
    })

    it('returns ok for the shim this build writes, and warns naming the reinstall command for one it would not', () => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.js')
      fs.writeFileSync(scriptPath, CLAUDECODE_HOOK_SCRIPT)
      expect(checkHookShim('Claude Code', scriptPath, CLAUDECODE_HOOK_SCRIPT, 'token-goat install')?.status).toBe('ok')

      fs.writeFileSync(scriptPath, CLAUDECODE_HOOK_SCRIPT.replace("'use strict'", "'use strict'\n// an older build"))
      const stale = checkHookShim('Claude Code', scriptPath, CLAUDECODE_HOOK_SCRIPT, 'token-goat install')
      expect(stale?.status).toBe('warn')
      expect(stale?.message).toContain('older token-goat build')
      expect(stale?.message).toContain('not reaching Claude Code. Recovery: run `token-goat install`')
    })

    // HAND-DERIVED: a directory standing where the shim file belongs makes the read fail with EISDIR, which is no deny rule; the row must name that error rather than throw, for each host family that goes through this check.
    it.each([
      ['Claude Code', CLAUDECODE_HOOK_SCRIPT, 'token-goat install'],
      ['Codex', CODEX_HOOK_SCRIPT, 'token-goat install --codex'],
    ])('warns naming the error, never throws, for an unreadable %s shim', (name, expected, reinstall) => {
      const scriptPath = path.join(tempDir, 'token-goat-shim.cjs')
      fs.mkdirSync(scriptPath)

      const result = checkHookShim(name, scriptPath, expected, reinstall)
      expect(result?.status, 'a non-deny read error is a warning').toBe('warn')
      expect(result?.message).toContain('could not read hook shim')
      expect(result?.message).toContain('EISDIR')
      expect(result?.message).toContain(`\`${reinstall}\``)
    })

    it('reports a stale Codex shim from runDoctor, resolved through the real install path', async () => {
      const home = path.join(tempDir, 'home')
      const shim = path.join(home, '.codex', 'hooks', 'token-goat-shim.cjs')
      fs.mkdirSync(path.dirname(shim), { recursive: true })
      fs.writeFileSync(shim, '// a shim from an older build')
      const saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
      process.env['HOME'] = home
      process.env['USERPROFILE'] = home
      try {
        const results = await runDoctor(tempDir, path.join(tempDir, 'config.json'), undefined, NO_PROCESSES)
        const codex = results.find((r) => r.name === 'Codex')
        expect(codex?.status).toBe('warn')
        expect(codex?.message).toContain('token-goat install --codex')
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    })
  })

  describe('checkDiskSpace shell safety', () => {
    it('returns warn rather than executing injected shell commands via dataDir', () => {
      // A path containing shell metacharacters must not cause command execution. With the spawnSync fix, the argument is passed verbatim to df — the shell never interprets it, so we get at most a warn (df can't find the path).
      const injectedPath = tempDir + '; echo INJECTED'
      const result = checkDiskSpace(injectedPath)
      expect(result.name).toBe('Disk Space')
      // The outcome is 'ok' or 'warn' — never a crash or unexpected side effect.
      expect(['ok', 'warn']).toContain(result.status)
      // The message must not contain the injected text (proof the shell didn't run it).
      expect(result.message).not.toContain('INJECTED')
    })
  })

  describe('checkDiskSpace platform coverage (task #104)', () => {
    // A path under a regular file makes statfsSync fail with ENOTDIR, which does not walk up to an existing ancestor, so the df fallback is still reached.
    const underFile = (): string => {
      const file = path.join(tempDir, 'plain-file')
      fs.writeFileSync(file, 'x')
      return path.join(file, 'does-not-exist-xyz')
    }
    it('reports a real, non-placeholder available size for an existing directory', () => {
      // Regression: on stock Windows (no df on PATH) the old implementation always fell through to the generic "could not determine" message, silently never reporting a real number. fs.statfsSync works cross-platform (including Windows), so a valid, existing directory should now produce an actual size, not the placeholder text.
      const result = checkDiskSpace(tempDir)
      expect(result.status).toBe('ok')
      expect(result.message).not.toBe('could not determine')
      expect(result.message).toMatch(/[\d.]+ (B|KB|MB|GB|TB) available/)
    })

    it('warns instead of reporting ok when free space is below the low-disk threshold', async () => {
      // Regression: checkDiskSpace used to hardcode status: 'ok' on every successful read regardless of how little space was actually left, making it a "check" that could never flag the exact problem ("running out of disk") it exists to catch. Forces the df-fallback path (statfsSync throws ENOTDIR for a path under a file, and platform is pinned to non-win32 so the fallback isn't skipped) with a mocked spawnSync returning a `df -k` response reporting only 100MB available, well under LOW_DISK_WARN_BYTES (1 GiB).
      const originalPlatform = process.platform
      Object.defineProperty(process, 'platform', { value: 'linux' })
      const { spawnSync } = await import('child_process')
      const mockedSpawnSync = spawnSync as unknown as ReturnType<typeof vi.fn>
      mockedSpawnSync.mockReturnValueOnce({
        status: 0,
        error: undefined,
        stdout: 'Filesystem     1K-blocks     Used Available Use% Mounted on\n/dev/sda1      102400000 92160000    102400  90% /\n',
        stderr: '',
      })
      try {
        const result = checkDiskSpace(underFile())
        expect(result.name).toBe('Disk Space')
        expect(result.status).toBe('warn')
        expect(result.message).toContain('running low')
        expect(result.message).toMatch(/[\d.]+ (B|KB|MB|GB|TB) available/)
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform })
      }
    })

    it('passes -P to df so a wrapped long filesystem-name line does not desync the column parse', async () => {
      // Regression: plain `df -k` (no -P) is not required to keep each entry on one line -- a long filesystem/device name can wrap onto its own line, pushing the stat columns to lines[2] instead of lines[1] and silently misreading `Available` as some other column. `-P` forces POSIX single-line output. This test both asserts `-P` is actually passed and proves the parse is still correct in the wrapped-name shape POSIX mode guarantees away.
      const originalPlatform = process.platform
      Object.defineProperty(process, 'platform', { value: 'linux' })
      const { spawnSync } = await import('child_process')
      const mockedSpawnSync = spawnSync as unknown as ReturnType<typeof vi.fn>
      mockedSpawnSync.mockReturnValueOnce({
        status: 0,
        error: undefined,
        stdout: 'Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1        102400000  10240000  92160000       10% /\n',
        stderr: '',
      })
      try {
        const result = checkDiskSpace(underFile())
        expect(result.status).toBe('ok')
        expect(mockedSpawnSync).toHaveBeenCalledWith('df', expect.arrayContaining(['-Pk']), expect.anything())
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform })
      }
    })

    it('reports an explicit unavailable message, not a silent pass, when no check path works', () => {
      // A path under a regular file makes fs.statfsSync throw ENOTDIR -- no module mocking needed (fs's ESM namespace exports are non-configurable, so statfsSync can't be stubbed directly). Forcing platform to win32 makes the df fallback correctly get skipped, matching a real stock-Windows machine where df is not on PATH either.
      const originalPlatform = process.platform
      Object.defineProperty(process, 'platform', { value: 'win32' })
      try {
        const result = checkDiskSpace(underFile())
        expect(result.name).toBe('Disk Space')
        expect(result.status).toBe('warn')
        expect(result.message).toBe('disk space check unavailable on this platform')
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform })
      }
    })
  })

  describe('runDoctorAndExit --fast option', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('accepts fast: true and passes empty process list to skip host scanning', async () => {
      vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'generic')
      // The Installation check resolves token-goat on PATH, so the verdict would otherwise depend on whether the host has a global install; a stand-in that prints a version makes it the same on every machine, and the real check still runs against it.
      const binDir = path.join(tempDir, 'fake_bin')
      fs.mkdirSync(binDir)
      const isWin = process.platform === 'win32'
      const binPath = path.join(binDir, isWin ? 'token-goat.cmd' : 'token-goat')
      fs.writeFileSync(binPath, isWin ? '@echo off\r\necho 9.9.9\r\n' : '#!/bin/sh\necho 9.9.9\n', 'utf8')
      if (!isWin) fs.chmodSync(binPath, 0o755)
      vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH ?? ''}`)
      expect(checkInstall()).toEqual({ name: 'Installation', status: 'ok', message: '9.9.9' })
      const originalCwd = process.cwd()
      process.chdir(tempDir)
      try {
        const code = await runDoctorAndExit({ dataDir: tempDir, rootDir: tempDir, fast: true })
        expect(code).toBe(0)
      } finally {
        process.chdir(originalCwd)
      }
    })

    it('says the MCP row was not checked under --fast on Windows, in text and JSON, instead of reporting no duplicates', async () => {
      const originalPlatform = process.platform
      Object.defineProperty(process, 'platform', { value: 'win32' })
      const logged: string[] = []
      const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
      try {
        // Text: runDoctorAndExit passes an empty list under --fast, as the real command does.
        await runDoctorAndExit({ dataDir: tempDir, rootDir: tempDir, fast: true })
        const text = logged.join('\n')
        expect(text, 'text output').toContain('not checked in --fast mode')
        expect(text, 'text output').not.toContain('no duplicate MCP launchers')
        // JSON: the --json branch of the CLI calls runDoctorChecks with the same empty list.
        const results = await runDoctorChecks(tempDir, path.join(tempDir, 'config.toml'), tempDir, [], { fast: true })
        const mcp = results.find((r) => r.name === 'MCP process health')
        expect(mcp?.status, 'JSON status').toBe('ok')
        expect(mcp?.message, 'JSON message').toContain('not checked in --fast mode')
      } finally {
        logSpy.mockRestore()
        Object.defineProperty(process, 'platform', { value: originalPlatform })
      }
    })

    it('reports the MCP row as not checked when the real doctor --json --fast command runs on Windows', async () => {
      const originalPlatform = process.platform
      Object.defineProperty(process, 'platform', { value: 'win32' })
      const written: string[] = []
      const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
        written.push(String(chunk))
        return true
      })
      try {
        try {
          await run(['node', 'token-goat', 'doctor', '--json', '--fast'])
        } catch (err) {
          // A failing check throws this; the payload is still written, and this test asserts only the MCP row.
          if (!(err instanceof Error) || err.message !== 'doctor checks failed') throw err
        }
        const results = JSON.parse(written.join('').trim()) as Array<{ name: string; status: string; message: string }>
        const mcp = results.find((r) => r.name === 'MCP process health')
        expect(mcp?.status, 'JSON status').toBe('ok')
        expect(mcp?.message, 'JSON message').toContain('not checked in --fast mode')
      } finally {
        writeSpy.mockRestore()
        Object.defineProperty(process, 'platform', { value: originalPlatform })
      }
    })
  })

  describe('runDoctorAndExit --context error propagation', () => {
    it('propagates a runContextStats rejection instead of an unhandled promise rejection', async () => {
      const contextStats = await import('../src/cli_context_stats.js')
      const mocked = contextStats.runContextStats as unknown as ReturnType<typeof vi.fn>
      // mockRejectedValueOnce is self-limiting -- it only intercepts this one call, then falls back to the wrapped real implementation for every subsequent call, so no manual restore is needed.
      mocked.mockRejectedValueOnce(new Error('boom from context stats'))
      await expect(runDoctorAndExit({ dataDir: tempDir, context: true, processes: NO_PROCESSES })).rejects.toThrow('boom from context stats')
    })

    it('resolves normally with --context when runContextStats succeeds', async () => {
      const code = await runDoctorAndExit({ dataDir: tempDir, context: true, processes: NO_PROCESSES })
      expect(typeof code).toBe('number')
    })
  })

  describe('pregen-gap check (--context)', () => {
    let skillsDir: string

    beforeEach(() => {
      skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor_skills_'))
      setSkillOutputsDirForTesting(skillsDir)
    })

    afterEach(() => {
      setSkillOutputsDirForTesting(null)
      fs.rmSync(skillsDir, { recursive: true, force: true })
    })

    it('lists a skill with multiple cached .meta versions only once, not once per version', async () => {
      fs.writeFileSync(path.join(skillsDir, 'pregen.json'), JSON.stringify({ ts: Date.now(), names: [] }))
      // Two distinct cached versions of the same skill (e.g. re-read after the skill file was updated between sessions) -- both missing from pregen.json's names list.
      fs.writeFileSync(
        path.join(skillsDir, 'sess1-my-skill-aaa.meta'),
        JSON.stringify({ outputId: 'sess1-my-skill-aaa', skillName: 'my-skill', contentSha: 'aaa', bodyBytes: 10, ts: 1, truncated: false, sourcePath: '' }),
      )
      fs.writeFileSync(
        path.join(skillsDir, 'sess2-my-skill-bbb.meta'),
        JSON.stringify({ outputId: 'sess2-my-skill-bbb', skillName: 'my-skill', contentSha: 'bbb', bodyBytes: 12, ts: 2, truncated: false, sourcePath: '' }),
      )

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      let calls: unknown[][]
      try {
        await runDoctorAndExit({ dataDir: tempDir, context: true, processes: NO_PROCESSES })
        // Read the call log before mockRestore() below, which resets it (mockRestore() also calls mockReset() internally, wiping mock.calls) -- reading it after would always see zero calls regardless of what actually logged.
        calls = logSpy.mock.calls
      } finally {
        logSpy.mockRestore()
      }

      const gapLine = calls.map((c) => String(c[0])).find((line) => line.startsWith('Missing from pregen.json:'))
      expect(gapLine).toBeDefined()
      // Regression: the old implementation pushed one entry per .meta file instead of deduping by skillName, so a skill with N cached versions was listed N times.
      expect(gapLine).toBe('Missing from pregen.json: my-skill')
    })

    // HAND-DERIVED: the marker line is COMPACT_END_MARKER in src/skill_cache.ts; the writer of pregen.json is cmdInstall (src/cli_install.ts), not `skill-compact`.
    async function doctorLines(): Promise<string[]> {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      try {
        await runDoctorAndExit({ dataDir: tempDir, context: true, processes: NO_PROCESSES })
        return logSpy.mock.calls.map((c) => String(c[0]))
      } finally {
        logSpy.mockRestore()
      }
    }

    it('names the install command, which is what writes pregen.json, and then the notice clears when it runs', async () => {
      const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor_claude_'))
      const prevConfigDir = process.env['CLAUDE_CONFIG_DIR']
      process.env['CLAUDE_CONFIG_DIR'] = claudeDir
      try {
        fs.mkdirSync(path.join(claudeDir, 'skills', 'my-skill'), { recursive: true })
        fs.writeFileSync(path.join(claudeDir, 'skills', 'my-skill', 'SKILL.md'), 'the compact\n<!-- COMPACT_END -->\nthe long body\n')
        fs.writeFileSync(path.join(skillsDir, 'pregen.json'), JSON.stringify({ ts: Date.now(), names: [] }))
        fs.writeFileSync(path.join(skillsDir, 'sess1-my-skill-aaa.meta'), JSON.stringify({ outputId: 'sess1-my-skill-aaa', skillName: 'my-skill', contentSha: 'aaa', bodyBytes: 10, ts: 1, truncated: false, sourcePath: '' }))

        const before = await doctorLines()
        const at = before.findIndex((l) => l.startsWith('Missing from pregen.json:'))
        expect(at).toBeGreaterThanOrEqual(0)
        expect(before[at + 1]).toMatch(/^Remediation: token-goat install\b/)
        expect(before.join('\n')).not.toContain('skill-compact')

        const { pregenerateSkillCompacts } = await import('../src/cli_install.js')
        expect(await pregenerateSkillCompacts()).toBe(1)
        expect((await doctorLines()).some((l) => l.startsWith('Missing from pregen.json:'))).toBe(false)
      } finally {
        if (prevConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
        else process.env['CLAUDE_CONFIG_DIR'] = prevConfigDir
        fs.rmSync(claudeDir, { recursive: true, force: true })
      }
    })

    // HAND-DERIVED: pregenerateSkillCompacts (src/cli_install.ts) skips a SKILL.md with no COMPACT_END line, so install can never write such a skill into pregen.json.
    it('does not list a stored compact of a skill with no compact marker, which install would never write, but still lists one with a marker', async () => {
      const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor_claude_'))
      const prevConfigDir = process.env['CLAUDE_CONFIG_DIR']
      process.env['CLAUDE_CONFIG_DIR'] = claudeDir
      try {
        for (const [skill, body] of [['plain-skill', 'no marker here\n'], ['marked-skill', 'the compact\n<!-- COMPACT_END -->\nthe long body\n']] as const) {
          fs.mkdirSync(path.join(claudeDir, 'skills', skill), { recursive: true })
          fs.writeFileSync(path.join(claudeDir, 'skills', skill, 'SKILL.md'), body)
          fs.writeFileSync(path.join(skillsDir, `sess1-${skill}-aaa.meta`), JSON.stringify({ outputId: `sess1-${skill}-aaa`, skillName: skill, contentSha: 'aaa', bodyBytes: 10, ts: 1, truncated: false, sourcePath: '' }))
        }
        fs.writeFileSync(path.join(skillsDir, 'pregen.json'), JSON.stringify({ ts: Date.now(), names: [] }))
        const gap = (await doctorLines()).find((l) => l.startsWith('Missing from pregen.json:'))
        expect(gap).toBe('Missing from pregen.json: marked-skill')
      } finally {
        if (prevConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
        else process.env['CLAUDE_CONFIG_DIR'] = prevConfigDir
        fs.rmSync(claudeDir, { recursive: true, force: true })
      }
    })
  })
})
