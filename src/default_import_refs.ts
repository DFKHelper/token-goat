/** Uses of a function imported by default under another name, resolved at query time from parser marker rows. */
import * as path from 'node:path'
import { globalDbPath } from './constants.js'
import { relativeSpecifierCandidates } from './import_graph.js'
import { defaultExportNames } from './import_export_extract.js'
import { queryDefaultImportRows } from './index_reader.js'
import { DEFAULT_IMPORT_ROW_PREFIX } from './parser_types.js'
import type { RefEntry } from './parser_types.js'
import { normalizePath } from './paths.js'
import { foldPath } from './util.js'

/** The file stem a specifier that reaches `defFile` must contain: its name without the extension. An `index` barrel is reached by `.`, `..`, `./` and `./index` too, none of which contain a name, so it has no stem and every marker row is resolved. */
function stemOf(defFile: string): string {
  const parsed = path.parse(defFile)
  return parsed.name === 'index' ? '' : parsed.name
}

/** Whether the module specifier `spec`, written in `importer`, names `defFile`: the same candidate paths the import graph probes, compared by folded path. */
function specNamesFile(spec: string, importer: string, defFile: string): boolean {
  const want = foldPath(normalizePath(defFile))
  return relativeSpecifierCandidates(importer, spec).some((c) => foldPath(normalizePath(c)) === want)
}

/** `rows` with the default-import rows `extra` added, each file, line and column once: a file that imports the default under the exporting name already has a row there named `symName`, and the marker row for the same spot would print and count it twice. The result is not sorted. */
export function mergeDefaultImportRefs(rows: readonly RefEntry[], extra: readonly RefEntry[]): RefEntry[] {
  const seen = new Set(rows.map((r) => `${r.filePath}\0${r.line}\0${r.col}`))
  const out = [...rows]
  for (const row of extra) {
    const key = `${row.filePath}\0${row.line}\0${row.col}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

/** The default-import marker rows of a whole run, read once and resolved once, for a command that asks about many symbols: `refsFor` answers each one from the rows that reach its file, and reads a file only when a marker row reaches it, once per file. */
export interface DefaultImportIndex {
  refsFor(symName: string, defFile: string): RefEntry[]
}

/** Builds the index for one run: one query for every marker row under `opts.rootDir`, each row resolved to the candidate paths its specifier names. The rows are not read until the first question. */
export function createDefaultImportIndex(readText: (file: string) => string | null, opts: { rootDir?: string; dbPath?: string } = {}): DefaultImportIndex {
  let byTarget: Map<string, RefEntry[]> | undefined
  const exportedBy = new Map<string, string[]>()
  const load = (): Map<string, RefEntry[]> => {
    if (byTarget !== undefined) return byTarget
    byTarget = new Map()
    const rows = queryDefaultImportRows({ stem: '', ...(opts.rootDir !== undefined ? { rootDir: opts.rootDir } : {}) }, opts.dbPath ?? globalDbPath())
    for (const row of rows) {
      const spec = row.name.slice(DEFAULT_IMPORT_ROW_PREFIX.length)
      for (const candidate of relativeSpecifierCandidates(row.filePath, spec)) {
        const key = foldPath(normalizePath(candidate))
        const bucket = byTarget.get(key)
        if (bucket === undefined) byTarget.set(key, [row])
        else bucket.push(row)
      }
    }
    return byTarget
  }
  return {
    refsFor(symName, defFile) {
      const reaching = load().get(foldPath(normalizePath(defFile)))
      if (reaching === undefined) return []
      let exported = exportedBy.get(defFile)
      if (exported === undefined) {
        try {
          const text = readText(defFile)
          exported = text === null ? [] : defaultExportNames(text, path.extname(defFile))
        } catch {
          // A denied or unreadable defining file gives no rows: the default export cannot be confirmed.
          exported = []
        }
        exportedBy.set(defFile, exported)
      }
      return exported.includes(symName) ? reaching.map((row) => ({ ...row, name: symName })) : []
    },
  }
}

/** The references to `symName` that reach it only through a default import under another name: the import line and each use of the local name, in files that `import local from './spec'` where the spec names `defFile` and `defFile` exports `symName` as its default. The parser stores each such row under the specifier, since it reads no file but the one it parses; this is where the exporting file is read, through `readText` (the callers pass `readFileText`, which runs the read-deny check), so a denied file yields no rows. The rows come back named `symName`. */
export function defaultImportRefsFor(symName: string, defFile: string, readText: (file: string) => string | null, opts: { rootDir?: string; dbPath?: string } = {}): RefEntry[] {
  let exported: string[]
  try {
    const text = readText(defFile)
    if (text === null) return []
    exported = defaultExportNames(text, path.extname(defFile))
  } catch {
    // A denied or unreadable defining file gives no rows: the default export cannot be confirmed.
    return []
  }
  if (!exported.includes(symName)) return []
  const rows = queryDefaultImportRows({ stem: stemOf(defFile), ...(opts.rootDir !== undefined ? { rootDir: opts.rootDir } : {}) }, opts.dbPath ?? globalDbPath())
  const verdicts = new Map<string, boolean>()
  const out: RefEntry[] = []
  for (const row of rows) {
    const spec = row.name.slice(DEFAULT_IMPORT_ROW_PREFIX.length)
    const key = `${row.filePath}\0${spec}`
    let reaches = verdicts.get(key)
    if (reaches === undefined) {
      reaches = specNamesFile(spec, row.filePath, defFile)
      verdicts.set(key, reaches)
    }
    if (reaches) out.push({ ...row, name: symName })
  }
  return out
}
