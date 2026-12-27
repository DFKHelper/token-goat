/** Reads the change a commit makes to package-lock.json the way a reviewer needs it read, and judges it. `diffLocks` is the structural diff (packages added, removed, moved to another version, reclassified between optional, dev and peer, newly carrying an install script); `auditLockChange` adds the checks that a green suite cannot make: every package that arrived or moved must have been published before the cooldown window in `.github/dependabot.yml` closed, its integrity must be the one the registry serves for that exact version, and the resulting lock must agree with itself (`scripts/lock-consistency.mjs`). The registry is injected as `lookup(name, version) -> { publishedAt, integrity }`, so tests run with no network; `scripts/refresh-dependabot-lock.mjs --audit-commit` supplies `npm view`. A package the lookup cannot answer for is a violation, never a pass. */
import { checkLockConsistency, formatProblem } from './lock-consistency.mjs'
import { bareLinuxPackages, inPool } from './lock-libc.mjs'

const FLAGS = ['optional', 'dev', 'peer', 'devOptional']
const DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']
const DAY_MS = 24 * 60 * 60 * 1000
const REVIEW_MIN_AGE_MS = 2 * DAY_MS
const ADVISORY_ID = /\b(?:GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}|CVE-\d{4}-\d{4,})\b/i

/** The first `body` line that names `name` and a GHSA or CVE id: the review waiving its cooldown. */
function advisoryReviewLine(body, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const named = new RegExp(`(?<![\\w@./-])${escaped}(?![\\w-]|\\.[\\w-])`)
  return body.split('\n').find((line) => ADVISORY_ID.test(line) && named.test(line))?.trim() ?? null
}

/** The registry name a lock path installs: the segment after the last node_modules/, or the `name` an aliased entry records. */
export function packageName(lockPath, entry) {
  if (typeof entry?.name === 'string') return entry.name
  const cut = lockPath.lastIndexOf('node_modules/')
  return cut < 0 ? lockPath : lockPath.slice(cut + 'node_modules/'.length)
}

/** Dependabot's known defect: a package the root declares under optionalDependencies reappears under dependencies, which turns an optional install into a required one. */
function rootReclassifications(oldRoot, newRoot) {
  const moved = []
  for (const name of Object.keys(oldRoot?.optionalDependencies ?? {})) {
    if (newRoot?.dependencies?.[name] !== undefined) moved.push({ name, from: 'optionalDependencies', to: 'dependencies' })
  }
  return moved
}

export function diffLocks(oldLock, newLock) {
  const before = oldLock?.packages ?? {}
  const after = newLock?.packages ?? {}
  const diff = { added: [], removed: [], changed: [], flagChanges: [], dependencyChanges: [], newInstallScripts: [], libcChanges: [], rootReclassified: rootReclassifications(before[''], after['']) }
  for (const [lockPath, entry] of Object.entries(after)) {
    if (lockPath === '') continue
    const old = before[lockPath]
    if (!old) {
      diff.added.push({ path: lockPath, name: packageName(lockPath, entry), version: entry.version })
      if (entry.hasInstallScript) diff.newInstallScripts.push(lockPath)
      continue
    }
    if (old.version !== entry.version || old.integrity !== entry.integrity) {
      diff.changed.push({ path: lockPath, name: packageName(lockPath, entry), from: old.version, to: entry.version, integrityChanged: old.integrity !== entry.integrity })
    }
    for (const flag of FLAGS) {
      const was = old[flag] === true
      const now = entry[flag] === true
      if (was !== now) diff.flagChanges.push({ path: lockPath, flag, from: was, to: now })
    }
    for (const field of DEPENDENCY_FIELDS) {
      const was = old[field] ?? {}
      const now = entry[field] ?? {}
      for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
        if (was[name] !== now[name]) diff.dependencyChanges.push({ path: lockPath, field, name, from: was[name] ?? null, to: now[name] ?? null })
      }
    }
    if (entry.hasInstallScript && !old.hasInstallScript) diff.newInstallScripts.push(lockPath)
    const libcBefore = Array.isArray(old.libc) && old.libc.length > 0 ? old.libc : null
    const libcAfter = Array.isArray(entry.libc) && entry.libc.length > 0 ? entry.libc : null
    if (JSON.stringify(libcBefore) !== JSON.stringify(libcAfter)) {
      diff.libcChanges.push({ path: lockPath, name: packageName(lockPath, entry), version: entry.version, from: libcBefore, to: libcAfter })
    }
  }
  for (const [lockPath, old] of Object.entries(before)) {
    if (lockPath !== '' && !after[lockPath]) diff.removed.push({ path: lockPath, name: packageName(lockPath, old), version: old.version })
  }
  return diff
}

export function formatDiff(diff) {
  const lines = []
  for (const item of diff.added) lines.push(`added    ${item.path} ${item.version}`)
  for (const item of diff.removed) lines.push(`removed  ${item.path} ${item.version}`)
  for (const item of diff.changed) lines.push(`changed  ${item.path} ${item.from} -> ${item.to}${item.integrityChanged ? ' (integrity changed)' : ''}`)
  for (const item of diff.flagChanges) lines.push(`flag     ${item.path} ${item.flag}: ${item.from} -> ${item.to}`)
  for (const item of diff.dependencyChanges) lines.push(`deps     ${item.path} ${item.field} ${item.name}: ${item.from ?? '(none)'} -> ${item.to ?? '(none)'}`)
  for (const item of diff.rootReclassified) lines.push(`root     ${item.name} moved from ${item.from} to ${item.to}`)
  for (const item of diff.newInstallScripts) lines.push(`note     ${item} now has an install script`)
  for (const item of diff.libcChanges) lines.push(`libc     ${item.path} ${item.version}: ${item.from ? JSON.stringify(item.from) : '(none)'} -> ${item.to ? JSON.stringify(item.to) : '(none)'}`)
  return lines
}

/** Cooldown-young arrivals pass only with a `body` review line; returns `{ diff, violations, accepted }`. */
export async function auditLockChange({ oldLock, newLock, overrides, cooldownDays, at, lookup, body = '' }) {
  const diff = diffLocks(oldLock, newLock)
  const violations = []
  const accepted = []

  for (const item of diff.flagChanges) {
    if (item.flag === 'optional' && item.from === true && item.to === false) {
      violations.push({ kind: 'optional-lost', path: item.path, message: `${item.path} was optional and is now required, so an install with --omit=optional grows` })
    }
  }
  for (const item of diff.rootReclassified) {
    violations.push({ kind: 'reclassified', path: '', message: `the root package declares ${item.name} under dependencies now, where it was under optionalDependencies` })
  }
  for (const lockPath of diff.newInstallScripts) {
    violations.push({ kind: 'install-script', path: lockPath, message: `${lockPath} now runs an install script (preinstall, install or postinstall), which executes on every machine that installs it` })
  }
  for (const item of diff.changed) {
    if (item.integrityChanged && item.from === item.to) {
      violations.push({ kind: 'integrity-same-version', path: item.path, message: `${item.path} ${item.to} has a different integrity than the same version had before` })
    }
  }

  const bare = new Set(bareLinuxPackages(newLock))
  const arrivals = [...diff.added, ...diff.changed.filter((item) => item.from !== item.to).map((item) => ({ path: item.path, name: item.name, version: item.to }))]
  const cache = new Map()
  const cutoff = at.getTime() - cooldownDays * DAY_MS
  await inPool(arrivals, 6, async (arrival) => {
    const entry = newLock.packages[arrival.path]
    if (entry.link === true || (typeof entry.resolved === 'string' && entry.resolved.startsWith('file:'))) return
    if (typeof entry.resolved !== 'string' || !/^https?:/.test(entry.resolved)) {
      violations.push({ kind: 'no-registry-address', path: arrival.path, message: `${arrival.name}@${arrival.version} has no registry address in the lock (resolved: ${JSON.stringify(entry.resolved ?? null)}), so its publish time and integrity cannot be checked` })
      return
    }
    const key = `${arrival.name}@${arrival.version}`
    if (!cache.has(key)) {
      cache.set(key, Promise.resolve().then(() => lookup(arrival.name, arrival.version)).then((info) => ({ info }), (error) => ({ error })))
    }
    const outcome = await cache.get(key)
    if (outcome.error || !outcome.info) {
      violations.push({ kind: 'lookup', path: arrival.path, message: `${key} could not be checked against the registry (${outcome.error?.message ?? 'no answer'})` })
      return
    }
    const { publishedAt, integrity, libc } = outcome.info
    if (bare.has(arrival.path) && Array.isArray(libc) && libc.length > 0) {
      violations.push({ kind: 'libc-missing', path: arrival.path, message: `${key} has no libc in the lock, but the registry declares libc ${JSON.stringify(libc)} for it` })
    }
    const published = Date.parse(publishedAt ?? '')
    if (Number.isNaN(published)) {
      violations.push({ kind: 'lookup', path: arrival.path, message: `${key} has no publish time in the registry's answer, so the cooldown cannot be checked` })
    } else if (published > cutoff) {
      const review = advisoryReviewLine(body, arrival.name)
      if (review !== null && published <= at.getTime() - REVIEW_MIN_AGE_MS) {
        accepted.push({ key, publishedAt, line: review })
      } else {
        violations.push({ kind: 'cooldown', path: arrival.path, message: `${key} was published ${publishedAt}, inside the ${cooldownDays}-day cooldown before ${at.toISOString()}` })
      }
    }
    if (integrity !== entry.integrity) {
      violations.push({ kind: 'integrity', path: arrival.path, message: `${key} has integrity ${entry.integrity} in the lock but the registry serves ${integrity}` })
    }
  })

  const arrivalPaths = new Set(arrivals.map((arrival) => arrival.path))
  const stripped = diff.libcChanges.filter((item) => item.from && !item.to && !arrivalPaths.has(item.path))
  await inPool(stripped, 6, async (item) => {
    const key = `${item.name}@${item.version}`
    if (!cache.has(key)) {
      cache.set(key, Promise.resolve().then(() => lookup(item.name, item.version)).then((info) => ({ info }), (error) => ({ error })))
    }
    const outcome = await cache.get(key)
    if (outcome.error || !outcome.info) {
      violations.push({ kind: 'lookup', path: item.path, message: `${key} lost its libc ${JSON.stringify(item.from)} and could not be checked against the registry (${outcome.error?.message ?? 'no answer'})` })
    } else if (Array.isArray(outcome.info.libc) && outcome.info.libc.length > 0) {
      violations.push({ kind: 'libc-missing', path: item.path, message: `${key} lost its libc ${JSON.stringify(item.from)} in this change, but the registry declares libc ${JSON.stringify(outcome.info.libc)} for it` })
    }
  })

  for (const problem of checkLockConsistency(newLock, { overrides })) {
    violations.push({ kind: 'inconsistent', path: problem.dependent, message: formatProblem(problem) })
  }
  return { diff, violations, accepted }
}

/** Reads `npm view <name>@<version> dist.integrity time libc --json` output; `tests/lock_audit.test.ts` carries a CAPTURE of it. */
export function parseNpmView(stdout, version) {
  let parsed = JSON.parse(stdout)
  if (Array.isArray(parsed)) parsed = parsed[parsed.length - 1]
  return { integrity: parsed?.['dist.integrity'] ?? null, publishedAt: parsed?.time?.[version] ?? null, libc: Array.isArray(parsed?.libc) ? parsed.libc : null }
}
