/** Upgrade command for token-goat. Checks npm registry for updates, runs npm install -g token-goat@latest, and re-syncs hooks and bridge configurations by running the newly installed `token-goat install`. */

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as https from 'node:https'
import { createRequire } from 'node:module'
import { VERSION } from './version.js'
import { loadConfig } from './config.js'
import { displaySafeJson } from './paths.js'
import { formatCommandError, writeCommandFailure } from './command_error.js'
import { dataDir, runningPackageRoot } from './constants.js'
import { hookPointerPath } from './hook_pointer.js'
import { ensureDirSync } from './util.js'
import { fencedCommand } from './hint_suggestion_guard.js'
import { commandForEntry } from './entry_command.js'

const require = createRequire(import.meta.url)

export interface UpgradeOptions {
  check?: boolean
  json?: boolean
}

export interface VersionCheckResult {
  current: string
  latest: string | null
  updateAvailable: boolean
  error?: string | undefined
}

export const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

/** A published version string. The registry's answer reaches the session-start context and the terminal, so anything else is dropped rather than shown. */
const SEMVER = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/

export interface CachedUpdateInfo {
  checkedAt: number
  current: string
  latest: string | null
  updateAvailable: boolean
  error?: string | undefined
}

/** A failed check is retried after an hour rather than a day, so one dropped connection does not hide a release until tomorrow. */
export const FAILED_CHECK_TTL_MS = 60 * 60 * 1000

/** The last check, measured against the version running now rather than the one that wrote it: once an upgrade lands, a cache written before it would otherwise keep announcing the version just installed. */
export function getCachedUpdateStatus(): CachedUpdateInfo | null {
  try {
    const cachePath = path.join(dataDir(), 'update_check.json')
    if (!fs.existsSync(cachePath)) return null
    const raw = fs.readFileSync(cachePath, 'utf8')
    const parsed = JSON.parse(raw) as CachedUpdateInfo
    if (parsed && typeof parsed.checkedAt === 'number') {
      const latest = typeof parsed.latest === 'string' && SEMVER.test(parsed.latest) ? parsed.latest : null
      return { checkedAt: parsed.checkedAt, current: VERSION, latest, updateAvailable: latest !== null && isNewerRelease(latest, VERSION), error: latest === null && typeof parsed.error === 'string' ? parsed.error : undefined }
    }
  } catch {
    // Non-fatal if unreadable or corrupted
  }
  return null
}

export function saveCachedUpdateStatus(info: CachedUpdateInfo): void {
  try {
    const dir = dataDir()
    ensureDirSync(dir)
    const cachePath = path.join(dir, 'update_check.json')
    fs.writeFileSync(cachePath, JSON.stringify(info, null, 2), 'utf8')
  } catch {
    // Non-fatal
  }
}

/** Resolves the active npm registry URL. Honors NPM_CONFIG_REGISTRY, npm_config_registry, and defaults to npmjs.org. */
export function getRegistryUrl(): string {
  const envRegistry = process.env['NPM_CONFIG_REGISTRY'] || process.env['npm_config_registry']
  if (envRegistry && typeof envRegistry === 'string') {
    return envRegistry.endsWith('/') ? envRegistry : `${envRegistry}/`
  }
  return 'https://registry.npmjs.org/'
}

export interface NpmInvocation {
  file: string
  prefix: string[]
}

/** How to run npm without a shell. On Windows npm is `npm.cmd`, a batch file, and Node refuses to spawn one without `shell: true` since the CVE-2024-27980 fix (EINVAL), so there it runs as `node npm-cli.js`: the copy npm names in npm_execpath when it launched us, else the one bundled beside node.exe. Ported from scripts/dependabot-body.mjs::npmCommand. Null when no npm can be found. */
export function npmInvocation(host: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; execPath: string; exists: (p: string) => boolean }): NpmInvocation | null {
  const named = host.env['npm_execpath']
  if (typeof named === 'string' && /(?:^|[\\/])npm-cli\.js$/.test(named) && host.exists(named)) return { file: host.execPath, prefix: [named] }
  if (host.platform !== 'win32') return { file: 'npm', prefix: [] }
  const bundled = path.win32.join(path.win32.dirname(host.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return host.exists(bundled) ? { file: host.execPath, prefix: [bundled] } : null
}

function hostNpm(): NpmInvocation | null {
  return npmInvocation({ platform: process.platform, env: process.env, execPath: process.execPath, exists: (p) => fs.existsSync(p) })
}

export { runningPackageRoot }

/** Whether a package root is a development checkout rather than a published install: the published tarball carries neither `.git` nor the build script. */
export function isDevCheckout(root: string | null): boolean {
  return root !== null && fs.existsSync(path.join(root, '.git')) && fs.existsSync(path.join(root, 'esbuild.config.mjs'))
}

export type UpgradeDecision = 'offline' | 'unreachable' | 'up-to-date' | 'dev-checkout' | 'install'

/** What an upgrade should do with a version check. Installs only when a newer version was actually seen and the running copy is a published install: a failed or offline check is not news of an update, and installing from the registry over a checkout would replace the developer's own build. */
export function upgradeDecision(status: VersionCheckResult, offline: boolean, devCheckout: boolean): UpgradeDecision {
  if (offline) return 'offline'
  if (status.error || !status.latest) return 'unreachable'
  if (!status.updateAvailable) return 'up-to-date'
  if (devCheckout) return 'dev-checkout'
  return 'install'
}

/** upgradeDecision for this process: the offline setting and the running package's location filled in. `upgrade` and `doctor --fix` both decide through here, so the offline gate lives in this module, which owns every request the decision follows from. */
export function currentUpgradeDecision(status: VersionCheckResult): UpgradeDecision {
  return upgradeDecision(status, loadConfig().network.offline, isDevCheckout(runningPackageRoot()))
}

export const DEV_CHECKOUT_ADVICE = `git pull && npm run build && token-goat install --dev`

/** What to tell the user to do about an update, or null when there is nothing to do. Every surface that announces an update (doctor, stats, the session-start reminder) words it through here, so none tells a development checkout to run `upgrade`, which refuses there, and none announces an update while offline, when `upgrade` would make no check. */
export function updateAdvice(decision: UpgradeDecision): string | null {
  if (decision === 'install') return "Run `token-goat upgrade` to update."
  if (decision === 'dev-checkout') return `This token-goat runs from a development checkout. To update it, run: ${DEV_CHECKOUT_ADVICE}`
  return null
}

/** Attempt to query latest published version via `npm view token-goat version`. This delegates directly to npm, inheriting Artifactory authentication tokens, corporate TLS certs (cafile), and proxy settings automatically. */
export function fetchViaNpm(timeoutMs = 2500): string | null {
  const npm = hostNpm()
  if (!npm) return null
  try {
    const res = spawnSync(npm.file, [...npm.prefix, 'view', 'token-goat', 'version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    if (res.status === 0 && res.stdout) {
      const trimmed = res.stdout.trim()
      if (SEMVER.test(trimmed)) {
        return trimmed
      }
    }
  } catch {
    // Fall back to direct HTTP
  }
  return null
}

/** Fetch latest published version via HTTP/HTTPS request to the configured registry. Supports both public npm and corporate Artifactory / Nexus mirrors. */
export async function fetchViaHttp(registryUrl: string, timeoutMs = 3500): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const cleanUrl = registryUrl.endsWith('/') ? registryUrl : `${registryUrl}/`
      const targetUrl = new URL(`token-goat/latest`, cleanUrl)
      const isHttps = targetUrl.protocol === 'https:'
      const getFn = isHttps ? https.get : (require('node:http').get as typeof https.get)

      const req = getFn(
        targetUrl,
        {
          headers: { 'User-Agent': `token-goat/${VERSION} (node/${process.version})` },
          // A fresh connection, never one pooled by the global agent: after npm's blocking spawn the registry may have closed the pooled one, and reusing it fails with ECONNRESET.
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume()
            resolve(null)
            return
          }
          let data = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => {
            data += chunk
            if (data.length > 32768) {
              req.destroy()
              resolve(null)
            }
          })
          // A reply cut inside the body emits 'aborted'/'close' and never 'end', and the destroyed socket never times out.
          res.on('error', () => resolve(null))
          res.on('close', () => {
            if (!res.complete) resolve(null)
          })
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data) as { version?: string; 'dist-tags'?: { latest?: string } }
              const version = parsed.version || parsed['dist-tags']?.latest
              if (version && typeof version === 'string' && SEMVER.test(version)) {
                resolve(version)
              } else {
                resolve(null)
              }
            } catch {
              resolve(null)
            }
          })
        },
      )

      req.on('timeout', () => {
        req.destroy()
        resolve(null)
      })

      req.on('error', () => {
        resolve(null)
      })
    } catch {
      resolve(null)
    }
  })
}

/** Fetch latest published version of token-goat. 1. Checks `npm view token-goat version` (native Artifactory, proxy & auth support) 2. Falls back to direct HTTP/HTTPS request against the configured registry URL */
export async function fetchLatestVersion(timeoutMs = 3500): Promise<string | null> {
  if (loadConfig().network.offline) {
    return null
  }
  const npmVersion = fetchViaNpm(Math.min(timeoutMs, 2500))
  if (npmVersion) {
    return npmVersion
  }
  const registryUrl = getRegistryUrl()
  return fetchViaHttp(registryUrl, timeoutMs)
}

/** Simple semver comparator: returns 1 if a > b, -1 if a < b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split('-')[0]!.split('.').map((x) => parseInt(x, 10) || 0)
  const pb = b.split('-')[0]!.split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const na = pa[i] ?? 0
    const nb = pb[i] ?? 0
    if (na > nb) return 1
    if (na < nb) return -1
  }
  return 0
}

/** True when `latest` is a newer release than `current`: a stable release also beats a prerelease with the same numbers, which compareSemver (read by the host version gate) leaves equal. */
export function isNewerRelease(latest: string, current: string): boolean {
  const order = compareSemver(latest, current)
  return order > 0 || (order === 0 && current.includes('-') && !latest.includes('-'))
}

/** True when `latest` is a later version than `current` by semver precedence: isNewerRelease plus an order among prereleases of the same numbers (identifiers split on dots, numeric ones as numbers, a longer set after its prefix), which the update check keeps leaving equal. */
export function isLaterVersion(latest: string, current: string): boolean {
  if (isNewerRelease(latest, current)) return true
  if (compareSemver(latest, current) !== 0 || !latest.includes('-') || !current.includes('-')) return false
  const a = latest.slice(latest.indexOf('-') + 1).split('.')
  const b = current.slice(current.indexOf('-') + 1).split('.')
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!
    const y = b[i]!
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) > Number(y)
    if (xn !== yn) return yn
    return x > y
  }
  return a.length > b.length
}

export async function checkUpdateStatus(
  timeoutMs = 3500,
  forceFresh = false,
): Promise<VersionCheckResult> {
  if (!forceFresh) {
    const cached = getCachedUpdateStatus()
    if (cached && (Date.now() - cached.checkedAt) < (cached.latest ? UPDATE_CACHE_TTL_MS : FAILED_CHECK_TTL_MS)) {
      return { current: VERSION, latest: cached.latest, updateAvailable: cached.updateAvailable, error: cached.error }
    }
  }

  const latest = await fetchLatestVersion(timeoutMs)
  if (!latest) {
    // Offline made no request, so it is not a failed check: caching it would keep the next online run from checking for an hour.
    if (loadConfig().network.offline) {
      return { current: VERSION, latest: null, updateAvailable: false, error: 'network.offline is set, so no update check was made' }
    }
    const result: VersionCheckResult = {
      current: VERSION,
      latest: null,
      updateAvailable: false,
      error: 'Could not reach npm or internal registry (request failed or timed out)',
    }
    saveCachedUpdateStatus({
      checkedAt: Date.now(),
      current: VERSION,
      latest: null,
      updateAvailable: false,
      error: result.error,
    })
    return result
  }
  const updateAvailable = isNewerRelease(latest, VERSION)
  const result: VersionCheckResult = {
    current: VERSION,
    latest,
    updateAvailable,
  }
  saveCachedUpdateStatus({
    checkedAt: Date.now(),
    current: VERSION,
    latest,
    updateAvailable,
  })
  return result
}

/** An upgrade that installed the package and died before the hook sync leaves the pointer naming the old version; the up-to-date branch finishes it. No pointer, an unreadable one, an equal version or a newer one (another build owns the hooks) starts nothing, and a development checkout names `token-goat install --dev` instead of calling the installer, which refuses it. */
export async function syncHooksIfPointerStale(onSyncHooks?: () => Promise<void>, devCheckout: boolean = isDevCheckout(runningPackageRoot()), running: string = VERSION): Promise<void> {
  if (!onSyncHooks) return
  let pointed: unknown
  try {
    pointed = (JSON.parse(fs.readFileSync(hookPointerPath(), 'utf8')) as { version?: unknown }).version
  } catch {
    return
  }
  if (typeof pointed !== 'string' || pointed === running) return
  if (isLaterVersion(pointed, running)) return
  if (devCheckout) {
    console.log(`The hooks were last synced by v${pointed}; this token-goat runs from a development checkout, so they were left as they are. To sync them for v${VERSION}, run: ${commandForEntry('token-goat install --dev')}`)
    return
  }
  console.log(`The hooks were last synced by v${pointed}; syncing them for v${VERSION}...`)
  try {
    await onSyncHooks()
  } catch (e) {
    console.error(formatCommandError(`syncing hooks failed (${e instanceof Error ? e.message : String(e)}). Run \`${commandForEntry('token-goat install')}\` to finish.`))
    process.exitCode = 1
  }
}

export async function cmdUpgrade(
  opts: UpgradeOptions = {},
  onSyncHooks?: () => Promise<void>,
  onSyncInstalled?: () => Promise<void>,
): Promise<void> {
  const status = await checkUpdateStatus(3500, true)

  if (opts.check) {
    // A check that never learned the latest version is a failure, the same test upgradeDecision applies: the body stays on stdout for --json, the reason goes to stderr otherwise.
    const failure = status.error ?? (status.latest ? undefined : 'could not determine the latest version')
    if (failure !== undefined) {
      writeCommandFailure(opts.json === true, { ...status }, [`${failure}.`, `Current version: v${status.current}`])
      return
    }
    if (opts.json) {
      console.log(displaySafeJson(status, 2))
      return
    }
    if (status.updateAvailable && status.latest) {
      console.log(`Update available: v${status.current} -> v${status.latest}`)
      console.log(`Run \`token-goat upgrade\` to update.`)
    } else {
      console.log(`token-goat is up to date (v${status.current})`)
    }
    return
  }

  const decision = currentUpgradeDecision(status)
  switch (decision) {
    case 'offline':
      console.error(formatCommandError('network.offline is set, so no update check was made and nothing was installed. Unset it (or TOKEN_GOAT_OFFLINE) to upgrade.'))
      process.exitCode = 1
      return
    case 'unreachable':
      console.error(formatCommandError(`${status.error ?? 'could not determine the latest version'}. Nothing was installed.`))
      process.exitCode = 1
      return
    case 'up-to-date':
      console.log(`token-goat is up to date (v${status.current})`)
      await syncHooksIfPointerStale(onSyncInstalled)
      return
    case 'dev-checkout':
      console.log(`Update available: v${status.current} -> v${status.latest}`)
      console.log(`This token-goat runs from a development checkout, so it was not replaced. To update it, run:`)
      console.log(`  ${DEV_CHECKOUT_ADVICE}`)
      return
    case 'install':
      break
  }

  console.log(`Upgrading token-goat v${status.current} -> v${status.latest}...`)
  const outcome = await performUpgrade(onSyncHooks)
  if (!outcome.ok) {
    console.error(formatCommandError(outcome.message))
    process.exitCode = 1
    return
  }
  console.log(upgradeClosingLine(outcome))
}

/** The last line of a finished upgrade: plain success, or the unfinished repair and the command that completes it. */
export function upgradeClosingLine(outcome: { ok: true; repairUnfinished?: true }): string {
  if (outcome.repairUnfinished === true) return `[!] token-goat was updated and the hooks synced, but the repair is not finished. Run \`${commandForEntry('token-goat doctor --repair')}\` to finish.`
  return '[✓] token-goat successfully updated.'
}

export type UpgradeOutcome = { ok: true; repairUnfinished?: true } | { ok: false; message: string; noNpm?: true; refused?: true }

const MANUAL_INSTALL = 'npm install -g token-goat@latest'

/** Whether two package folders are the same place by name: separators and, on Windows, letter case do not tell folders apart. Callers pass real paths, so links are already resolved. */
export function samePackageFolder(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string): string => {
    const flat = platform === 'win32' ? p.replace(/\\/g, '/') : p
    const trimmed = flat.length > 1 ? flat.replace(/\/+$/, '') : flat
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }
  return norm(a) === norm(b)
}

/** The command that upgrades a copy installed by pnpm or bun, read off its folder; null when the path names neither. */
export function owningToolInstall(running: string): string | null {
  const parts = running.split(/[\\/]/).map((part) => part.toLowerCase())
  if (parts.includes('.pnpm') || parts.includes('pnpm')) return 'pnpm add -g token-goat@latest'
  if (parts.includes('.bun')) return 'bun add -g token-goat@latest'
  return null
}

/** The command to reinstall token-goat from this copy's own tool: pnpm's or bun's when its folder shows one, else npm's. Doctor advice names this, so it never recommends the npm install that performUpgrade refuses for a copy npm does not hold. */
export function reinstallCommand(running: string | null = runningPackageRoot()): string {
  return (running === null ? null : owningToolInstall(running)) ?? 'npm install -g token-goat'
}

export type UpgradeTarget = { kind: 'match' } | { kind: 'unknown'; note: string } | { kind: 'mismatch'; message: string }

/** Whether npm's global folder holds the copy that is running, which is the only copy `npm install -g` replaces. Compared by real path, so a linked copy is the same one. When `npm root -g` cannot answer, the answer is unknown and the upgrade goes ahead as it always did. */
export function checkUpgradeTarget(npm: NpmInvocation, running: string | null = runningPackageRoot()): UpgradeTarget {
  if (running === null) return { kind: 'unknown', note: 'token-goat could not tell which folder it is running from, so it could not check that npm installs into it; upgrading anyway.' }
  const res = spawnSync(npm.file, [...npm.prefix, 'root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  const root = res.status === 0 && typeof res.stdout === 'string' ? res.stdout.trim() : ''
  if (!root) return { kind: 'unknown', note: '`npm root -g` did not answer, so token-goat could not check that npm installs into the folder it runs from; upgrading anyway.' }
  let npmCopy: string | null
  try {
    npmCopy = fs.realpathSync(path.join(root, 'token-goat'))
  } catch {
    npmCopy = null
  }
  let runningReal = running
  try {
    runningReal = fs.realpathSync(running)
  } catch {
    // a folder that is gone is compared by the name it was given
  }
  if (npmCopy !== null && samePackageFolder(npmCopy, runningReal)) return { kind: 'match' }
  const command = owningToolInstall(runningReal)
  const held = npmCopy === null ? `npm's global folder (${root}) holds no copy` : `npm's global folder holds a different copy (${npmCopy})`
  return {
    kind: 'mismatch',
    message: `this token-goat runs from ${runningReal}, and ${held}, so an npm global install would update a copy that is not this one and leave this one on the old version. Nothing was stopped or installed. ${command === null ? 'Upgrade it with the tool that installed it.' : `Run ${fencedCommand(command)} instead.`}`,
  }
}

/** Installs token-goat@latest after stopping residents (Windows locks their modules: EPERM); never exits. */
export async function performUpgrade(onSyncHooks?: () => Promise<void>, npm: NpmInvocation | null = hostNpm(), running: string | null = runningPackageRoot()): Promise<UpgradeOutcome> {
  if (!npm) return { ok: false, message: `npm was not found next to this Node.js, so token-goat could not upgrade itself. Run ${fencedCommand(MANUAL_INSTALL)} yourself, then run \`${commandForEntry('token-goat install')}\` to sync the hooks.`, noNpm: true }
  const target = checkUpgradeTarget(npm, running)
  if (target.kind === 'mismatch') return { ok: false, message: target.message, refused: true }
  if (target.kind === 'unknown') console.log(target.note)
  let stoppedPid: number[] = []
  try {
    const { stopWorkerDetailed, workerLeftRunningNote, readPidFile, workerIdentityUnsettled } = await import('./worker_lifecycle.js')
    const { queryServers } = await import('./hook_client.js')
    await queryServers('stop')
    const tracked = readPidFile(dataDir())
    const { stopped, leftRunning } = stopWorkerDetailed()
    if (stopped && tracked !== null) stoppedPid = [tracked]
    if (leftRunning !== null) stoppedPid = [...stoppedPid, leftRunning]
    // The install is what was asked for and the denied worker was already beyond this account's reach, so the upgrade goes on and says what it leaves behind.
    if (leftRunning !== null) console.error(`${workerLeftRunningNote(leftRunning)} The upgrade continues; that worker keeps running the previous version until it is stopped.`)
    // A live pid that proves no lease is neither ended nor named by the stop; it may be a worker, so the user is told which pid and how to stop it.
    const unsettledPid = readPidFile(dataDir())
    if (leftRunning === null && !stopped && unsettledPid !== null && workerIdentityUnsettled()) {
      console.error(`token-goat: the process in the worker pid file (pid ${unsettledPid}) could not be confirmed as this install's worker, so it was not stopped. The upgrade continues; if it is a worker it keeps running the previous version until you run \`token-goat worker stop\`.`)
    }
  } catch {
    // Nothing running, or unreadable state: the install below reports any lock it actually hits.
  }
  try {
    // Whatever the pid file and the hook servers' sockets no longer name is a stray that holds the same native modules open, and nothing else stops it.
    const { retireStrayResidents, describeRetirement, UPGRADE_RESIDENT_KINDS } = await import('./stray_residents.js')
    const { sweepInstallId } = await import('./resident_process.js')
    const { clearInFlightOf, readPidFile } = await import('./worker_lifecycle.js')
    const id = sweepInstallId(dataDir())
    if (id.notice !== null) console.log(id.notice)
    // The pid file's worker stays even with this install id: a denied or unidentified stop left it running.
    const report = await retireStrayResidents({ kinds: UPGRADE_RESIDENT_KINDS, skip: stoppedPid, installId: id.installId, pidFileWorker: () => readPidFile(dataDir()) })
    clearInFlightOf(dataDir(), report.retired)
    const note = describeRetirement(report)
    if (note !== null) console.log(note)
  } catch (error) {
    console.error(`token-goat: the pre-upgrade resident sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    // The process list is best effort: the install below reports any lock a stray still holds.
  }
  const install = spawnSync(npm.file, [...npm.prefix, 'install', '-g', 'token-goat@latest'], { stdio: 'inherit', windowsHide: true })
  // Only now: a hook that saw no marker during the swap could start the old package's worker. A fresh marker would hold the next edit's worker start off for minutes.
  try {
    const { clearWorkerHealthCheckMarker } = await import('./worker_lifecycle.js')
    clearWorkerHealthCheckMarker(dataDir())
  } catch {
    // Best effort: an unreadable folder leaves the throttle, which the next worker start overwrites.
  }
  if (install.status !== 0) {
    const why = install.error ? install.error.message : `exit code ${install.status ?? 'unknown'}`
    return { ok: false, message: `npm install failed (${why}). If npm reported EPERM or EBUSY, another program still has token-goat's files open: close running agent sessions and run ${fencedCommand(MANUAL_INSTALL)}, then run \`${commandForEntry('token-goat install')}\` to sync the hooks.` }
  }
  const globalRoot = npmGlobalRoot(npm)
  await clearOldPackageFolders(globalRoot)
  console.log(`Syncing token-goat hooks and integration manifests...`)
  const launcher = installedLauncher(npm, { globalRoot })
  if (launcher) {
    const sync = spawnSync(process.execPath, [launcher, 'install', '--sync-installed'], { stdio: 'inherit', windowsHide: true })
    // A failed sync does not skip the repair: it still fixes stale shims and strays, and the failure is reported after it.
    const syncFailure = sync.status === 0 ? null : `the new version installed, but \`${commandForEntry('token-goat install')}\` failed (exit code ${sync.status ?? 'unknown'}). Run \`${commandForEntry('token-goat install')}\` to finish.`
    console.log(`Running doctor repairs across configured harnesses and stray processes...`)
    const repair = spawnSync(process.execPath, [launcher, 'doctor', '--repair'], {
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, TG_SKIP_UPGRADE_IN_REPAIR: '1' },
    })
    const repairCode = repair.status ?? 'unknown'
    if (repair.status !== 0) {
      const lead = syncFailure === null ? 'the new version installed and synced hooks' : 'the new version installed, but hooks were not synced'
      console.error(`token-goat: ${lead}, and \`${commandForEntry('token-goat doctor --repair')}\` exited ${repairCode}. Run \`${commandForEntry('token-goat doctor --repair')}\` to finish.`)
    }
    if (syncFailure !== null) return { ok: false, message: repair.status === 0 ? syncFailure : `${syncFailure} \`${commandForEntry('token-goat doctor --repair')}\` also exited ${repairCode}; run it too.` }
    return repair.status === 0 ? { ok: true } : { ok: true, repairUnfinished: true }
  }
  if (!onSyncHooks) return { ok: false, message: `the new version installed, but its hooks were not synced: no installed copy was found to sync them from. Run \`${commandForEntry('token-goat install')}\` to finish.` }
  try {
    await onSyncHooks()
  } catch (e) {
    return { ok: false, message: `the new version installed, but syncing hooks failed (${e instanceof Error ? e.message : String(e)}). Run \`${commandForEntry('token-goat install')}\` to finish.` }
  }
  return { ok: true }
}

/** Removes the `.token-goat-<hash>` folder npm leaves beside the package when an open session locks a file in the old one (it warns and exits 0), and says on stderr what it could not clear; never throws. */
async function clearOldPackageFolders(root: string): Promise<void> {
  try {
    if (!root) return
    const { removePackageLeftovers, stuckLeftoverLine, partialLeftoverLine } = await import('./package_leftovers.js')
    const report = removePackageLeftovers(root)
    for (const dir of report.stuck) console.error(stuckLeftoverLine(dir))
    for (const dir of report.partial) console.error(partialLeftoverLine(dir))
  } catch {
    // Best effort: the leftover is only disk space, and `doctor` reports it.
  }
}

/** The folder `npm install -g` puts packages in, from `npm root -g`; empty when npm cannot say. */
function npmGlobalRoot(npm: NpmInvocation, opts: { timeoutMs?: number } = {}): string {
  // No bound asked for means no `timeout` key at all, not an undefined one.
  const bound = opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs, killSignal: 'SIGKILL' as const }
  const res = spawnSync(npm.file, [...npm.prefix, 'root', '-g'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    ...bound,
  })
  return res.status === 0 && typeof res.stdout === 'string' ? res.stdout.trim() : ''
}

/** The bundle npm just installed, found from `npm root -g`. Null when npm cannot say or the file is not there. Unbounded in time unless a caller passes `timeoutMs`: the install path waits on npm's install above, and a deadline there made a slow PC fall back to the old in-process sync without saying so. */
export function installedLauncher(npm: NpmInvocation, opts: { timeoutMs?: number; globalRoot?: string } = {}): string | null {
  // A caller that already asked npm passes the answer, empty when npm could not say, so npm is asked once.
  const root = opts.globalRoot ?? npmGlobalRoot(npm, opts)
  if (!root) return null
  const launcher = path.join(root, 'token-goat', 'dist', 'token-goat.mjs')
  return fs.existsSync(launcher) ? launcher : null
}
