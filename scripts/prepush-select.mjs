#!/usr/bin/env node
// Chooses which test files a pre-push suite leg runs, within a time budget; an optional last argument names a list of files already green on this tree, which the selection leaves out and does not charge. The pushed range (remote sha..local sha of each ref line git gives a pre-push hook) is turned into test files in priority order: every guard test and the built-bundle matrix when src changed (never cut), then the test files added in the range, then the files that failed last time (each cheapest first; both may go 25% past the budget, and a file that does not fit is skipped while the rest are still tried), then the changed test files (each cheapest first, cut to what is left of the budget), then the tests that import a changed module, nearest first (scripts/prepush-graph.mjs), then the tests the import graph cannot see: those naming a changed path as text, and when src changed those reading src as text and those spawning the built bundle (scripts/prepush-readers.mjs). Those tests are added while the estimated wall time stays within the leg's budget (scripts/prepush-budget.mjs, costs from the duration table next to the failure record); every one not added is deferred to CI, which runs the full suite, and is listed. A documentation-only push runs the guards and the tests naming the document. A new ref is diffed from its merge base with origin/main. A ref whose commit is already in a remote-tracking ref of every remote (a tag of a pushed commit) adds no test files. Any doubt (no ref lines, a deleted ref, a ref that is not the checked-out commit, a new ref with no merge base, a range git cannot list, more than 200 paths, a pre-push hook file, test setup, a changed path outside src, tests and documentation, an unreadable import graph or failure record) keeps the never-cut classes plus the bundle matrix and spends the rest of the budget on the remaining tests, importers first, then text readers, then the cheapest; the cut files are deferred to CI and listed. Only PREPUSH_FULL=1 or a test tree that cannot be listed means the full leg. Usage: node scripts/prepush-select.mjs ROOT LEG HEAD_SHA PUSH_FILE STORE [DEFER_FILE]. Prints `FULL<TAB>reason` or `FOCUS<TAB>note` and then one repo-relative test path per line; DEFER_FILE receives the deferred-to-CI report. Built-in modules only.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { isMainModule } from './is-main-module.mjs'
import { hasUnparsedFailure, readFailure } from './prepush-failed.mjs'
import { coldCostMs, costFn, FIXED_OVERHEAD_S, fillBudget, fillSkipping, legBudget, legDeadline, NEVER_CUT_OVERRUN, workersFor, workSeconds } from './prepush-budget.mjs'
import { compareCodeUnits, GIT_TIMEOUT_MS, importReach } from './prepush-graph.mjs'
import { readerTiersForRepo } from './prepush-readers.mjs'
import { durationsPath, readDurations } from './test-durations.mjs'

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const ZERO_SHA = /^0+$/
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
// TypeScript and JavaScript modules under src/ and tests/: the only paths the import graph (scripts/prepush-graph.mjs) follows an edge from.
const MODULE_PATH = /^(?:src|tests)\/.+\.(?:ts|mts|cts|js|mjs|cjs)$/
const NOT_FOLLOWED = /^tests\/(?:setup|fixtures)\//
// A documentation path: a markdown file anywhere or anything under docs/, except in the directories the product, the build, the tests or the hooks read, which stay full.
const DOC_PATH = /^(?:docs\/|.+\.md$)/i
const NOT_DOC = /^(?:src|tests|scripts|\.github|node_modules)\//
// Anything under .lefthook-scripts: the hook decides what runs, so a focused leg cannot vouch for a change to it, and a change runs the full leg.
const HOOK_SCRIPT = /^\.lefthook-scripts\//
// Past this many changed paths the reader scan (one alternation over every path, run over every test text) costs minutes, so the leg runs in full.
const MAX_CHANGED_PATHS = 200

/** @template T @param {() => T} fn a read of the selection's input @returns {T | null} fn's value, or null when fn throws; decideSelection maps null to the full leg, so a failed read never selects nothing */
export function orNull(fn) {
  try {
    return fn()
  } catch {
    return null
  }
}

/** @param {(modules: string[]) => {tests: Map<string, number>, setups: string[]}} read one read of the import graph for the changed modules, throws when it cannot be read @returns {{importers: (modules: string[]) => Map<string, number> | null, setups: (modules: string[]) => string[] | null}} both seams share one memo per modules key, and each is null when the read throws */
export function importSeams(read) {
  const memo = new Map()
  const reachFor = (modules) => {
    const key = modules.join('\0')
    if (!memo.has(key)) memo.set(key, orNull(() => read(modules)))
    return memo.get(key)
  }
  return {
    importers: (modules) => reachFor(modules)?.tests ?? null,
    setups: (modules) => reachFor(modules)?.setups ?? null,
  }
}

/** @param {string} text the pre-push stdin: `<local ref> <local sha> <remote ref> <remote sha>` per line, per githooks(5) @returns {{refs: {lref: string, lsha: string, rref: string, rsha: string}[], bad: string | null}} bad names the first line that is not four fields with two well-formed shas */
export function parsePushRefs(text) {
  const refs = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const f = line.trim().split(/\s+/)
    if (f.length !== 4 || !SHA.test(f[1]) || !SHA.test(f[3])) return { refs: [], bad: line.trim() }
    refs.push({ lref: f[0], lsha: f[1], rref: f[2], rsha: f[3] })
  }
  return { refs, bad: null }
}

/** @param {{lref: string, lsha: string, rref: string, rsha: string}} ref a ref that is not a deletion @param {string | null} [base] the merge base of the pushed commit with origin/main, for a ref the remote does not have yet @returns {{from: string, to: string} | {doubt: string}} the plain remote..local range (base..local for a new ref); a new ref with no merge base is a doubt */
export function rangeOf(ref, base = null) {
  if (ZERO_SHA.test(ref.rsha)) return base === null ? { doubt: `new remote ref ${ref.rref} with no merge base on origin/main` } : { from: base, to: ref.lsha }
  return { from: ref.rsha, to: ref.lsha }
}

/** @param {string} status git's one-letter status @param {string} p repo-relative path @returns {{kind: 'test' | 'module' | 'doc' | 'skip'} | {doubt: string}} a doc runs the guards and the tests that name it as text (scripts/prepush-readers.mjs); a path the import graph cannot follow is a doubt, and the selection then spends the budget on the tests most likely to read it */
export function classifyPath(status, p) {
  if (NOT_FOLLOWED.test(p)) return { doubt: `${p} is test setup or a fixture, which the import graph cannot see` }
  if (HOOK_SCRIPT.test(p)) return { doubt: `${p} is a pre-push hook file, which the focused leg cannot verify` }
  if (DOC_PATH.test(p) && !NOT_DOC.test(p)) return { kind: 'doc' }
  if (!MODULE_PATH.test(p)) return { doubt: `${p} is not a src or tests module, so the import graph cannot see what reads it` }
  const isTest = p.startsWith('tests/') && TEST_FILE.test(p)
  if (status === 'D') return isTest ? { kind: 'skip' } : { doubt: `${p} was deleted and its importers cannot be found` }
  return { kind: isTest ? 'test' : 'module' }
}

/** @param {string} out `git diff -z --name-status --no-renames` output @returns {{status: string, path: string}[]} */
export function parseNameStatus(out) {
  const parts = out.split('\0')
  const rows = []
  for (let i = 0; i + 1 < parts.length; i += 2) rows.push({ status: parts[i].slice(0, 1), path: parts[i + 1] })
  return rows
}

/** @param {{ leg: string, headSha: string, pushText: string, env: Record<string, string | undefined>, changed: (from: string, to: string) => {status: string, path: string}[] | null, onRemote: (sha: string) => boolean, mergeBase: (sha: string) => string | null, failed: () => string[], unparsedFailure: () => boolean, exists: (rel: string) => boolean, guards: () => string[], matrix: () => string[], allTests: () => string[] | null, readers: (named: string[], srcChanged: boolean) => string[][] | null, importers: (modules: string[]) => Map<string, number> | null, setups: (modules: string[]) => string[] | null, durations: () => Record<string, number>, workers: number, reused?: () => string[], }} io every outside fact comes in through here, so the decision is a pure function; reused names the test files already green on this exact tree, which the leg does not run and the budget is not charged for; onRemote is true only when the commit is positively known to be in a remote-tracking ref @returns {{full: true, why: string} | {full: false, files: string[], note: string, deferred: string[], deferredReport: string, doubts: string[]}} files are test files; full is only PREPUSH_FULL=1, or a test tree, the guard list or the bundle matrix that cannot be listed. Every other doubt (unreadable ref lines, unknown range, a path the import graph cannot see, an unreadable failure record) keeps the never-cut classes (guards, the bundle matrix, and the added and failed-before tests up to NEVER_CUT_OVERRUN times the budget) and fills the budget with the remaining tests, importers first, then text readers, then the cheapest; deferredReport lists what the budget cut, empty when it cut nothing */
export function decideSelection(io) {
  const { leg } = io
  if (io.env['PREPUSH_FULL'] === '1' || io.env['TG_PREPUSH_FULL'] === '1') return { full: true, why: 'PREPUSH_FULL=1' }
  const doubts = []
  // A file green on this exact tree is neither run nor charged to the budget; every other file keeps its place and its cost.
  const reused = new Set(io.reused?.() ?? [])
  const leaves = (rel) => !reused.has(rel) && io.exists(rel)
  const parsed = parsePushRefs(io.pushText)
  if (parsed.bad !== null) doubts.push(`unreadable pushed ref line "${parsed.bad}"`)
  else if (parsed.refs.length === 0) doubts.push('no pushed ref lines on stdin, so the range is unknown')
  if (io.unparsedFailure()) doubts.push(`the last red ${leg} run named no failing test file`)
  const changedRows = new Map()
  let newCommits = false
  for (const ref of parsed.refs) {
    if (ZERO_SHA.test(ref.lsha)) {
      doubts.push(`deletion of ${ref.rref}`)
      continue
    }
    // A ref whose commit the remote already has brings nothing new to test; only a positive answer counts, so an unreadable remote-tracking ref falls through to the diff.
    if (io.onRemote?.(ref.lsha) === true) continue
    newCommits = true
    if (ref.lsha !== io.headSha) doubts.push(`${ref.lref} (${ref.lsha.slice(0, 9)}) is not the checked-out commit ${io.headSha.slice(0, 9)}, so the tests run on the checked-out tree`)
    const range = rangeOf(ref, ZERO_SHA.test(ref.rsha) ? io.mergeBase(ref.lsha) : null)
    if ('doubt' in range) {
      doubts.push(range.doubt)
      continue
    }
    const rows = io.changed(range.from, range.to)
    if (rows === null) {
      doubts.push(`git could not list ${range.from.slice(0, 9)}..${range.to.slice(0, 9)}`)
      continue
    }
    for (const row of rows) changedRows.set(row.path, row)
  }
  if (newCommits && changedRows.size === 0 && doubts.length === 0) doubts.push('the pushed range changes no file')
  const tooMany = changedRows.size > MAX_CHANGED_PATHS
  if (tooMany) doubts.push(`the pushed range changes ${changedRows.size} paths, more than the ${MAX_CHANGED_PATHS} a focused leg reads`)
  const changedTests = []
  const addedTests = []
  const modules = []
  const docs = []
  // Changed paths the import graph cannot follow: the tests naming them as text are still found.
  const unfollowed = []
  let srcChanged = false
  for (const { status, path: p } of changedRows.values()) {
    const c = classifyPath(status, p)
    if (p.startsWith('src/')) srcChanged = true
    if ('doubt' in c) {
      doubts.push(c.doubt)
      unfollowed.push(p)
      continue
    }
    if (c.kind === 'doc') {
      docs.push(p)
      continue
    }
    if (c.kind === 'skip' || !io.exists(p)) continue
    if (c.kind === 'test') {
      if (!reused.has(p)) {
        changedTests.push(p)
        if (status === 'A') addedTests.push(p)
      }
    }
    else modules.push(p)
  }
  // The test tree is listed once, and first: a doubt with no listable test tree keeps its combined reason, whatever the guard or matrix listings say.
  let listedOnce = false
  let testTree = null
  const listedTests = () => {
    if (!listedOnce) {
      testTree = io.allTests?.() ?? null
      listedOnce = true
    }
    return testTree
  }
  if (doubts.length > 0 && (listedTests()?.length ?? 0) === 0) return { full: true, why: `${doubts[0]}, and the test files could not be listed to choose among them` }
  const guards = io.guards()
  // An empty guard list is a listing that failed: the guards are never cut, so without them the leg cannot be bounded.
  if (guards.length === 0) return { full: true, why: 'the guard tests under tests/guards could not be listed' }
  let matrix = []
  // A doubt can reach src, so it carries the built-bundle matrix too.
  if (srcChanged || doubts.length > 0) {
    matrix = io.matrix()
    if (matrix.length === 0) return { full: true, why: 'the built-bundle matrix tests could not be listed' }
  }
  let distances = new Map()
  if (modules.length > 0) {
    const found = io.importers(modules)
    const setups = found === null ? null : io.setups(modules)
    if (found === null || setups === null) doubts.push('the import graph of src and tests could not be read')
    else {
      distances = found
      if (setups.length > 0) doubts.push(`${setups[0]} is test setup, which runs before every test`)
    }
  }
  // The tests the import graph cannot see: they name a changed path as text, or (src changed) read src as text or spawn the built bundle.
  let readerTiers = []
  if (!tooMany && (modules.length > 0 || docs.length > 0 || unfollowed.length > 0 || srcChanged)) {
    const found = io.readers([...modules, ...docs, ...unfollowed], srcChanged)
    if (found === null) doubts.push('the test files could not be scanned for readers of the changed files')
    else readerTiers = found
  }
  const failed = io.failed().filter((f) => leaves(f))
  // The floor that is never cut: every guard, and the matrix when src changed or a doubt could reach it.
  const fixed = [...new Set([...guards, ...matrix])].filter((f) => !reused.has(f))
  const durations = io.durations()
  const cost = costFn(durations)
  const timed = Object.keys(durations).length
  const costSource = timed === 0 ? `no duration table, every file costed at the default ${Math.round(coldCostMs(durations) / 1000)} s` : `${timed} timed files, untimed files costed at their mean ${Math.round(coldCostMs(durations) / 1000)} s`
  const byCost = (a, b) => cost(a) - cost(b) || compareCodeUnits(a, b)
  const floor = new Set(fixed)
  // Added tests first, then failed-before ones not among them; cheapest first in each group.
  const addedCut = [...new Set(addedTests)].filter((f) => !floor.has(f)).sort(byCost)
  const neverCut = [...addedCut, ...[...new Set(failed)].filter((f) => !floor.has(f) && !addedCut.includes(f)).sort(byCost)]
  const neverSet = new Set(neverCut)
  const changedLead = [...new Set(changedTests)].filter((f) => !floor.has(f) && !neverSet.has(f)).sort(byCost)
  const taken = new Set([...fixed, ...neverCut, ...changedLead])
  const importerOrder = [...distances]
    .filter(([f]) => !taken.has(f) && leaves(f))
    .sort((a, b) => a[1] - b[1] || byCost(a[0], b[0]))
    .map(([f]) => f)
  // After the import tiers, each reader tier in turn; a file already placed higher is not placed again, and every file placed is either kept or listed as deferred.
  const placed = new Set([...taken, ...importerOrder])
  const readerOrder = []
  for (const tier of readerTiers) {
    for (const f of tier.filter((t) => !placed.has(t) && leaves(t)).sort(byCost)) {
      placed.add(f)
      readerOrder.push(f)
    }
  }
  // A doubt spends the rest of the budget on every other test, cheapest first, so the most files run for the time.
  let restOrder = []
  if (doubts.length > 0) {
    const all = listedTests()
    if (all === null || all.length === 0) return { full: true, why: `${doubts[0]}, and the test files could not be listed to choose among them` }
    restOrder = all.filter((f) => !placed.has(f) && leaves(f)).sort(byCost)
  }
  const budget = legBudget(leg, io.env)
  const never = fillSkipping({ fixed, ordered: neverCut, cost, workers: io.workers, budgetS: budget.seconds * NEVER_CUT_OVERRUN })
  const fit = fillBudget({ fixed: [...fixed, ...never.kept], ordered: [...changedLead, ...importerOrder, ...readerOrder, ...restOrder], cost, workers: io.workers, budgetS: budget.seconds })
  const deferred = [...never.deferred, ...fit.deferred]
  const restSet = new Set(restOrder)
  const keptRest = fit.kept.filter((f) => restSet.has(f)).length
  const keptReaders = fit.kept.filter((f) => !distances.has(f) && !restSet.has(f) && !taken.has(f)).length
  const keptLead = fit.kept.filter((f) => taken.has(f)).length
  const direct = fit.kept.filter((f) => !taken.has(f) && distances.get(f) === 1).length
  const files = [...fixed, ...never.kept, ...fit.kept].sort()
  const addedDeferred = addedTests.filter((f) => !files.includes(f)).length
  const deferredReport = deferred.length === 0 ? '' : `deferred to CI: ${deferred.length} files (~${Math.round(never.deferredS + fit.deferredS)} s)\n${deferred.map((f) => `  ${f}`).join('\n')}\n`
  const fixedS = FIXED_OVERHEAD_S + workSeconds(fixed.reduce((sum, f) => sum + cost(f), 0), io.workers)
  const fixedOver = fixedS > budget.seconds ? `; the guards and the matrix alone are estimated at ~${Math.round(fixedS)} s, over the budget` : ''
  const neverOver = never.deferred.length === 0 ? '' : `; the never-cut set (failed before, added tests) exceeded the budget, ${never.deferred.length} of its ${neverCut.length} files deferred`
  const over = fixedOver + neverOver
  const why = new Set(doubts)
  const doubtNote = why.size === 0 ? '' : `; doubt (${why.size}): ${[...why][0]}${why.size > 1 ? ` and ${why.size - 1} more` : ''}, ${keptRest} other tests added cheapest first`
  const noNew = doubts.length === 0 && !newCommits ? '; no pushed ref brings a commit the remote lacks' : ''
  const note = `${leg} leg focused: ${files.length} file(s), estimated ~${Math.round(fit.estimateS)} s of a ${Math.round(budget.seconds)} s budget (${budget.source}); ${failed.length} failed before, ${changedTests.length} changed tests, ${guards.length} guard tests, ${matrix.length} bundle matrix tests, ${direct} direct and ${fit.kept.length - keptLead - direct - keptReaders - keptRest} further importers, ${keptReaders} text or bundle readers; deferred to CI: ${deferred.length} files; added tests: ${addedTests.length} (${addedDeferred} deferred); costs: ${costSource}${over}${doubtNote}${noNew}; set PREPUSH_FULL=1 for the full leg`
  const deadline = legDeadline(leg, io.env, (io.now ?? Date.now)())
  return { full: false, files, note, deferred, deferredReport, doubts: [...why], floor: fixed, fill: [...never.kept, ...fit.kept], deadlineAtMs: deadline.atMs }
}

/** @param {{ fill: string[], deadlineAtMs: number }} selection a focused selection @returns {string} the plan the leg script reads: the deadline (epoch ms) on the first line, then the fill files in priority order; every focus file not listed is the floor, which runs first and is never cut */
export function planText({ fill, deadlineAtMs }) {
  return `${deadlineAtMs}\n${fill.map((f) => `${f}\n`).join('')}`
}

/** @param {string} root @param {string} sub directory under root @param {(name: string) => boolean} keep @returns {string[]} repo-relative test files tracked in or below sub, listed with `git ls-files` so nothing walks the disk; a git call that fails or times out throws, and the leg runs in full */
function listTests(root, sub, keep) {
  const listed = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z', '--', sub], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' }).split('\0')
  return listed.filter((p) => p !== '' && TEST_FILE.test(p) && keep(p)).sort()
}

/** @param {(...args: string[]) => string} git @param {string} sha the pushed object, a commit or a tag @param {string} [pushed] the remote name git gives the hook, empty when unknown @returns {boolean} true only when sha's commit equals or is an ancestor of a remote-tracking ref under the pushed remote, or under every configured remote when the name is unknown; a remote with no tracking refs, and anything git cannot answer, is false */
export function onEveryRemote(git, sha, pushed = '') {
  try {
    const commit = git('rev-parse', '--verify', '--quiet', `${sha}^{commit}`).trim()
    const remotes = pushed !== '' ? [pushed] : git('remote').split(/\r?\n/).filter((r) => r !== '')
    if (!SHA.test(commit) || remotes.length === 0) return false
    return remotes.every((r) => git('for-each-ref', '--contains', commit, '--format=%(refname)', '--count=1', `refs/remotes/${r}/`).trim() !== '')
  } catch {
    return false
  }
}

function main() {
  const [root, leg, headSha, pushFile, store, deferFile, pushedRemote = '', planFile = '', reusedFile = ''] = process.argv.slice(2)
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' })
  // One read of the import graph serves both the importer and the setup seams for the same modules.
  const seams = importSeams((modules) => importReach(root, modules))
  const result = decideSelection({
    leg,
    headSha,
    pushText: pushFile && existsSync(pushFile) ? readFileSync(pushFile, 'utf8') : '',
    env: process.env,
    changed: (from, to) => orNull(() => {
      git('cat-file', '-e', `${from}^{commit}`)
      return parseNameStatus(git('diff', '-z', '--name-status', '--no-renames', from, to))
    }),
    failed: () => (store ? readFailure(store, leg)?.files ?? [] : []),
    unparsedFailure: () => (store ? hasUnparsedFailure(store, leg) : false),
    exists: (rel) => existsSync(path.join(root, rel)),
    guards: () => orNull(() => listTests(root, 'tests/guards', () => true)) ?? [],
    matrix: () => orNull(() => readdirSync(path.join(root, 'tests')).filter((n) => n.startsWith('command_matrix_e2e') && TEST_FILE.test(n)).map((n) => `tests/${n}`).sort()) ?? [],
    onRemote: (sha) => onEveryRemote(git, sha, pushedRemote),
    allTests: () => orNull(() => listTests(root, 'tests', () => true)),
    mergeBase: (sha) => orNull(() => {
      const base = git('merge-base', sha, 'origin/main').trim()
      return SHA.test(base) ? base : null
    }),
    readers: (named, srcChanged) => orNull(() => readerTiersForRepo(root, named, srcChanged)),
    importers: seams.importers,
    setups: seams.setups,
    durations: () => (store ? readDurations(durationsPath(store), leg) : {}),
    workers: workersFor(process.env, process.platform),
    reused: () => (reusedFile && existsSync(reusedFile) ? readFileSync(reusedFile, 'utf8').split(/\r?\n/).filter((f) => f !== '') : []),
  })
  if (!result.full && deferFile) writeFileSync(deferFile, result.deferredReport)
  if (!result.full && planFile) writeFileSync(planFile, planText(result))
  process.stdout.write(result.full ? `FULL\t${leg} leg full: ${result.why}\n` : `FOCUS\t${result.note}\n${result.files.join('\n')}\n`)
}

if (isMainModule(import.meta.url)) {
  try {
    main()
  } catch (e) {
    process.stdout.write(`FULL\tselection failed: ${e instanceof Error ? e.message : String(e)}\n`)
  }
}
