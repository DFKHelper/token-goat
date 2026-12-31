/** Project map / overview (`token-goat map`). Walks a project tree, tallies files per detected {@link Language}, and pulls the most-referenced symbols from the index to give a fast orientation summary — the TS analogue of `cli.py::cmd_map`. The compact form trims the per-symbol detail to fit a tight token budget (the `--compact` flag). The walk is dependency-free (no fast-glob): a bounded recursive `readdirSync` that skips the usual heavyweight directories (node_modules, .git, dist, etc.) so a `map` on a large repo stays cheap. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { globalDbPath } from './constants.js'
import { loadConfig } from './config.js'
import { getDb } from './db.js'
import { detectLanguageOfFile } from './parser_types.js'
import { languageFamilySql } from './language_specs.js'
import type { Language, SymbolEntry } from './parser_types.js'
import { extractExportNames } from './import_export_extract.js'
import { regexLiteralEnd, scanQuotedStringEnd, startsRegexLiteral } from './languages/common.js'
import { isEmbeddableDocument } from './doc_embed_extract.js'
import { formatSymbolLocation } from './indexed_source.js'
import { indexCoverageLine, isIndexEmptyForProject, NOTHING_INDEXABLE_NOTE, suggestedIndexCommand } from './index_health.js'
import { isIndexedRoot } from './indexed_roots.js'
import { projectScopeClause } from './sql_path.js'
import { GENERATED_OUTPUT_DIRS } from './path_containment.js'
import { testPathSqlCondition } from './test_path_sql.js'
import { foldPath, isCaseInsensitiveFs, isTestFile } from './util.js'
import { displaySafeText, normalizePath, toDisplayPath, displaySafePath } from './paths.js'
import { redactReadText, redactReadTree } from './fence_cap.js'
import { quotedArg, fencedCommand } from './hint_suggestion_guard.js'
import { findClaudeMdFiles } from './cli_context_stats.js'
import { hasSkipSegmentBelowRoot } from './skip_scope.js'
import { mapDenies, noteOmitted, readDenial } from './read_deny.js'

/** Summary of a project's shape: file/language counts and headline symbols. */
export interface ProjectMap {
  readonly rootDir: string
  readonly fileCount: number
  // True when {@link walkProject} hit a traversal ceiling, making `fileCount` and `languages` lower bounds rather than totals. Optional so existing hand-built ProjectMap literals need no change, and absent means the walk completed, which is what every producer other than a capped walk means.
  readonly fileCountTruncated?: boolean
  readonly languages: Record<string, number>
  // True when the top-symbols read failed: an empty topSymbols is then a fault, not an unindexed project.
  readonly topSymbolsFailed?: boolean
  // Set only when a read rule withheld ranked symbols and none were left to show, so the empty list is not read as an unindexed project.
  readonly topSymbolsWithheld?: number
  readonly topSymbols: SymbolEntry[]
  // The coverage sentence of index_health.ts::indexCoverageLine, set only when the index holds part of the project, so the ranking above is read as covering part of it. Absent when the index is complete, empty, or its coverage cannot be known.
  readonly indexCoverage?: string
  // Empty when the map is compact and the caller only renders it as text: the compact rendering never shows recent files, so {@link buildProjectMap} skips the per-file stat that would rank them.
  readonly recentFiles: string[]
  // Effective compact decision this map was built with -- true when the caller passed --compact, OR the file count crossed repomap.compact_file_threshold. Callers MUST pass this (not their own raw opts.compact) to formatProjectMap so the rendering matches what topSymbols/recentFiles were actually sized for.
  readonly compact: boolean
}

// Directories never worth walking for a project overview. Matched by basename. The generated-output members are the shared list in path_containment.ts (the semantic ranking reads it too); the version-control and editor trees are tool metadata only this skip list adds. site-packages is skipped by its exact name in that list.
export const SKIP_DIRS: ReadonlySet<string> = new Set([
  ...GENERATED_OUTPUT_DIRS,
  '.git',
  '.hg',
  '.svn',
  '.idea',
  '.vscode',
])

/** True when any directory segment of `p` names a {@link SKIP_DIRS} tree -- vendored, generated, or tool metadata. The indexing walk refuses to descend into these, but rows still reach the index out of band: a hook indexes whatever file was just read, and `token-goat index <file>` names one directly. This repo's own index carries `.git/config` and six files under `node_modules/` for exactly that reason, so any consumer that reads the index as "this project's source" has to filter again here. `projectRoot`, when the caller has one, bounds the test to the segments below it; see skip_scope.ts. */
export function isIgnoredIndexPath(p: string, projectRoot?: string): boolean {
  // Only segments below the project root count, and the file name is never one: a file called `dist` is not inside a `dist` directory, and a project kept under an ancestor named `build` is not a build tree.
  return hasSkipSegmentBelowRoot(p, projectRoot, (s) => SKIP_DIRS.has(foldPath(s)))
}

// Cap the walk so a pathological tree cannot make `map` run unbounded. Also the "too much stuff" ceiling for the non-git walk-index fallback (see walk_index.ts).
export const MAX_FILES_SCANNED = 20000
// Hard upper bound on directory entries visited, including entries that are not source files.
const MAX_WALK_DIRECTORY_ENTRIES = 1_000_000

export interface WalkResult {
  readonly files: string[]
  readonly languages: Record<string, number>
  // True when the walk stopped at either its file or directory-entry ceiling rather than running out of tree, so `files.length` and every `languages` tally are floors, not totals.
  readonly truncated: boolean
}

/** Recursively collect source files under `rootDir`, skipping {@link SKIP_DIRS} and any non-source ('unknown') extensions, tallying a language histogram. */
export function walkProject(
  rootDir: string,
  opts: { excludeTests?: boolean; includeEmbeddableDocuments?: boolean; maxFiles?: number; maxEntries?: number } = {},
): WalkResult {
  const files: string[] = []
  const languages: Record<string, number> = {}
  const stack: string[] = [rootDir]
  const excludeTests = opts.excludeTests === true
  // Opt-in only (walk_index.ts's collectWalkIndexFiles for `token-goat index --walk`): other walkProject callers (project-map, grep-across-project text commands) must keep skipping PDF/DOCX/PPTX/XLSX -- they have no Language entry and treating them as source text there would misreport project-map's language histogram or grep binary bytes as text.
  const includeEmbeddableDocuments = opts.includeEmbeddableDocuments === true
  // indexing.skip_dirs (config.toml `[indexing] skip_dirs = [...]`, see config.ts's IndexingConfig) merges with the always-skipped SKIP_DIRS set above, so project-specific generated directories can be excluded from a non-git walk the same way they already are from a git-tracked `index` run (see isUnderSkipDir in parser.ts).
  const extraSkipDirs = loadConfig().indexing.skip_dirs
  // Callers that have explicitly opted past the default ceiling (`index --walk --force`, see walk_index.ts) raise it here. Still a finite bound, never unlimited: an unbounded walk is how a mistyped root turns into a whole-drive scan.
  const maxFiles = opts.maxFiles ?? MAX_FILES_SCANNED
  // A caller may lower the entry budget for a narrower walk, but cannot raise the hard upper bound.
  const requestedMaxEntries = opts.maxEntries ?? MAX_WALK_DIRECTORY_ENTRIES
  const maxEntries = Number.isFinite(requestedMaxEntries)
    ? Math.max(0, Math.min(Math.floor(requestedMaxEntries), MAX_WALK_DIRECTORY_ENTRIES))
    : MAX_WALK_DIRECTORY_ENTRIES

  let entriesVisited = 0
  while (stack.length > 0 && files.length < maxFiles && entriesVisited < maxEntries) {
    const dir = stack.pop()
    if (dir === undefined) break

    let directory: fs.Dir
    try {
      directory = fs.opendirSync(dir)
    } catch {
      continue // unreadable directory — skip it
    }

    try {
      let entry: fs.Dirent | null
      while ((entry = directory.readSync()) !== null) {
        entriesVisited += 1
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          const hidden = entry.name.startsWith('.') && entry.name !== '.'
          if (!SKIP_DIRS.has(entry.name) && !extraSkipDirs.includes(entry.name) && !hidden) {
            stack.push(full)
          }
        } else if (entry.isFile()) {
          const lang: Language = detectLanguageOfFile(full)
          if (
            (lang !== 'unknown' || (includeEmbeddableDocuments && isEmbeddableDocument(full))) &&
            (!excludeTests || !isTestFile(toDisplayPath(rootDir, full)))
          ) {
            files.push(full)
            languages[lang] = (languages[lang] ?? 0) + 1
          }
        }
        if (files.length >= maxFiles || entriesVisited >= maxEntries) break
      }
    } catch {
      continue // unreadable directory — skip it
    } finally {
      directory.closeSync()
    }
  }

  return { files, languages, truncated: files.length >= maxFiles || entriesVisited >= maxEntries }
}

/** Raw `symbols` row shape for the top-symbols aggregate query. */
interface TopSymbolRow {
  readonly file_path: string
  readonly name: string
  readonly kind: string
  readonly line_start: number
  readonly line_end: number
  readonly body: string | null
  readonly docstring: string | null
  readonly parent: string | null
}

/** Fetch headline symbols from the index: ranked by how often they're referenced elsewhere in the project (most-referenced first), with the class/interface/function kind ordering and body length as tie-breaks. Reference count is a much better orientation signal than body length -- a heavily-called function matters more than a long, never-referenced class. Returns `[]` when the index is empty or unavailable so `map` works before any indexing has happened. `global.db` is a single machine-wide index keyed by absolute path across every project ever indexed (see constants.ts), so this query MUST be scoped to `rootDir` via {@link projectScopeClause} -- otherwise `map` mixes in headline symbols from unrelated projects that happen to share the same index. `refs` rows carry only a `name` (no target-symbol column), so the ref count is aggregated once per name in a subquery -- scoped to the same project via `projectScopeClause('file_path')` -- and left-joined onto `symbols`, rather than joining the raw `refs` table per symbol row. */
// limit: TS/JS files whose export lists one map build reads; further candidate files keep every candidate (over-keeps, never drops). revisit-when: a project with more candidate files than this shows a file-private symbol in its top list.
const MAX_EXPORT_SCAN_FILES = 1000
// limit: file-private (file, name) pairs inlined into one top-symbols query; the rest are kept (over-keeps, never drops). revisit-when: a project with more file-private symbols than this shows a file-private symbol in its top list.
const MAX_EXCLUDED_PAIRS = 2000
/** Export forms the name-level read does not model: CommonJS, `export =`, `export { x as default }`. Any match keeps every candidate of that file. */
const EXPORT_SURFACE_DOUBT_RE = /\bexports\b|export\s*=|\bas\s+default\b/
// Refs carry only a bare name, so every `items.splice(` or `path.basename(` in the project counts as a reference to the project's own `splice` or `basename`, and a test file's `describe(` as one to a function of that name. These JavaScript and TypeScript built-in method, Node path and test-global names are left out of the ranking (a class of that name stays); the index holds no import table to tell a real import of such a function from a built-in call, so the list alone decides.
const BUILTIN_RANK_NAMES: readonly string[] = [
  'splice', 'slice', 'push', 'shift', 'unshift', 'concat', 'join', 'filter', 'reduce', 'find', 'some', 'every', 'sort', 'includes', 'indexOf',
  'keys', 'values', 'entries', 'forEach', 'flat', 'flatMap', 'fill', 'from', 'then', 'catch', 'finally', 'resolve', 'reject',
  'basename', 'dirname', 'extname', 'relative', 'normalize', 'describe', 'test', 'expect', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
  'warn', 'error', 'info', 'debug',
]
const BUILTIN_NAME_SQL_LIST = BUILTIN_RANK_NAMES.map(sqlTextLiteral).join(', ')
/** Any sign the file is a module: an import, an export or a require call. */
const MODULE_MARKER_RE = /\bimport\b|\bexport\b|\brequire\s*\(/
/** `export default wrap(Name)`: the exported name is an argument, not the declaration. */
const WRAPPED_DEFAULT_EXPORT_RE = /\bexport\s+default\s+(?!function\b|class\b|async\b)[\w$.]+\s*[(<]/
/** A file-private definition: `name` is defined in `filePath` and not exported from it, so no other file can reach it. */
interface ExcludedSymbol {
  filePath: string
  name: string
}

/** SQL text literal for a value, as a UTF-8 hex blob cast to TEXT: exact for any name or path, with no quote characters to escape. */
function sqlTextLiteral(value: string): string {
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`
}

/** The `excluded` CTE {@link buildTopSymbolsSql} filters against: an inline VALUES literal of hex-encoded text, or an empty relation when nothing is excluded. */
function excludedCte(excluded: readonly ExcludedSymbol[]): string {
  if (excluded.length === 0) return 'WITH excluded(file_path, name) AS (SELECT NULL, NULL LIMIT 0)'
  const rows = excluded.map((e) => `(${sqlTextLiteral(e.filePath)}, ${sqlTextLiteral(e.name)})`)
  return `WITH excluded(file_path, name) AS (VALUES ${rows.join(', ')})`
}

/** The exact SQL {@link fetchTopSymbols} runs, exported so its query plan can be asserted against the shipping string rather than a copy retyped in a test -- a copy would keep passing while production silently regressed. See tests/baseline_top_symbols_plan.test.ts. */
export function buildTopSymbolsSql(rootDir: string, excluded: readonly ExcludedSymbol[] = []): string {
  const { clause } = projectScopeClause('s.file_path')
  // The test-folder rules judge the path below the project root (the scope prefix is root plus a slash), never the absolute path: a project under a folder named tests would otherwise lose every symbol.
  const relStart = projectScopeClause('s.file_path').params(rootDir)[0].length + 1
  const refScope = projectScopeClause('r.file_path')
  // The ref-credit join below turns the symbols read into a left-deep join the planner would otherwise start with a full scan of; pin the same path index projectScopeClause's expression matches.
  const symbolsPathIndex = isCaseInsensitiveFs() ? 'idx_symbols_file_folded' : 'idx_symbols_file'
  // typescript and javascript share one family (a .js caller really does call a .ts export); every other language matches only itself, so a Rust `join` no longer collects every TS `path.join(`.
  const family = languageFamilySql
  // refs carry only a bare name, so a name defined N times cannot claim all N copies' references: divide by the number of same-named definitions, and keep one representative per name so a generic helper like `apply` occupies one slot instead of seven.
        // Ranking selects only each body's LENGTH, never its text, and the rowid join pulls bodies back for the `limit` survivors alone. Selecting `body` inside the window query instead makes SQLite carry every symbol's full text (up to boundSymbolBody's 131072 chars) through both window functions before LIMIT discards nearly all of it. Both path filters are range predicates (sql_path.ts), so the planner picks the file_path index on its own and no INDEXED BY override is needed to keep it off a full scan of the machine-wide index. An earlier LIKE-based clause did need one on the refs aggregate, because a LIKE carrying an ESCAPE cannot drive an index at all and the planner then preferred whichever index made GROUP BY sort-free.
  return `${excludedCte(excluded)}
         SELECT s.file_path, s.name, s.kind, s.line_start, s.line_end, s.body, s.docstring, s.parent
         FROM (
           SELECT rid, kind, score, body_len
           FROM (
             SELECT t.rid, t.name, t.kind, t.body_len, t.file_path,
                    t.ref_count * 1.0 / COUNT(*) OVER (PARTITION BY t.name) AS score,
                    ROW_NUMBER() OVER (
                      PARTITION BY t.name
                      ORDER BY t.body_len DESC, t.file_path
                    ) AS rn
             FROM (
               SELECT d.rid, d.file_path, d.name, d.kind, d.body_len, COUNT(DISTINCT rr.file_path) AS ref_count
               FROM (
                 SELECT s.rowid AS rid, s.file_path, s.name, s.kind, LENGTH(COALESCE(s.body, '')) AS body_len,
                        ${family('(SELECT f.language FROM files f WHERE f.path = s.file_path)')} AS fam
                 FROM symbols s INDEXED BY ${symbolsPathIndex}
                 WHERE s.kind IN ('class', 'function', 'interface') AND ${clause}
                   AND LENGTH(s.name) >= 4
                   AND NOT (s.kind <> 'class' AND s.name IN (${BUILTIN_NAME_SQL_LIST})
                            AND (SELECT f.language FROM files f WHERE f.path = s.file_path) IN ('typescript', 'javascript'))
                   AND NOT ${testPathSqlCondition(`('/' || SUBSTR(s.file_path, ${relStart}))`)}
                   AND (s.file_path, s.name) NOT IN (SELECT file_path, name FROM excluded)
               ) d
               LEFT JOIN (
                 SELECT DISTINCT r.name AS name, r.file_path AS file_path, ${family('(SELECT rf.language FROM files rf WHERE rf.path = r.file_path)')} AS fam
                 FROM refs r
                 WHERE ${refScope.clause}
               ) rr ON rr.name = d.name AND rr.fam = d.fam AND rr.file_path <> d.file_path
               GROUP BY d.rid
             ) t
           )
           WHERE rn = 1
           ORDER BY score DESC,
                    CASE kind WHEN 'class' THEN 0 WHEN 'interface' THEN 1 ELSE 2 END,
                    body_len DESC
           LIMIT ?
         ) top
         JOIN symbols s ON s.rowid = top.rid
         ORDER BY top.score DESC,
                  CASE top.kind WHEN 'class' THEN 0 WHEN 'interface' THEN 1 ELSE 2 END,
                  top.body_len DESC`
}

function fetchTopSymbols(limit: number, dbPath: string, rootDir: string): { symbols: SymbolEntry[]; failed: boolean } {
  try {
    const db = getDb(dbPath)
    // Bind order follows the SQL text: the symbols filter's bounds, then the refs aggregate's.
    const bounds = projectScopeClause('file_path').params(rootDir)
    const excluded = filePrivateExclusions(db, rootDir)
    const rows = db.prepare(buildTopSymbolsSql(rootDir, excluded)).all(...bounds, ...bounds, limit) as TopSymbolRow[]
    const symbols = rows.map((r) => ({
      filePath: r.file_path,
      name: r.name,
      kind: r.kind,
      lineStart: r.line_start,
      lineEnd: r.line_end,
      body: r.body ?? '',
      docstring: r.docstring ?? '',
      parent: r.parent ?? '',
    }))
    return { symbols, failed: false }
  } catch (e) {
    // No symbols table means never indexed (an empty map, as before); any other error is a failed read.
    const message = e instanceof Error ? e.message : ''
    return { symbols: [], failed: !/no such table:/i.test(message) }
  }
}

/** Blank JS/TS comments for the export doubt check only. A regex literal is copied through whole, so a comment opener inside one (`/[/*]/`, `/[//]/`) starts no comment; quoted strings keep scanQuotedStringEnd's span. `unterminated` is set when a block comment runs to end of file. */
function blankJsCommentsForDoubt(text: string, blankStrings = false): { blanked: string; unterminated: boolean } {
  const n = text.length
  let out = ''
  let lastSig = -1
  let unterminated = false
  let i = 0
  while (i < n) {
    const ch = text.charAt(i)
    const next = text.charAt(i + 1)
    if (ch === '/' && next === '/') {
      let j = i
      while (j < n && text[j] !== '\n') j++
      out += ' '.repeat(j - i)
      i = j
      continue
    }
    if (ch === '/' && next === '*') {
      let j = i + 2
      while (j < n && !(text[j] === '*' && text[j + 1] === '/')) j++
      if (j >= n) unterminated = true
      const end = j < n ? j + 2 : n
      out += text.slice(i, end).replace(/[^\n]/g, ' ')
      i = end
      continue
    }
    if (ch === '/' && startsRegexLiteral(text, lastSig)) {
      const end = regexLiteralEnd(text, i)
      if (end > 0) {
        out += text.slice(i, end)
        lastSig = end - 1
        i = end
        continue
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = scanQuotedStringEnd(text, i)
      out += blankStrings ? text.slice(i, end).replace(/[^\n]/g, ' ') : text.slice(i, end)
      lastSig = end - 1
      i = end
      continue
    }
    if (!/\s/.test(ch)) lastSig = i
    out += ch
    i++
  }
  return { blanked: out, unterminated }
}

/** Read a candidate file's exported names, or null when its exports cannot be read exactly and every candidate must be kept (keep on doubt). */
function readExportedNames(filePath: string): { names: Set<string>; script: boolean } | null {
  if (/\.d\.[cm]?ts$/.test(filePath)) return null
  let text: string
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch {
    // Unreadable (deleted, locked, permissions): the exclusion cannot prove privacy, so it keeps the file's candidates.
    return null
  }
  // Doubt is read from code only: prose in a comment such as "as default" must not keep a file whole. An unterminated block comment cannot be told from code, so the raw text is read instead (keep on doubt).
  const stripped = blankJsCommentsForDoubt(text)
  if (EXPORT_SURFACE_DOUBT_RE.test(stripped.unterminated ? text : stripped.blanked)) return null
  // A default export wrapped in a call hides its name from the name-level read, and a script with no module marker shares its top-level names with every other script: neither proves a name private. Comments and strings never count as markers.
  const code = stripped.unterminated ? text : blankJsCommentsForDoubt(text, true).blanked
  if (WRAPPED_DEFAULT_EXPORT_RE.test(code)) return null
  const names = new Set(extractExportNames(text, path.extname(filePath)))
  // A marker-less script still hides its plain functions (helpers), but a class or interface it declares is the global other scripts use, so the caller keeps those.
  return { names, script: !MODULE_MARKER_RE.test(code) }
}

/** Top-level TS/JS definitions not exported from their own file, read from disk once per file. Methods and nested definitions are never candidates. */
function filePrivateExclusions(db: ReturnType<typeof getDb>, rootDir: string): ExcludedSymbol[] {
  const scope = projectScopeClause('s.file_path')
  const candidates = db
    .prepare(
      `SELECT DISTINCT s.file_path AS file_path, s.name AS name, s.kind AS kind
       FROM symbols s JOIN files f ON f.path = s.file_path
       WHERE f.language IN ('typescript', 'javascript') AND s.kind IN ('class', 'function', 'interface')
         AND COALESCE(s.parent, '') = '' AND SUBSTR(COALESCE(s.body, ''), 1, 7) <> 'export '
         AND ${scope.clause}
       ORDER BY s.file_path`,
    )
    .all(...scope.params(rootDir)) as Array<{ file_path: string; name: string; kind: string }>
  const namesByFile = new Map<string, Array<{ name: string; kind: string }>>()
  for (const row of candidates) {
    const names = namesByFile.get(row.file_path) ?? []
    names.push({ name: row.name, kind: row.kind })
    namesByFile.set(row.file_path, names)
  }
  const excluded: ExcludedSymbol[] = []
  let filesRead = 0
  for (const [filePath, names] of namesByFile) {
    if (filesRead >= MAX_EXPORT_SCAN_FILES) break
    filesRead += 1
    const exported = readExportedNames(filePath)
    if (exported === null) continue
    for (const { name, kind } of names) {
      if (exported.script && kind !== 'function') continue
      if (!exported.names.has(name)) excluded.push({ filePath, name })
      if (excluded.length >= MAX_EXCLUDED_PAIRS) return excluded
    }
  }
  return excluded
}

/** Build a {@link ProjectMap} for `rootDir` (default: cwd). In compact mode the top-symbols list is trimmed (10 vs 30) to keep the rendered output within a small token budget. `emitsJson` says the caller prints the map itself as data rather than through {@link formatProjectMap}; without it a compact map leaves `recentFiles` empty, because ranking them stats every walked file (up to MAX_FILES_SCANNED) for a list the compact rendering never shows. */
export function buildProjectMap(
  rootDir: string = process.cwd(),
  opts: { compact?: boolean; emitsJson?: boolean } = {},
): ProjectMap {
  const root = path.resolve(rootDir)
  const config = loadConfig()
  const { files, languages, truncated } = walkProject(root, { excludeTests: config.repomap.exclude_tests })
  // Auto-switch to the compact rendering once a project's file count crosses repomap.compact_file_threshold, even when the caller didn't pass --compact -- keeps the default `map`/`baseline` output within a sane token budget on large repos without requiring every large-project user to remember the flag.
  const compact = opts.compact === true || files.length > config.repomap.compact_file_threshold
  const symbolLimit = compact ? 10 : 30
  // A file a read rule denies is left out of both lists, so the map never names it.
  const denied = mapDenies(root)
  // A denied row drops after the cut, so the cut is refetched at 4x the limit while rows stay full and short.
  let topSymbolsLimit = symbolLimit
  let topSymbolsRead = fetchTopSymbols(topSymbolsLimit, globalDbPath(), root)
  // limit: three refetches at most, 640 compact or 1920 full rows; revisit-when: a read rule hides more.
  for (let round = 0; round < 3; round += 1) {
    const shown = topSymbolsRead.symbols.filter((s) => !denied(s.filePath)).length
    const full = topSymbolsRead.symbols.length === topSymbolsLimit
    if (topSymbolsRead.failed || !full || shown >= symbolLimit) break
    topSymbolsLimit *= 4
    topSymbolsRead = fetchTopSymbols(topSymbolsLimit, globalDbPath(), root)
  }
  const withheld = topSymbolsRead.symbols.filter((s) => denied(s.filePath)).length
  // An empty index has its own advice in the rendering, so only a project with some rows is told how much is missing.
  const indexCoverage = isIndexEmptyForProject(globalDbPath(), root) ? undefined : indexCoverageLine(globalDbPath(), root, true)

  // Recent files: most-recently-modified source files, capped for the summary. A denied file is passed over, so the cap fills from allowed ones.
  const recentFiles: string[] = []
  if (!(compact && opts.emitsJson !== true)) {
    const byRecency = files
      .map((f) => {
        let mtime: number
        try {
          mtime = fs.statSync(f).mtimeMs
        } catch {
          mtime = 0
        }
        return { f, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
    const limit = compact ? 5 : 15
    for (const x of byRecency) {
      if (recentFiles.length >= limit) break
      if (denied(x.f)) continue
      recentFiles.push(path.relative(root, x.f).split(path.sep).join('/'))
    }
  }

  return {
    rootDir: root,
    fileCount: files.length,
    fileCountTruncated: truncated,
    languages,
    topSymbols: topSymbolsRead.symbols.filter((s) => !denied(s.filePath)).slice(0, symbolLimit),
    topSymbolsFailed: topSymbolsRead.failed,
    ...(withheld > 0 ? { topSymbolsWithheld: withheld } : {}),
    ...(indexCoverage === undefined ? {} : { indexCoverage }),
    recentFiles,
    compact,
  }
}

/** Render a {@link ProjectMap} to a human-readable block. Compact mode emits a single language summary line and a short symbol list; the full form adds a recent-files section and per-symbol locations. Compact output is strictly fewer lines than the full form for the same map. */
export function formatProjectMap(map: ProjectMap, compact = false): string {
  const lines: string[] = []
  // The folder name and the recent-file paths are the repository's own, so they go through displaySafeText like the symbol lines below: this block reaches the model outside any fence, as the `map` output and in the subagent-start briefing on the context channel.
  const rel = displaySafeText(path.basename(map.rootDir))

  lines.push(`# Project map: ${rel}`)
  // A capped walk cannot prove its file count is the whole population, so it ships as a floor rather than as a bare number no reader can tell apart from a completed walk.
  const walkLimit = map.fileCount >= MAX_FILES_SCANNED ? `the ${MAX_FILES_SCANNED}-file cap` : 'the directory-entry safety cap'
  lines.push(map.fileCountTruncated === true ? `Files: at least ${map.fileCount} (walk stopped at ${walkLimit})` : `Files: ${map.fileCount}`)

  const langPairs = Object.entries(map.languages).sort((a, b) => b[1] - a[1])
  const langSummary = langPairs.map(([lang, n]) => `${lang} ${n}`).join(', ')
  // The histogram is tallied over the same truncated walk, so when it stopped early every per-language count is understated too, not only the total above.
  const langSuffix = map.fileCountTruncated === true ? ' (counted over a truncated walk; each count is a lower bound)' : ''
  lines.push(`Languages: ${langSummary || '(none)'}${langSuffix}`)

  if (map.topSymbols.length > 0) {
    lines.push('')
    lines.push('## Top symbols')
    if (map.indexCoverage !== undefined) lines.push(map.indexCoverage)
    // Name the file in BOTH modes. Compact used to omit it entirely, and since repomap.compact_file_threshold defaults to 50, compact is what every real project actually renders -- so in practice a top symbol was never addressable without a follow-up `symbol` call, which is worst for exactly the generic names this list surfaces (`out`, `file`, `matches`). Full mode named only path.basename(), which is ambiguous across directories (every project has several index.ts) and is not a resolvable spec. A root-relative display path is, so `- normalizePath (function) — src/paths.ts:12-23` can be fed straight back in as `read "src/paths.ts::normalizePath"`. Costs ~10 tokens a line and saves a round trip each.
    for (const s of map.topSymbols) {
      const path = toDisplayPath(map.rootDir, s.filePath)
      lines.push(redactReadText(`- ${displaySafeText(s.name)} (${displaySafeText(s.kind)}) — ${formatSymbolLocation(displaySafeText(path), s.lineStart, s.lineEnd)}`, [displaySafeText(path)]))
    }
  } else if (map.topSymbolsFailed === true) {
    // A failed read says nothing about the index, so it must not send the reader off to reindex.
    lines.push('')
    lines.push('## Top symbols: unavailable — the index could not be read just now; retry with `token-goat map --compact`')
  } else if (map.topSymbolsWithheld !== undefined) {
    // A read rule hid every ranked row the map looked at, so the list is empty for that reason and not for want of an index.
    lines.push('')
    lines.push(`## Top symbols: none shown — a read rule withheld the ${map.topSymbolsWithheld} top-ranked rows it reached`)
  } else if (!isIndexEmptyForProject(globalDbPath(), map.rootDir)) {
    // The index holds this project and only the symbol list came back empty, so advising an index run would send the reader off to repeat work already done.
    lines.push('')
    lines.push('## Top symbols: none — the files indexed for this project hold no symbols to rank')
    if (map.indexCoverage !== undefined) lines.push(map.indexCoverage)
  } else if (isIndexedRoot(map.rootDir)) {
    // An index run already covered this root and left it empty, so the command below would only repeat it.
    lines.push('')
    lines.push(`## Top symbols: none — ${NOTHING_INDEXABLE_NOTE}`)
  } else {
    // Reuses checkSymbolCount's wording (cli_doctor_index.ts) for the same empty-index condition, so a `map` against an unindexed project says so instead of silently omitting the whole section -- otherwise the missing heading reads as "this project has no notable symbols" rather than "this project has never been indexed". The command is built by suggestedIndexCommand rather than hardcoded: a bare `token-goat index .` refuses outright in a non-git folder, which is exactly the case this branch fires in most, so the hardcoded form printed a command that could not run as shown.
    lines.push('')
    lines.push(`## Top symbols: none — no files indexed for this project; run ${fencedCommand(suggestedIndexCommand(map.rootDir))}`)
  }

  if (!compact && map.recentFiles.length > 0) {
    lines.push('')
    lines.push('## Recent files')
    for (const f of map.recentFiles) {
      lines.push(`- ${redactReadText(displaySafeText(f), [displaySafeText(f)])}`)
    }
  }


  return lines.join(String.fromCharCode(10))
}

// map --json tree: each file name is redacted under its own name as label, as the text form prints it.
function labelledFileName(name: string): string {
  const shown = displaySafeText(name)
  return redactReadText(shown, [shown])
}

function withLabelledFilePath(entry: unknown, filePath: string): unknown {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry
  return { ...entry, filePath: labelledFileName(filePath) }
}

export function mapJsonTree(map: ProjectMap): unknown {
  const tree = redactReadTree(map)
  if (typeof tree !== 'object' || tree === null || Array.isArray(tree)) return tree
  const symbols = redactReadTree(map.topSymbols)
  // A list that did not come back as a list keeps the redacted paths of the tree, which is the stricter form.
  if (!Array.isArray(symbols)) return tree
  return {
    ...tree,
    recentFiles: map.recentFiles.map(labelledFileName),
    topSymbols: symbols.map((entry, i) => withLabelledFilePath(entry, map.topSymbols[i]?.filePath ?? '')),
  }
}

/** Approximate the bytes a `map` call saves versus reading its surfaced files individually, for the `map_lookup` stat. The baseline is a plain listing of the deduplicated paths the map surfaces (recentFiles + topSymbols' files), minus the map text actually emitted — NOT those files' on-disk contents, which this used to claim and which no caller would ever have read instead. The dedup is why both path lists must be canonicalized through {@link normalizePath} first: recentFiles are RELATIVE to `map.rootDir` (see {@link buildProjectMap}) while topSymbols' filePaths are ABSOLUTE and stored via normalizePath (forward-slash, 8.3-expanded, lower-cased drive on Windows). Without canonicalizing, a file present in BOTH lists lands as two distinct Set keys -- e.g. `'src/cli.ts'` and `'c:/proj/src/cli.ts'`, or (on Windows) a native back-slash resolve vs the forward-slash normalized form -- that never dedup, so its size is counted twice and the stat is inflated. Shared by cmdMap (cli.ts) and the MCP `map` tool (mcp_server.ts) so the two accountings cannot drift. */
export function mapLookupBytesSaved(map: ProjectMap, emittedText: string): number {
  const referencedFiles = new Set<string>([
    ...map.recentFiles.map((f) => normalizePath(path.resolve(map.rootDir, f))),
    ...map.topSymbols.map((s) => normalizePath(s.filePath)),
  ])
  // The full on-disk size of every referenced file is not a real counterfactual: nobody reads every file surfaced by `map` in full. The realistic alternative to `map` is a plain directory listing of the same files, so the baseline is the byte cost of listing their paths, not the bytes of their contents.
  const listingText = Array.from(referencedFiles).sort().join('\n')
  const fullSourceBytes = Buffer.byteLength(listingText, 'utf8')
  const emittedBytes = Buffer.byteLength(emittedText, 'utf8')
  return Math.max(1, fullSourceBytes - emittedBytes)
}

/** A bullet line that isn't itself a heading, list continuation, or blank -- a lightweight, single-line markdown bullet. */
const BULLET_LINE_RE = /^[-*]\s+\S.*$/
/** Heading text naming an obviously-structural section (Architecture, File Structure, ...) whose bullets are inventory/reference content, not preference-shaped. */
const STRUCTURAL_HEADING_RE = /\b(architecture|file structure|directory structure|repository structure|project structure|folder structure)\b/i
/** Heading text marking a must-enforce/critical directive section -- content that has to stay in the deterministic system-prompt channel, never migrated to a queryable memory store. */
const CRITICAL_HEADING_RE = /\b(MANDATORY|REQUIRED|CRITICAL|NEVER|ALWAYS)\b/

/** One CLAUDE.md/AGENTS.md file with a count of preference-shaped bullet lines found in it. */
export interface MemSuggestion {
  readonly path: string
  readonly count: number
}

/** Scans a project's CLAUDE.md/AGENTS.md files for preference/decision-shaped bullet lines that are candidates for `mem import --from-md` migration: single-line bullets that are NOT under an obviously-structural heading (Architecture, File Structure, ...) and NOT under a heading that reads as a must-enforce directive (MANDATORY/REQUIRED/CRITICAL/ NEVER/ALWAYS as a heading marker) -- that content must stay in the deterministic system-prompt channel, never migrated to a queryable memory store. This is a lightweight heuristic kept in the spirit of (not byte-identical to) the mem-side `mem import --from-md` classifier, so behavior doesn't surprise a user running both. Purely advisory: it never invokes `mem`, never writes anything, and works whether or not `mem` is installed -- it is just a text hint about a command the user could run. */
export function findMemSuggestionCandidates(projectRoot: string): MemSuggestion[] {
  const claudeMdFiles = findClaudeMdFiles(projectRoot)
  const candidateFiles = new Set<string>(claudeMdFiles)
  for (const claudeMd of claudeMdFiles) {
    const agentsMd = path.join(path.dirname(claudeMd), 'AGENTS.md')
    if (fs.existsSync(agentsMd)) candidateFiles.add(agentsMd)
  }

  const suggestions: MemSuggestion[] = []
  for (const filePath of candidateFiles) {
    const denial = readDenial(filePath)
    if (denial !== null) {
      noteOmitted(denial)
      continue
    }
    let text: string
    try {
      text = fs.readFileSync(filePath, { encoding: 'utf-8' })
    } catch {
      continue
    }

    let count = 0
    let skipSection = false
    let skipLevel = 0
    for (const rawLine of text.split(String.fromCharCode(10))) {
      const line = rawLine.trim()
      if (line.startsWith('#')) {
        const level = /^#+/.exec(line)?.[0].length ?? 0
        // A deeper subheading with no CRITICAL/structural keyword of its own is still nested inside the enclosing skip section -- only a heading at the same or shallower level can end it.
        if (skipSection && level > skipLevel) continue
        const heading = line.replace(/^#+\s*/, '')
        skipSection = STRUCTURAL_HEADING_RE.test(heading) || CRITICAL_HEADING_RE.test(heading)
        skipLevel = level
        continue
      }
      if (skipSection) continue
      if (BULLET_LINE_RE.test(line)) count++
    }

    if (count > 0) suggestions.push({ path: filePath, count })
  }

  return suggestions
}

/** Renders the `--suggest-mem` advisory block for `token-goat baseline`: one `mem import --from-md <path>` suggestion per qualifying CLAUDE.md/AGENTS.md file. Returns '' when there is nothing to suggest. */
export function formatMemSuggestions(projectRoot: string): string {
  const suggestions = findMemSuggestionCandidates(projectRoot)
  if (suggestions.length === 0) return ''

  const lines: string[] = ['', '## mem suggestions']
  for (const s of suggestions) {
    const basename = path.basename(s.path)
    lines.push(
      'Consider: mem import --from-md ' + quotedArg(displaySafePath(s.path)) + '  # migrates ' + s.count + ' preference-shaped lines from ' + basename + ' as pending facts for review',
    )
  }
  return lines.join(String.fromCharCode(10))
}
