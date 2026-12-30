/** `token-goat affected` -- which test files a set of changed source files can reach. Walks the project's internal import graph *backwards* from each changed file: a test that imports a module that imports the changed file is affected, transitively, to a depth bound. The intended use is narrowing a CI or pre-commit run to the tests a diff can actually break: git diff --name-only HEAD | token-goat affected --stdin --quiet Distinct from `test-for`, which answers a different question: that one asks which tests reference a file's *symbols* by name, one hop, from the symbol index. This one asks which tests *transitively import* a file, from the import graph. A test that imports a helper that imports the changed module references none of its symbols and is invisible to `test-for`, while a test naming a same-named symbol defined elsewhere is visible to `test-for` and not here. Neither subsumes the other. Every way this command can return fewer files than exist says so, because a short list of affected tests and a complete one look identical, and acting on the short one means shipping an untested change believing it was covered: a seed that is not a tracked file is named rather than dropped, and a depth bound that actually cut the walk short is reported with the number of files still unexplored at the frontier. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { buildImportGraph, formatUntraced } from './import_graph.js'
import { normalizePath, toDisplayPath, displaySafeJson, displaySafeText } from './paths.js'
import { findProject, resolveProjectRoot } from './project.js'
import { compileGuardedRegex } from './regex_guard.js'
import { countNoun, foldPath, isTestFile } from './util.js'
import { emit, emitErr } from './emit.js'
import { formatCommandError } from './command_error.js'
import { echoedValue } from './hint_suggestion_guard.js'

/** Default transitive-import depth. Deep enough for realistic helper chains, bounded so a densely-connected graph cannot walk the entire project and report every test as affected. */
export const DEFAULT_AFFECTED_DEPTH = 5

export interface AffectedOptions {
  /** Changed source files (absolute or relative to `cwd`). */
  files: readonly string[]
  cwd?: string
  /** Max reverse-import hops. Defaults to {@link DEFAULT_AFFECTED_DEPTH}. */
  depth?: number
  /** Regex selecting which reached files count as tests. Defaults to the repo-wide `isTestFile`. */
  filter?: string
  json?: boolean
  /** Print bare paths only, for piping straight into a test runner. */
  quiet?: boolean
}

export interface AffectedResult {
  /** Affected test files, root-relative, sorted. */
  testFiles: string[]
  /** Every file reached by the walk, including non-tests. */
  reachedCount: number
  /** Seeds that are not tracked files, so nothing could be traversed from them. */
  unknownSeeds: string[]
  /** True when the depth bound stopped the walk with files still unexplored. */
  depthLimited: boolean
  /** How many files sat unexplored at the frontier when the depth bound hit. */
  unexploredAtFrontier: number
  depth: number
  /** Present when the project has imports the graph does not trace, so a short list may be missing tests. */
  notTraced?: string
}

/** The one place `--filter` becomes a RegExp. Shared so the check and the use cannot drift apart. */
function guardedFilter(filter: string): RegExp {
  const guarded = compileGuardedRegex(filter)
  if (!guarded.ok) throw new Error(`--filter is not usable as a regular expression: ${guarded.reason}`)
  return guarded.re
}

/** Reverse-BFS the import graph from `opts.files`. Seeds are matched case-folded, since a changed-file list from `git diff` can spell a path differently from the tracked entry on a case-insensitive filesystem, and an unmatched seed would otherwise be silently reported as affecting nothing. */
export function computeAffected(opts: AffectedOptions): AffectedResult {
  return walkAffected(opts).result
}

/** The result plus how many import steps each affected test file sits from a changed file, keyed by the path the result prints. Kept beside the result, never in it, so `--json` stays exactly what it was. */
function walkAffected(opts: AffectedOptions): { result: AffectedResult; hopsByTest: Map<string, number> } {
  const cwd = opts.cwd ?? process.cwd()
  const depth = opts.depth ?? DEFAULT_AFFECTED_DEPTH
  // Scoped to the project root, not cwd, so a tests/ importer is seen from src/ and paths stay stable.
  const root = findProject(cwd)?.root ?? cwd
  // The walk covers the whole repository, so a sibling package's tests are reached; one outside `root` prints as an absolute path, which resolves from any folder.
  const graphRoot = resolveProjectRoot({ project: cwd })
  const importGraph = buildImportGraph(graphRoot)
  const { files, importedBy } = importGraph
  const notTraced = formatUntraced(importGraph.untraced)

  // Both sides go through `normalizePath` before folding. The tracked list comes back in the platform's own separator form (`C:\repo\src\a.ts`) while a resolved seed is normalized to forward slashes with a lowercased drive letter, so folding the raw strings makes every seed on Windows an unknown seed -- a total miss that still exits 0 and prints an empty, plausible "nothing is affected". Normalizing also collapses an 8.3 short-name `%TEMP%` segment, which is the other way the same two spellings of one path fail to meet.
  const trackedByFolded = new Map<string, string>()
  for (const f of files) trackedByFolded.set(foldPath(normalizePath(f)), f)

  const unknownSeeds: string[] = []
  let frontier: string[] = []
  const seen = new Set<string>()
  const hopOf = new Map<string, number>()

  for (const raw of opts.files) {
    const abs = normalizePath(path.resolve(cwd, raw))
    // A name from `git diff --name-only` is relative to the project root, which is not the current folder when run from a subfolder.
    const tracked = trackedByFolded.get(foldPath(abs)) ?? trackedByFolded.get(foldPath(normalizePath(path.resolve(graphRoot, raw)))) ?? trackedByFolded.get(foldPath(normalizePath(path.resolve(root, raw))))
    if (tracked === undefined) {
      unknownSeeds.push(raw)
      continue
    }
    if (seen.has(tracked)) continue
    seen.add(tracked)
    hopOf.set(tracked, 0)
    frontier.push(tracked)
  }

  // The seeds themselves are reached at hop 0: a changed test file is affected by its own change, which is exactly what a caller narrowing a test run wants to hear.
  let hops = 0
  while (frontier.length > 0 && hops < depth) {
    const next: string[] = []
    for (const file of frontier) {
      for (const importer of importedBy.get(file) ?? []) {
        if (seen.has(importer)) continue
        seen.add(importer)
        hopOf.set(importer, hops + 1)
        next.push(importer)
      }
    }
    frontier = next
    hops++
  }

  // `frontier` is non-empty here only when the loop exited on the depth bound with newly discovered files it never expanded. Exiting because nothing new was found leaves it empty, which is a complete walk however many hops it took.
  const depthLimited = frontier.length > 0
  // Deliberately not `compileGrepMatcher`: that helper silently degrades an invalid regex to a substring match, which is right for an interactive `grep` and wrong here. `--filter` decides which tests a CI run executes, so a typo quietly matching a different set than intended is the kind of confident wrong answer this command exists to prevent. runAffected validates the pattern up front and refuses instead. Guarded here and not only in runAffected: computeAffected is exported, so the up-front check there is not on the path of every caller, and a gate that measures one compile while a second compile does the work is the shape this repo keeps shipping. It throws rather than returning a code because a refusal cannot reach it through the CLI -- runAffected has already printed and exited 1 -- so this is the direct-caller backstop, not the user-facing message.
  const matcher = opts.filter === undefined ? null : guardedFilter(opts.filter)
  // Tested against the root-relative path the output prints, so `--filter '^tests/'` matches what the user sees.
  const isAffectedTest = (f: string): boolean => {
    const rel = toDisplayPath(root, f)
    return matcher === null ? isTestFile(rel) : matcher.test(rel)
  }
  const hopsByTest = new Map<string, number>()
  for (const f of [...seen].filter((p) => fs.existsSync(p)).filter(isAffectedTest)) hopsByTest.set(toDisplayPath(root, f), hopOf.get(f) ?? 0)
  const testFiles = [...hopsByTest.keys()].sort()

  return {
    result: {
      testFiles,
      reachedCount: seen.size,
      unknownSeeds,
      depthLimited,
      unexploredAtFrontier: frontier.length,
      depth,
      ...(notTraced !== null ? { notTraced } : {}),
    },
    hopsByTest,
  }
}

/** How many tests the text form lists before it cuts the list and counts the rest. */
export const AFFECTED_TEXT_LIST_LIMIT = 40

/** CLI entrypoint. Returns the process exit code. */
export function runAffected(opts: AffectedOptions): number {
  if (opts.depth !== undefined && opts.depth <= 0) {
    emitErr(formatCommandError(`--depth must be a positive number, got: ${echoedValue(String(opts.depth))}`))
    return 1
  }
  if (opts.files.length === 0) {
    emitErr(formatCommandError('No changed files given. Pass paths as arguments, or pipe them in with --stdin.'))
    return 1
  }
  if (opts.filter !== undefined) {
    const guarded = compileGuardedRegex(opts.filter)
    if (!guarded.ok) {
      emitErr(formatCommandError(`--filter is not usable as a regular expression: ${guarded.reason}`))
      return 1
    }
  }

  const { result, hopsByTest } = walkAffected(opts)

  if (opts.json === true) {
    emit(displaySafeJson(result))
    return 0
  }

  // --quiet is for `... | xargs vitest run`, so stdout carries paths and nothing else. The disclosures still print, on stderr, because a silently-short list is the failure this command exists to avoid and suppressing them would hand a caller a confident wrong answer.
  if (opts.quiet === true) {
    for (const f of result.testFiles) emit(displaySafeText(f))
  } else if (result.testFiles.length === 0) {
    // Two different empty answers, and conflating them is the failure this command exists to prevent. "No test files import 0 changed files" is what the shared phrasing produced when every seed was untracked -- a sentence that reads like a searched-and-found-nothing result when in fact nothing was searched at all.
    const traced = opts.files.length - result.unknownSeeds.length
    if (traced === 0) {
      emit(`Nothing could be traced: ${result.unknownSeeds.length === 1 ? 'the file given is not tracked' : 'none of the files given are tracked'} in this project.`)
    } else {
      emit(`No test files import ${countNoun(traced, 'changed file')} (within ${countNoun(result.depth, 'hop')}).`)
    }
  } else {
    emit(`${countNoun(result.testFiles.length, 'affected test file')} (${countNoun(result.reachedCount, 'file')} reached within ${countNoun(result.depth, 'hop')}):`)
    // Nearest first (fewest import steps, then name): the tests most likely to be broken by the change are the ones that survive the cut.
    const nearestFirst = [...result.testFiles].sort((a, b) => (hopsByTest.get(a) ?? 0) - (hopsByTest.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0))
    for (const f of nearestFirst.slice(0, AFFECTED_TEXT_LIST_LIMIT)) emit(`  ${displaySafeText(f)}`)
    if (nearestFirst.length > AFFECTED_TEXT_LIST_LIMIT) {
      emit(`  ... ${countNoun(nearestFirst.length - AFFECTED_TEXT_LIST_LIMIT, 'more test file')} not listed: the list shows the ${AFFECTED_TEXT_LIST_LIMIT} nearest to the change. Run with --quiet or --json to print all ${nearestFirst.length}.`)
    }
  }

  if (result.unknownSeeds.length > 0) {
    emitErr(`Not tracked in this project, so nothing was traced from ${result.unknownSeeds.length === 1 ? 'it' : 'them'}: ${result.unknownSeeds.map(displaySafeText).join(', ')}`)
  }
  if (result.notTraced !== undefined) emitErr(result.notTraced)
  if (result.depthLimited) {
    emitErr(`Stopped at --depth ${result.depth} with ${countNoun(result.unexploredAtFrontier, 'file')} still unexplored; more tests may be affected (raise --depth).`)
  }
  return 0
}
