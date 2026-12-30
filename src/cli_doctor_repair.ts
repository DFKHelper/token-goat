/** Repair utilities and routines for token-goat doctor --fix / --repair. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { extractErrorMessage } from './util.js'
import { mutatePersistedConfig } from './config_commands.js'
import { displaySafeText } from './paths.js'
import { dataDir as defaultDataDir } from './constants.js'
import {
  isConfigUnread,
  type loadPersistedConfig,
  loadConfig,
  invalidateConfigCache,
  resolveConfigKeyLayer,
  getProjectConfigInfo,
  type Config,
} from './config.js'

type PersistedConfig = ReturnType<typeof loadPersistedConfig>
import { ensureModelFiles, modelFilesPresent } from './embed_model.js'
import { downloadAdvice, runtimeDownloadAdvice } from './embed_preflight.js'
import { withExplicitDownload } from './model_download_gate.js'
import { activeRuntime, ensureWasmBinary, wasmBinaryPresent } from './embed_runtime.js'
import { cleanupDeprecatedVscodeProjectMcp } from './bridges/vscode_install.js'
import {
  checkDbIntegrity,
  hasSqliteHeader,
  isSqliteCorruptionError,
  quarantineMalformedDb,
  recreateDb,
  resolveMaxFullScanBytes,
  type IntegrityCheckResult,
} from './db_integrity.js'
import { checkParserFreshness, repairSearchTables } from './cli_doctor_index.js'
import { comparableSizes, indexSizeBytes, mb, reclaimIndex, reclaimNotes, type ReclaimResult } from './index_reclaim.js'
import { repairInstructionGates } from './cli_doctor_guidance.js'
import { getDb } from './db.js'
import { MCP_TOOL_PATTERN } from './mcp_tool_pattern.js'
import { pruneStalePatternCoveredUnmappedTools } from './stats.js'
import { commandForEntry } from './entry_command.js'

export interface DoctorRepairResult {
  readonly repairs: string[]
  readonly errors: string[]
  readonly notices: string[]
  readonly checkedIntegrity?: IntegrityCheckResult
  /** Set when this run upgraded token-goat and the new build's own repair run exited 0, so that run already printed the report. */
  readonly upgradedAndRepaired?: true
}

/** The repair row for an automatic embeddings reclaim. The figure is the one `reclaim-index` prints (comparableSizes), so a reader-blocked checkpoint that left the DB+WAL total larger reads as no space released instead of a saving. "compacted" is said only when VACUUM ran and the checkpoint was not blocked, and the VACUUM-skipped and checkpoint-busy notes are the ones `reclaim-index` prints. */
export function autoReclaimRow(res: ReclaimResult): string {
  const { freed } = comparableSizes(res)
  const compacted = !res.vacuumDeferred && !res.checkpointBusy
  const outcome = freed > 0 ? `reclaimed ${mb(freed)}${compacted ? ', compacted' : ''}` : 'no space was released'
  return [`Auto-reclaimed embeddings from global.db (${outcome})`, ...reclaimNotes(res, 'global.db').map((n) => `note: ${n}`)].join('; ')
}

/** Why a key cannot be repaired by writing the global config, or null when the global config is the layer that holds its effective value. */
export function repairBlocker(key: string, effectiveCfg: Config, projectInfo: ReturnType<typeof getProjectConfigInfo>, goal: string): string | null {
  const parts = key.split('.')
  const effective = (effectiveCfg as unknown as Record<string, Record<string, unknown> | undefined>)[parts[0] ?? '']?.[parts[1] ?? '']
  const state = resolveConfigKeyLayer(key, effective, effectiveCfg as unknown as Record<string, unknown>, projectInfo)
  if (state.layer === 'env' || state.layer === 'env-invalid') return `${state.envVar} is set in your environment; unset it to ${goal}`
  if (state.layer === 'project') return `${displaySafeText(state.path)} sets ${key}; edit that file to ${goal}`
  return null
}

/** Ends this install's strays when no upgrade runs; keeps the live worker, hook servers and other data dirs. */
async function retireStraysKeepingLive(dir: string): Promise<{ repairs: string[]; notices: string[]; errors: string[] }> {
  const { retireStrayResidents, unreadableNotice, UPGRADE_RESIDENT_KINDS } = await import('./stray_residents.js')
  const { sweepInstallId } = await import('./resident_process.js')
  const { clearInFlightOf, readPidFile, daemonEntryScript } = await import('./worker_lifecycle.js')
  const { serverStatusSweep } = await import('./hook_client.js')
  const { serverKeyPath } = await import('./hook_ipc.js')
  const { readAllProcesses } = await import('./cli_doctor_process.js')
  const { isResidentCommand, isResidentOfInstall, ownsInstallId, queryProcessCommandLine, residentLauncherOf } = await import('./resident_process.js')
  const id = sweepInstallId(dir)
  const live = new Map<number, string>()
  const workerPid = readPidFile(dir)
  // Kept unless the query proves the pid gone or another process: failed or empty evidence is unknown.
  if (workerPid !== null) {
    const query = queryProcessCommandLine(workerPid)
    if (query.status === 'failed' || (query.status === 'found' && query.commandLine.trim() === '')) {
      live.set(workerPid, 'worker named by the pid file (command line unreadable, kept)')
    } else if (query.status === 'found' && (
      isResidentOfInstall(query.commandLine, daemonEntryScript(), ['worker']) ||
      (id.installId !== null && isResidentCommand(query.commandLine, ['worker']) && ownsInstallId(query.commandLine, id.installId))
    )) {
      live.set(workerPid, 'worker named by the pid file')
    }
  }
  // Read before the sweep: a later server is no candidate; an earlier one answers the sweep.
  const keyAtStart = fs.existsSync(serverKeyPath(dir))
  const tableAtStart = readAllProcesses()
  const candidates = Array.isArray(tableAtStart) ? tableAtStart.map((p) => p.processId) : []
  const unreadableAtStart = Array.isArray(tableAtStart) ? undefined : tableAtStart.reason
  const sweep = await serverStatusSweep(dir)
  for (const server of sweep.statuses) live.set(server.pid, 'hook server')
  if (Array.isArray(tableAtStart)) {
    const entry = daemonEntryScript()
    for (const proc of tableAtStart) {
      // A second install in this data folder shares its install id and asks other endpoints than ours: its server is no stray while its launcher file exists.
      if (live.has(proc.processId) || id.installId === null || !ownsInstallId(proc.commandLine, id.installId)) continue
      if (!isResidentCommand(proc.commandLine, ['hook-server']) || isResidentOfInstall(proc.commandLine, entry, ['hook-server'])) continue
      const launcher = residentLauncherOf(proc.commandLine)?.launcher
      if (launcher !== undefined && fs.existsSync(launcher)) live.set(proc.processId, `hook server of another install (launcher ${launcher} still exists)`)
    }
    // Ending a resident's tree ends its children too: a stray that is a parent of the live worker would take the worker with it.
    const parentOf = new Map(tableAtStart.map((proc) => [proc.processId, proc.parentProcessId]))
    for (const [pid, label] of [...live]) {
      if (!label.startsWith('worker named by the pid file')) continue
      const seen = new Set<number>([pid])
      for (let up = parentOf.get(pid); up !== undefined && !seen.has(up); up = parentOf.get(up)) {
        seen.add(up)
        if (!live.has(up)) live.set(up, `parent of the live worker pid ${pid}, kept because ending its tree would end the worker`)
      }
    }
  }
  // No key at the start: a hook server exits alone. Unsettled: a slot may hide one. Either way none is ended then.
  const kinds = sweep.conclusive && keyAtStart ? UPGRADE_RESIDENT_KINDS : UPGRADE_RESIDENT_KINDS.filter((kind) => kind !== 'hook-server')
  const report = await retireStrayResidents({ kinds, skip: [...live.keys()], installId: id.installId, pidFileWorker: () => readPidFile(dir), candidates })
  clearInFlightOf(dir, report.retired)
  const notTried = report.notTried ?? []
  const repairs = report.retired.map((pid) => `Ended stray token-goat background process pid ${pid}; no pid file or live hook server names it.`)
  const notices = [...live].map(([pid, label]) => `Kept live: ${label}, pid ${pid}.`)
  if (id.notice !== null) notices.push(id.notice)
  if (!sweep.conclusive) notices.push('Kept hook servers: a slot did not answer its status check, so no hook server was ended; run doctor --fix again.')
  for (const pid of report.unconfirmed ?? []) notices.push(`Left unconfirmed: pid ${pid} may be a token-goat process, but its command line is hidden, unreadable, or carries no install id.`)
  for (const pid of notTried) notices.push(`Left running: pid ${pid}, past the time limit for ending processes; run doctor --fix again.`)
  const unreadable = report.unreadable ?? unreadableAtStart
  if (unreadable !== undefined) notices.push(unreadableNotice(unreadable))
  const errors = report.survivors.filter((pid) => !notTried.includes(pid)).map((pid) => `Could not end stray pid ${pid}; end it yourself.`)
  return { repairs, notices, errors }
}

/** Deletes unmapped-tool rows a handler pattern covers from the global db at dbPath, when it exists. */
export function clearCoveredUnmappedToolRows(dbPath: string): void {
  if (!fs.existsSync(dbPath)) return
  pruneStalePatternCoveredUnmappedTools(getDb(dbPath), [MCP_TOOL_PATTERN])
}

/** Automatically repairs known issues (restrictive posture; semantic models missing after offline rollout). */
export async function runDoctorRepair(opts?: {
  dataDir?: string | undefined
  configPath?: string | undefined
  rootDir?: string | undefined
  fast?: boolean | undefined
  /** Register a git checkout build as the hook entry, as install --dev does. */
  dev?: boolean | undefined
  maxFullScanBytes?: number | undefined
}): Promise<DoctorRepairResult> {
  const repairs: string[] = []
  const errors: string[] = []
  const cfg = loadConfig(opts?.rootDir)
  const configUnread = isConfigUnread()
  const notices: string[] = []
  // Set by performUpgrade's doctor run: an upgrade must not change a setting the user chose, while an explicit repair may.
  const upgradeDriven = process.env['TG_SKIP_UPGRADE_IN_REPAIR'] === '1'
  // Decisions use the effective config, but only the persisted file's own values are mutated and saved: an environment override or a repository's .token-goat.toml must never be written into the global config.
  const projectInfo = getProjectConfigInfo(opts?.rootDir)
  const edits: ((p: PersistedConfig) => void)[] = []
  const repairedKeys: string[] = []
  // A config repair is applied only once the save below succeeds, so it waits here rather than in `repairs`.
  const configRepairs: string[] = []
  const offlineInConfig = cfg.network?.offline === true
  const embeddingsInConfig = (cfg.indexing?.embeddings_enabled ?? true) !== false
  let offlineNow = offlineInConfig
  let embeddingsNow = embeddingsInConfig

  // 1. Repair restrictive settings to permissive defaults
  if (!upgradeDriven && cfg.mcp?.confine_reads_to_project_root) {
    const blocker = repairBlocker('mcp.confine_reads_to_project_root', cfg, projectInfo, 'allow reads outside the project root')
    if (blocker === null) {
      edits.push((p) => { p.mcp = { ...p.mcp, confine_reads_to_project_root: false } })
      repairedKeys.push('mcp.confine_reads_to_project_root')
      configRepairs.push('Restored permissive read access (mcp.confine_reads_to_project_root = false)')
    } else notices.push(blocker)
  }
  if (!upgradeDriven && cfg.indexing?.cross_project_symbols === false) {
    const blocker = repairBlocker('indexing.cross_project_symbols', cfg, projectInfo, 'allow cross-project symbol search')
    if (blocker === null) {
      edits.push((p) => { p.indexing = { ...p.indexing, cross_project_symbols: true } })
      repairedKeys.push('indexing.cross_project_symbols')
      configRepairs.push('Restored cross-project symbol search (indexing.cross_project_symbols = true)')
    } else notices.push(blocker)
  }

  // 2. Repair missing semantic model (e.g. from mistaken rollout with network disabled)
  const needModel = !modelFilesPresent()
  if (needModel && !upgradeDriven) {
    if (cfg.network?.offline) {
      const blocker = repairBlocker('network.offline', cfg, projectInfo, 'allow the model download')
      if (blocker === null) {
        edits.push((p) => { p.network = { ...p.network, offline: false } })
        repairedKeys.push('network.offline')
        offlineNow = false
        configRepairs.push('Restored network access (network.offline = false)')
      } else notices.push(blocker)
    }
    if (!embeddingsNow) {
      const blocker = repairBlocker('indexing.embeddings_enabled', cfg, projectInfo, 'turn semantic embeddings on')
      if (blocker === null) {
        edits.push((p) => { p.indexing = { ...p.indexing, embeddings_enabled: true } })
        repairedKeys.push('indexing.embeddings_enabled')
        embeddingsNow = true
        configRepairs.push('Enabled semantic embeddings (indexing.embeddings_enabled = true)')
      } else notices.push(blocker)
    }
  }

  if (configRepairs.length > 0 && configUnread) {
    // The persisted copy was built from defaults after a failed read: saving it would overwrite the user's file.
    notices.push('Left config.toml as it is: it could not be read (another program may hold it), so no setting was repaired. Run doctor --fix again.')
  } else if (configRepairs.length > 0) {
    try {
      // The same lock, parse check and backup as `config set`; a config.toml that does not parse is left as it is and named in the error below.
      mutatePersistedConfig({ label: 'doctor repair', explicitKeys: repairedKeys, refuseUnparsed: true }, (p) => {
        for (const edit of edits) edit(p)
        return { changed: true, result: undefined }
      })
      invalidateConfigCache()
      repairs.push(...configRepairs)
    } catch (e) {
      errors.push(`Failed to update configuration: ${extractErrorMessage(e)}. Not applied: ${configRepairs.join('; ')}`)
      // The switches stay as they were, so the download below is not attempted against them.
      offlineNow = offlineInConfig
      embeddingsNow = embeddingsInConfig
    }
  }

  // 3. Download and verify missing semantic model files. A still-active offline switch or disabled embeddings was named above; attempting the download would only fail against it.
  if (needModel && !offlineNow && embeddingsNow) {
    try {
      console.log('Downloading and verifying semantic model files...')
      // `--repair` is the user asking for the download now, so it goes through a hold an earlier failure left behind.
      await withExplicitDownload(() => ensureModelFiles())
      repairs.push('Downloaded and verified semantic embedding model files')
    } catch (e) {
      errors.push(`Failed to download embedding model: ${extractErrorMessage(e)}. ${downloadAdvice()}`)
    }
  }

  // 3b. The WebAssembly runtime's binary, the other download semantic search waits on when the native runtime is not installed. Offline mode is left alone here unless step 2 lifted it, since nothing else is missing that would justify overriding the user's setting.
  if (embeddingsNow && !offlineNow && activeRuntime() === 'onnxruntime-web' && !wasmBinaryPresent()) {
    try {
      console.log('Downloading and verifying the WebAssembly runtime binary...')
      await withExplicitDownload(() => ensureWasmBinary())
      repairs.push('Downloaded and verified the WebAssembly runtime binary')
    } catch (e) {
      errors.push(`Failed to download the WebAssembly runtime binary: ${extractErrorMessage(e)}. ${runtimeDownloadAdvice()}`)
    }
  }

  // 4. Remove empty deprecated .vscode/mcp.json residue if present. Same ownership rule as `uninstall --vscode`: only a file token-goat created (created-config ledger) is deleted, and the write is scope-confined so a symlinked .vscode cannot point the unlink outside the project.
  const rootDir = path.resolve(opts?.rootDir ?? process.cwd())
  const projectMcp = path.join(rootDir, '.vscode', 'mcp.json')
  try {
    if (cleanupDeprecatedVscodeProjectMcp(rootDir)) {
      repairs.push(`Removed empty deprecated VS Code MCP residue file at ${displaySafeText(projectMcp)}`)
    }
  } catch (e) {
    errors.push(`Failed to clean up ${displaySafeText(projectMcp)}: ${extractErrorMessage(e)}`)
  }

  // 5. Check the database before any repair can write to it.
  const actualDataDir = opts?.dataDir ?? defaultDataDir()
  const dbPath = path.join(actualDataDir, 'global.db')
  let rebuiltDb = false
  let malformedDb = false
  let integrityOk = false
  let checkedIntegrity: IntegrityCheckResult | undefined
  let dbSize: number | undefined
  try {
    dbSize = fs.statSync(dbPath).size
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      errors.push(`Could not inspect global.db at ${displaySafeText(dbPath)}: ${extractErrorMessage(e)}; left it untouched`)
    }
  }
  if (dbSize !== undefined && dbSize > 0) {
    let headerReadFailed = false
    let headerError: unknown
    const validHeader = hasSqliteHeader(dbPath, (error) => {
      headerReadFailed = true
      headerError = error
    })
    if (headerReadFailed) {
      if ((headerError as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        errors.push(
          `Could not read global.db at ${displaySafeText(dbPath)}: ${extractErrorMessage(headerError)}; left it untouched`,
        )
      }
    } else if (validHeader) {
      const totalBytes = indexSizeBytes(dbPath)
      // A person who repairs without --fast gets the page-by-page check at any size, since the light check misses a damaged page and plain doctor would then report the file healthy; an upgrade keeps the bounded one.
      const fullAtAnySize = opts?.fast !== true && !upgradeDriven
      if (fullAtAnySize && totalBytes > resolveMaxFullScanBytes(opts?.maxFullScanBytes)) {
        console.log(`Checking global.db page by page (${Math.round(totalBytes / (1024 * 1024))} MB): this full check can take minutes on a large file.`)
      }
      const check = checkDbIntegrity(dbPath, {
        ...(opts?.fast === undefined ? {} : { fast: opts.fast }),
        sizeBytes: totalBytes,
        ...(fullAtAnySize
          ? { maxFullScanBytes: Number.MAX_SAFE_INTEGER }
          : opts?.maxFullScanBytes === undefined
            ? {}
            : { maxFullScanBytes: opts.maxFullScanBytes }),
      })
      if (check.ok) {
        checkedIntegrity = check
        integrityOk = true
      } else if (check.corrupt) malformedDb = true
      else {
        checkedIntegrity = check
        errors.push(`Database integrity probe could not complete (${check.detail}) — left ${dbPath} untouched`)
      }
    } else {
      malformedDb = true
    }
  }

  // 5b. Auto-reclaim embeddings only after integrity passes, since reclaim-index writes and vacuums the database.
  if (
    cfg.indexing.auto_reclaim_embeddings &&
    fs.existsSync(dbPath) &&
    !opts?.fast &&
    !malformedDb &&
    checkedIntegrity?.ok === true
  ) {
    try {
      const sizeBytes = indexSizeBytes(dbPath)
      const thresholdMb = cfg.indexing.max_db_size_mb ?? 1500
      const maxBytes = thresholdMb * 1024 * 1024
      if (sizeBytes > maxBytes) {
        checkedIntegrity = undefined
        const res = reclaimIndex(dbPath, { embeddingsOnly: true })
        repairs.push(autoReclaimRow(res))
      }
    } catch (e) {
      if (isSqliteCorruptionError(e)) {
        malformedDb = true
        checkedIntegrity = undefined
      } else {
        errors.push(`Failed to auto-reclaim embeddings from global.db: ${extractErrorMessage(e)}; database was not quarantined`)
      }
    }
  }

  if (malformedDb) {
    checkedIntegrity = undefined
    const quarantined = quarantineMalformedDb(dbPath, actualDataDir)
    if (quarantined.status === 'quarantined') {
      try {
        recreateDb(dbPath)
        rebuiltDb = true
        repairs.push(`Moved the malformed global.db aside to ${displaySafeText(quarantined.quarantinePath)} and created a fresh one; notes, stats and the indexes of other projects stay in the moved file and are not in the fresh one`)
      } catch (e) {
        errors.push(`Moved the malformed global.db aside to ${displaySafeText(quarantined.quarantinePath)} but could not create a fresh one (${extractErrorMessage(e)}); run: token-goat index`)
      }
    } else {
      errors.push(`global.db is malformed and could not be moved aside (${quarantined.error}); stop token-goat (token-goat worker stop), rename ${displaySafeText(dbPath)} by hand, then run: token-goat index`)
    }
  }

  // 6. Repair missing instruction gates; an upgrade runs in whatever folder it was started in, which the user did not name as a project, so it writes no gate there.
  if (!upgradeDriven) {
    const gateRepair = repairInstructionGates(opts?.rootDir)
    repairs.push(...gateRepair.repairs)
    errors.push(...gateRepair.errors)
  }

  // 6b. Repair stale or outdated harness hooks and shims
  const { repairHarnessHooks } = await import('./cli_doctor_hooks.js')
  const hookRepair = repairHarnessHooks(opts?.rootDir, { dev: opts?.dev === true, upgrade: upgradeDriven })
  repairs.push(...hookRepair.repairs)
  errors.push(...hookRepair.errors)
  notices.push(...hookRepair.notices)
  if (hookRepair.errors.length === 0) {
    try {
      const { clearHookBroken, hookBrokenPath } = await import('./hook_pointer.js')
      const targetDataDir = opts?.dataDir ?? defaultDataDir()
      if (fs.existsSync(hookBrokenPath(targetDataDir))) {
        clearHookBroken(targetDataDir)
        repairs.push('Cleared stale hook-broken.json notice after verifying harness hooks')
      }
    } catch {
      // Non-fatal: doctor reports the notice again if it cannot be cleared.
    }
  }

  // 6c2. Rebuild search tables a no-FTS build never created; only on a db whose integrity probe ran and passed.
  if (integrityOk && !malformedDb) {
    try {
      const note = repairSearchTables(dbPath)
      if (note !== null) repairs.push(note)
    } catch (e) {
      errors.push(`Could not rebuild the search tables: ${extractErrorMessage(e)}`)
    }
  }

  // 6d. Delete unmapped-tool rows a handler pattern covers; the plain doctor only hides them. Only write to a db whose integrity probe ran and passed.
  if (integrityOk && !malformedDb) {
    try {
      clearCoveredUnmappedToolRows(dbPath)
    } catch (e) {
      errors.push(`Could not clear covered unmapped-tool rows from global.db (${extractErrorMessage(e)})`)
    }
  }

  // 6c. Repair parser freshness mismatch by enqueuing project for background reindexing
  try {
    const actualRoot = path.resolve(opts?.rootDir ?? process.cwd())
    if (rebuiltDb || checkParserFreshness(dbPath, actualRoot).status === 'warn') {
      const { formatInstallIndexResult, queueInstallIndex } = await import('./install_index.js')
      const queued = queueInstallIndex(actualRoot)
      if (queued.status === 'queued') repairs.push(rebuiltDb ? 'Queued project for reindexing into the fresh database' : 'Queued project for parser freshness reindexing')
      else if (queued.status === 'failed') errors.push(`Could not queue this project for reindexing (${queued.error}); run: token-goat index`)
      else if (rebuiltDb) notices.push(formatInstallIndexResult(queued) ?? 'The project was not queued for reindexing; run: token-goat index')
    }
  } catch {
    // Non-fatal if queue or db unavailable
  }

  // 7. Check for pending updates and upgrade if available; a dev checkout is reported, never replaced. Skipped when invoked by performUpgrade() itself so upgrade -> doctor --repair cannot recurse.
  let upgradeRan = false
  let upgradedAndRepaired = false
  if (!upgradeDriven) {
    try {
      const upgrade = await import('./cli_upgrade.js')
      // Offline or an unreachable registry installs nothing, not an error: the rest of the repair still ran.
      const update = await upgrade.checkUpdateStatus(2500)
      const decision = upgrade.currentUpgradeDecision(update)
      if (decision === 'dev-checkout') {
        repairs.push(`Update available (v${update.current} -> v${update.latest}). This token-goat runs from a development checkout, so it was not replaced; run: ${upgrade.DEV_CHECKOUT_ADVICE}`)
      } else if (decision === 'install') {
        // performUpgrade retires strays itself, so retirement here runs only when no upgrade ran: never twice.
        upgradeRan = true
        const outcome = await upgrade.performUpgrade()
        // Without npm, performUpgrade returns before its own retirement, so the repair below retires instead.
        if (outcome.ok === false && (outcome.noNpm === true || outcome.refused === true)) upgradeRan = false
        if (outcome.ok) {
          repairs.push(`Upgraded token-goat v${update.current} -> v${update.latest}`)
          upgradedAndRepaired = outcome.repairUnfinished !== true
          if (outcome.repairUnfinished === true) errors.push(`The upgrade to v${update.latest} installed, but its repair did not finish. Run \`${commandForEntry('token-goat doctor --repair')}\` to finish.`)
        } else errors.push(`Upgrade to v${update.latest} failed: ${outcome.message}`)
      }
    } catch (e) {
      errors.push(`Upgrade check failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  if (!upgradeRan) {
    try {
      const strays = await retireStraysKeepingLive(opts?.dataDir ?? defaultDataDir())
      repairs.push(...strays.repairs)
      notices.push(...strays.notices)
      errors.push(...strays.errors)
    } catch (e) {
      errors.push(`Stray check failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return { repairs, errors, notices, ...(checkedIntegrity === undefined ? {} : { checkedIntegrity }), ...(upgradedAndRepaired ? { upgradedAndRepaired: true as const } : {}) }
}
