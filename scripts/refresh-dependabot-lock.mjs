#!/usr/bin/env node
/** Re-resolves `package-lock.json` for the packages a Dependabot pull request names, behind the same cooldown that pull request waited out. Dependabot's own lock file cannot be merged here: it writes a bumped `optionalDependencies` entry into `packages[""].dependencies`, which reclassifies an optional package as required and takes a `--omit=optional` install from two packages to more. Three separate batches have done it, to three different packages, and `tests/guards/dependency_advisory_disclosure.test.ts` fails each one because it measures the tree the lock file resolves against the size SECURITY.md publishes. Reported upstream as dependabot/dependabot-core#16173. Resolving by hand instead works, and has one trap worth automating away: a plain `npm update` reaches for whatever is current, which silently opts out of the `cooldown` in `.github/dependabot.yml`. That cooldown is the supply-chain control that keeps this repository out of the group who install a compromised release before it is yanked, and skipping it once put a package published forty-five minutes earlier into the tree. Dependabot's proposals are older than a hand-resolve for exactly that reason, so newer than the pull request is a warning here. Usage: node scripts/refresh-dependabot-lock.mjs                    resolve the open Dependabot npm PR node scripts/refresh-dependabot-lock.mjs --packages a,b     resolve a named set instead node scripts/refresh-dependabot-lock.mjs --check            report what it would do, change nothing node scripts/refresh-dependabot-lock.mjs --verify           run the disclosure guard against the current lock file */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { load as loadYaml } from 'js-yaml'
import { auditLockChange, formatDiff, parseNpmView } from './lock-audit.mjs'
import { checkLockFiles, formatProblem } from './lock-consistency.mjs'
import { findMissingLibc, restoreLibc } from './lock-libc.mjs'
import { writeFileAtomically } from './atomic-write.mjs'
import { isDependabotPullRequest, isValidPackageName, lockFilesBeyondRoot, npmCommand, packageNamesFromBody, summarizeGuardFailure } from './dependabot-body.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function fail(message) {
  process.stderr.write(`refresh-dependabot-lock: ${message}\n`)
  process.exit(1)
}

const GIT_TIMEOUT_MS = 120000
const TOOL_TIMEOUT_MS = 300000

function run(file, args, options = {}) {
  const timeout = file === 'git' ? GIT_TIMEOUT_MS : TOOL_TIMEOUT_MS
  try {
    return execFileSync(file, args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout, ...options, killSignal: 'SIGKILL' })
  } catch (error) {
    if (error.code === 'ETIMEDOUT') fail(`${file} ${args[0]} timed out after ${timeout / 1000} s`)
    throw error
  }
}

/** The npm ecosystem's own cooldown, read rather than hardcoded, so changing the policy in one place changes it here too. */
function cooldownDays() {
  const config = loadYaml(fs.readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8'))
  const npm = (config?.updates ?? []).find((entry) => entry['package-ecosystem'] === 'npm')
  const days = npm?.cooldown?.['default-days']
  if (typeof days !== 'number') fail('no npm cooldown.default-days in .github/dependabot.yml; refusing to guess a supply-chain window')
  return days
}

/** Dates only, because that is the granularity `npm update --before` accepts, and a whole extra day of cooldown is the safe rounding. */
function cutoffDate(days) {
  const now = new Date()
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days))
  return cutoff.toISOString().slice(0, 10)
}

/** The pull request body lists one markdown table row per package, which is the only place the batch's membership is written down. Which pull request counts as Dependabot's is an identity question, and a branch name is not an identity. This repository is public, so anyone may open a pull request from a fork on a branch called `dependabot/npm_and_yarn/anything` and write whatever table they like in the body; if theirs is the only open one matching, this script would read it as Dependabot's. So the author has to be the Dependabot app and the branch has to live in this repository rather than a fork. `--limit` is explicit because `gh pr list` stops at thirty by default, and the real batch sitting on page two would read here as no batch at all. */
function packagesFromOpenPullRequest() {
  let listing
  try {
    listing = run('gh', ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,title,headRefName,author,isCrossRepository'])
  } catch {
    fail('could not reach `gh`; pass --packages instead')
  }
  const candidates = JSON.parse(listing).filter(isDependabotPullRequest)
  if (candidates.length === 0) fail('no open Dependabot npm pull request; pass --packages to resolve a set by hand')
  if (candidates.length > 1) fail(`several open Dependabot npm pull requests (${candidates.map((pr) => `#${pr.number}`).join(', ')}); pass --packages`)
  const pr = candidates[0]
  const view = JSON.parse(run('gh', ['pr', 'view', String(pr.number), '--json', 'body,files']))
  const body = view.body ?? ''
  const elsewhere = lockFilesBeyondRoot(view.files)
  if (elsewhere.length > 0) fail(`#${pr.number} changes ${elsewhere.join(', ')}, which this script does not refresh (it updates the root package-lock.json only); refresh that lock by hand, then close the pull request`)
  const names = packageNamesFromBody(body)
  if (names.length === 0) fail(`#${pr.number} lists no package rows; pass --packages`)
  return { number: pr.number, names }
}

function lockVersions(names) {
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'))
  const out = new Map()
  for (const name of names) {
    const entry = lock.packages?.[`node_modules/${name}`]
    out.set(name, entry ? { version: entry.version, optional: entry.optional === true } : null)
  }
  return out
}

/** Runs the guard that already owns this question rather than restating it here. A first draft of this script did assert the invariant directly -- every name in `optionalDependencies` must carry `optional: true` in the lock file -- and it was wrong on the very first run, flagging `sharp` and `typescript` on a lock file that was correct: both are declared optional and are also reachable as a required transitive dependency, so npm rightly does not mark them optional. The real invariant is the resolved no-optional tree, which `dependency_advisory_disclosure` measures against the size SECURITY.md publishes, and a second-rate restatement of it is worse than no second witness at all. */
function guardPasses() {
  try {
    run(process.execPath, [path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'tests/guards/dependency_advisory_disclosure.test.ts'], { stdio: ['ignore', 'pipe', 'pipe'] })
    return null
  } catch (error) {
    return summarizeGuardFailure(error)
  }
}

/** The lock file must agree with itself, which the disclosure guard does not measure: it counts what installs, not whether each package's declared dependency versions are the ones that got installed. A lock that fails this is rewritten by the next `npm install`, as b479903b's was. */
function consistencyFailure() {
  const problems = checkLockFiles(repoRoot)
  return problems.length === 0 ? null : problems.map((problem) => `  ${formatProblem(problem)}`).join('\n')
}

const argv = process.argv.slice(2)
const check = argv.includes('--check')

/** The registry's answer for one exact version, through the same shell-free npm the refresh uses. A name or version that is not a plain package name or semver never reaches npm's argument vector. */
function registryLookup(npm) {
  return (name, version) => {
    if (!isValidPackageName(name) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('not a registry package name and version')
    return parseNpmView(run(npm.file, [...npm.prefix, 'view', `${name}@${version}`, 'dist.integrity', 'time', 'libc', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] }), version)
  }
}

/** The registry lookup with npm resolved on first use, so a lock with nothing to ask the registry about runs without finding one. */
function lazyRegistryLookup() {
  let lookup = null
  return (name, version) => {
    if (lookup === null) {
      const npm = npmCommand({ platform: process.platform, env: process.env, execPath: process.execPath, exists: fs.existsSync })
      if (npm === null) throw new Error('cannot find npm-cli.js beside this Node or in npm_execpath')
      lookup = registryLookup(npm)
    }
    return lookup(name, version)
  }
}

/** Parses `git diff --name-status -z` output into the package-lock.json entries it lists, at any depth. */
function changedLocks(output) {
  const fields = output.split('\0').filter((field) => field !== '')
  const locks = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const file = fields[index + 1]
    if (file === 'package-lock.json' || file.endsWith('/package-lock.json')) locks.push({ status: fields[index][0], file })
  }
  return locks
}

/** Audits every changed lock. A young package passes only if one body line names it and a GHSA/CVE id. */
async function auditCommit(revision) {
  if (typeof revision !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z._/~^@-]*$/.test(revision)) fail('--audit-commit needs a commit, such as a sha or HEAD')
  const git = (args) => run('git', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let committedAt
  let body
  let changed
  try {
    git(['rev-parse', '--verify', '--quiet', `${revision}^{commit}`])
    committedAt = new Date(git(['show', '-s', '--format=%cI', revision]).trim())
    body = git(['show', '-s', '--format=%B', revision])
    changed = changedLocks(git(['diff', '--no-renames', '--name-status', '-z', `${revision}^`, revision]))
  } catch (error) {
    fail(`cannot read package-lock.json at ${revision} and its parent (${String(error.stderr ?? error.message).trim()})`)
  }
  const npm = npmCommand({ platform: process.platform, env: process.env, execPath: process.execPath, exists: fs.existsSync })
  if (npm === null) fail('cannot find npm-cli.js beside this Node or in npm_execpath; run this through `npm run deps:refresh`')
  const days = cooldownDays()
  const rootEntry = changed.find((item) => item.file === 'package-lock.json') ?? { status: 'M', file: 'package-lock.json' }
  const targets = [rootEntry, ...changed.filter((item) => item.file !== 'package-lock.json')]
  const violations = []
  for (const { status, file } of targets) {
    if (status === 'D') {
      process.stdout.write(`${revision}: ${file} was deleted, not audited\n`)
      continue
    }
    const dir = file.slice(0, file.length - 'package-lock.json'.length)
    let oldText = null
    let newText
    let manifestText
    try {
      if (status !== 'A') oldText = git(['show', `${revision}^:${file}`])
      newText = git(['show', `${revision}:${file}`])
      manifestText = git(['show', `${revision}:${dir}package.json`])
    } catch (error) {
      fail(`cannot read ${file} at ${revision} and its parent (${String(error.stderr ?? error.message).trim()})`)
    }
    const result = await auditLockChange({ oldLock: oldText === null ? { packages: {} } : JSON.parse(oldText), newLock: JSON.parse(newText), overrides: JSON.parse(manifestText).overrides, cooldownDays: days, at: committedAt, lookup: registryLookup(npm), body })
    const lines = formatDiff(result.diff)
    process.stdout.write(`${revision}: ${lines.length === 0 ? `${file} is unchanged` : `${lines.length} change(s) to ${file}`}, cooldown ${days} days as of ${committedAt.toISOString()}\n${lines.map((line) => `  ${line}\n`).join('')}`)
    for (const item of result.accepted) process.stdout.write(`  review ${item.key} published ${item.publishedAt}, accepted by: ${item.line}\n`)
    for (const violation of result.violations) violations.push(file === 'package-lock.json' ? violation : { ...violation, message: `${file}: ${violation.message}` })
  }
  if (violations.length > 0) {
    fail(`${violations.length} violation(s):\n${violations.map((violation) => `  ${violation.kind}: ${violation.message}`).join('\n')}`)
  }
  process.stdout.write('no violations\n')
  process.exit(0)
}

const auditIndex = argv.indexOf('--audit-commit')
if (auditIndex !== -1) await auditCommit(argv[auditIndex + 1])

// Separated from the resolve so the current lock file can be checked on its own, without waiting for a full suite run.
if (argv.includes('--verify')) {
  const failure = guardPasses()
  if (failure) fail(`the disclosure guard rejects the current lock file:\n${failure}`)
  const inconsistent = consistencyFailure()
  if (inconsistent) fail(`the lock file disagrees with itself:\n${inconsistent}`)
  const bare = await findMissingLibc({ lock: JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8')), lookup: lazyRegistryLookup() })
  if (bare.length > 0) fail(`the lock file has platform packages without the libc their registry manifest declares (npm 11.6.2 drops it; \`npm run deps:refresh\` restores it):\n${bare.map((problem) => `  ${problem.message}`).join('\n')}`)
  process.stdout.write('the disclosure guard accepts the current lock file, every dependency spec in it is met, and no platform package lacks its libc\n')
  process.exit(0)
}

const packagesArg = argv.find((value) => value.startsWith('--packages'))
let names
let pullRequest = null
if (packagesArg) {
  const value = packagesArg.includes('=') ? packagesArg.slice(packagesArg.indexOf('=') + 1) : argv[argv.indexOf(packagesArg) + 1]
  names = String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)
  if (names.length === 0) fail('--packages needs a comma-separated list')
} else {
  const found = packagesFromOpenPullRequest()
  pullRequest = found.number
  names = found.names
}

// Before anything is measured or run, because these names reach `npm update`'s argument list and a pull request body is chosen by whoever opened it. Checked for both sources: an operator typing --packages is trusted, but one code path that validates and one that does not is how the untrusted one eventually gets missed.
const rejected = names.filter((name) => !isValidPackageName(name))
if (rejected.length > 0) {
  fail(`not npm package names, refusing to put them on a command line: ${rejected.map((name) => JSON.stringify(name)).join(', ')}`)
}

const npm = npmCommand({ platform: process.platform, env: process.env, execPath: process.execPath, exists: fs.existsSync })
if (npm === null) fail('cannot find npm-cli.js beside this Node or in npm_execpath; run this through `npm run deps:refresh`')

const days = cooldownDays()
const cutoff = cutoffDate(days)
const before = lockVersions(names)
const lockFile = path.join(repoRoot, 'package-lock.json')
const lockBefore = fs.readFileSync(lockFile, 'utf8')

process.stdout.write(`${pullRequest ? `#${pullRequest}` : 'named set'}: ${names.length} package(s), cooldown ${days} days, resolving as of ${cutoff}\n`)
if (check) {
  for (const name of names) process.stdout.write(`  ${name.padEnd(24)} ${before.get(name)?.version ?? '(absent)'}\n`)
  process.stdout.write('--check: nothing written\n')
  process.exit(0)
}

// npm rewrites package-lock.json as it goes, so a failure here is not a no-op: it leaves a lock file that is neither the old one nor a resolved one, and the guard below never runs to say so. An uncaught throw would print a stack trace that says nothing about the file it just changed.
try {
  // `--` before the operands, so that even a name the check above let through cannot be read as a flag. Belt and braces: the check is the defense, this is what stops a future widening of it from becoming a cooldown bypass again. Lock only: the steps after this read package-lock.json, so node_modules is left as it was.
  run(npm.file, [...npm.prefix, '--package-lock-only', '--ignore-scripts', 'update', `--before=${cutoff}`, '--', ...names], { stdio: ['ignore', 'inherit', 'inherit'] })
} catch (error) {
  fail(`\`npm update\` exited ${error.status ?? 'abnormally'}. package-lock.json may be half-resolved: restore it with \`git checkout -- package-lock.json\` before running anything else.`)
}

// npm 11.6.2 writes the lock without the `libc` of the optional platform packages, so it is put back here rather than by hand: from the lock as it was for an entry that did not move, from the registry manifest for one that did.
const lockAfter = fs.readFileSync(lockFile, 'utf8')
const newLock = JSON.parse(lockAfter)
const libc = await restoreLibc({ oldLock: JSON.parse(lockBefore), newLock, lookup: lazyRegistryLookup() })
if (libc.unresolved.length > 0) {
  fail(`could not restore libc on every platform package, so the lock would be rewritten by the next \`npm install\`:\n${libc.unresolved.map((problem) => `  ${problem.message}`).join('\n')}\nRestore package-lock.json and run again with the registry reachable.`)
}
if (libc.restored.length > 0) {
  const eol = lockAfter.includes('\r\n') ? '\r\n' : '\n'
  writeFileAtomically(lockFile, `${JSON.stringify(newLock, null, 2).replace(/\n/g, eol)}${/\n$/.test(lockAfter) ? eol : ''}`)
  process.stdout.write(`restored libc on ${libc.restored.length} platform package(s) npm had stripped it from\n`)
}

const after = lockVersions(names)
let moved = 0
for (const name of names) {
  const from = before.get(name)
  const to = after.get(name)
  const arrow = from?.version === to?.version ? '=' : '->'
  if (arrow === '->') moved += 1
  process.stdout.write(`  ${name.padEnd(24)} ${from?.version ?? '(absent)'} ${arrow} ${to?.version ?? '(absent)'}${to?.optional ? ' [optional]' : ''}\n`)
}

const failure = guardPasses()
if (failure) {
  fail(`the disclosure guard rejects the resolved lock file, which is the defect this script exists to avoid:\n${failure}\nRestore package-lock.json and investigate before committing.`)
}

const inconsistent = consistencyFailure()
if (inconsistent) {
  fail(`the resolved lock file disagrees with itself, so the next \`npm install\` would rewrite it:\n${inconsistent}\nRestore package-lock.json and investigate before committing.`)
}

process.stdout.write(`${moved} package(s) moved; the disclosure guard accepts the result and every dependency spec in the lock is met. Run \`npm test\` before committing.\n`)
