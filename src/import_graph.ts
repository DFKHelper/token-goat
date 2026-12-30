/** The project's internal import graph, built once and shared by every command that needs it. `runArch` grew this logic inline; `runAffected` needs the exact same graph walked in the opposite direction. Copying it would have made a third relative-import resolver in this repo -- there are already two, and they have measurably drifted: `runDeps`' resolver has a comment conceding it under-resolves barrel imports (`./utils` backed by `./utils/index.ts`) that `runArch`'s resolves correctly. A shared builder is how a fourth divergence is prevented rather than merely regretted. `runDeps` keeps its own resolver for now: it answers a different question (it reports unresolved specifiers verbatim rather than dropping them), so folding it in is a behavior change, not an extraction. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { extractImports, importsExtensionFor, importsMayBeRead } from './import_export_extract.js'
import { requireTrackedFiles } from './repomap.js'
import { foldPath } from './util.js'
import { buildWorkspaceResolver, MAX_CONFIG_FILES } from './workspace_imports.js'

/** Extensions probed when a relative specifier does not name an existing file outright. `.cjs`/`.cts` are present deliberately: an earlier version of this list omitted them, so a relative import landing on a `.cjs`/`.cts` source resolved to nothing here while `runDeps` resolved it fine. */
export const DIRECT_PROBE_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cjs', '.cts', '.py'] as const

/** Extensions probed for a directory specifier's `index.*` barrel file. */
export const INDEX_PROBE_EXTENSIONS = ['.ts', '.js', '.tsx', '.jsx', '.mts', '.cts'] as const

/** The paths a relative JS/TS specifier written in `importer` can name, in probe order; empty for a package or alias specifier. A specifier that is `.`, `..` or ends in a slash names a folder, so only its `index.*` files count; a `.js`, `.mjs`, `.cjs` or `.jsx` output extension is stripped so it still probes its TypeScript source. */
export function relativeSpecifierCandidates(importer: string, spec: string): string[] {
  if (!spec.startsWith('.')) return []
  const base = path.resolve(path.dirname(importer), spec.replace(/\.(m?js|cjs|jsx)$/, ''))
  const index = INDEX_PROBE_EXTENSIONS.map((ext) => path.join(base, 'index') + ext)
  const namesFolder = spec === '.' || spec === '..' || /[\\/]$/.test(spec) || /[\\/]\.\.?$/.test(spec)
  return namesFolder ? index : [...DIRECT_PROBE_EXTENSIONS.map((ext) => base + ext), ...index]
}

/** Extensions whose relative specifiers are traced, or that Python resolution handles. */
const TS_FAMILY_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.astro'])

/** Languages that have an import syntax but whose specifiers are never resolved to project files, so an importer of one of their files cannot be found. Keyed by extension, labelled by language. */
const UNTRACED_LANGUAGE_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
  ['.go', 'go'], ['.rs', 'rust'], ['.java', 'java'], ['.rb', 'ruby'], ['.rake', 'ruby'], ['.cs', 'c#'], ['.php', 'php'],
  ['.c', 'c'], ['.h', 'c'], ['.cc', 'c++'], ['.cpp', 'c++'], ['.cxx', 'c++'], ['.hpp', 'c++'], ['.hh', 'c++'],
  ['.zig', 'zig'], ['.lua', 'lua'], ['.swift', 'swift'], ['.hs', 'haskell'], ['.kt', 'kotlin'], ['.kts', 'kotlin'], ['.scala', 'scala'], ['.dart', 'dart'],
  ['.sc', 'scala'], ['.sh', 'shell'], ['.bash', 'shell'], ['.zsh', 'shell'], ['.ksh', 'shell'], ['.bats', 'shell'], ['.ps1', 'powershell'], ['.psm1', 'powershell'], ['.psd1', 'powershell'],
  ['.pyi', 'python stub'], ['.bzl', 'starlark'], ['.star', 'starlark'], ['.ruby', 'ruby'], ['.inc', 'php'], ['.hxx', 'c++'], ['.bat', 'batch'], ['.cmd', 'batch'],
  ['.scss', 'sass'], ['.sass', 'sass'], ['.less', 'less'], ['.liquid', 'liquid'], ['.graphql', 'graphql'], ['.gql', 'graphql'],
  ['.ex', 'elixir'], ['.exs', 'elixir'], ['.erl', 'erlang'], ['.hrl', 'erlang'], ['.r', 'r'], ['.mk', 'make'], ['.cmake', 'cmake'],
  ['.tf', 'terraform'], ['.tfvars', 'terraform'], ['.hcl', 'terraform'], ['.mm', 'objective-c'], ['.groovy', 'groovy'], ['.gvy', 'groovy'], ['.gradle', 'groovy'],
  ['.pl', 'perl'], ['.pm', 'perl'], ['.sol', 'solidity'], ['.thrift', 'thrift'], ['.vb', 'visual basic'], ['.bas', 'visual basic'], ['.vbs', 'visual basic'],
  ['.f', 'fortran'], ['.for', 'fortran'], ['.f77', 'fortran'], ['.f90', 'fortran'], ['.f95', 'fortran'], ['.f03', 'fortran'], ['.f08', 'fortran'],
  ['.cbl', 'cobol'], ['.cob', 'cobol'], ['.cpy', 'cobol'], ['.cobol', 'cobol'], ['.jcl', 'jcl'], ['.sas', 'sas'], ['.abap', 'abap'],
  ['.pli', 'pl/i'], ['.pl1', 'pl/i'], ['.rpgle', 'rpg'], ['.sqlrpgle', 'rpg'], ['.pas', 'pascal'], ['.dpr', 'pascal'], ['.dpk', 'pascal'], ['.lpr', 'pascal'],
  ['.s', 'assembly'], ['.asm', 'assembly'], ['.nasm', 'assembly'], ['.nsp', 'natural'], ['.nsn', 'natural'], ['.nss', 'natural'], ['.nsc', 'natural'], ['.nsh', 'natural'],
])

/** The label for TypeScript/JavaScript specifiers that name a project file through a path alias (`@/x`, `~/x`, `#x`), which are not relative and so are not traced. */
const ALIAS_LABEL = 'TypeScript/JavaScript path-alias'

/** The label for a specifier that starts with the name of a package in the same repository but leads to no tracked file. */
const WORKSPACE_LABEL = 'TypeScript/JavaScript workspace-package'

/** The label for a relative specifier in TypeScript/JavaScript that names no tracked file. */
const UNRESOLVED_LABEL = 'TypeScript/JavaScript unresolved-relative'

/** The label under which the count of package.json and tsconfig files left unread at the read cap is kept; its count is files, and it prints as its own phrase. */
const CONFIG_CAP_LABEL = 'config files past the read cap'

/** The declaration-file endings that sit beside a script a relative specifier names. */
const DECLARATION_EXTENSIONS = ['.d.ts', '.d.mts', '.d.cts'] as const

/** A specifier that looks like a project path alias rather than a package name. */
function isAliasSpecifier(spec: string): boolean {
  return spec.startsWith('@/') || spec.startsWith('~/') || spec.startsWith('#') || spec.startsWith('$lib')
}

/** The untraced language of `file` when none of its importers can be found, or null when its importers are traced. */
export function untracedLanguageOf(file: string): string | null {
  return UNTRACED_LANGUAGE_BY_EXTENSION.get(path.extname(file).toLowerCase()) ?? null
}

/** One sentence naming what the graph did not trace, from the label -> file-count map; null when nothing was skipped. The same sentence is printed and put in JSON. */
export function formatUntraced(untraced: ReadonlyMap<string, number>): string | null {
  if (untraced.size === 0) return null
  const parts = [...untraced.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([label, n]) => label === CONFIG_CAP_LABEL
    ? `config files past the ${MAX_CONFIG_FILES}th were not read (${n} skipped), so some package names and path aliases may not resolve`
    : `${label} imports (${n} ${n === 1 ? 'file' : 'files'})`)
  return `not traced: ${parts.join(', ')}; a file reached only that way can look as if nothing imports it`
}

/** The sentence for an `importers` answer about `file`: its language's imports are never traced, or the graph skipped path-alias imports that could reach it. Null when the answer is complete. */
export function untracedNoticeFor(graph: ImportGraph, file: string): string | null {
  const lang = untracedLanguageOf(file)
  if (lang !== null) return `not traced: ${lang} imports are not traced, so the importers of this file cannot be listed`
  if (!TS_FAMILY_EXTENSIONS.has(path.extname(file).toLowerCase())) return null
  const seen = new Map<string, number>()
  for (const label of [ALIAS_LABEL, WORKSPACE_LABEL, UNRESOLVED_LABEL, CONFIG_CAP_LABEL]) {
    const n = graph.untraced.get(label)
    if (n !== undefined) seen.set(label, n)
  }
  return formatUntraced(seen)
}

export interface ImportGraph {
  /** Every git-tracked file considered, in `requireTrackedFiles` order. */
  files: string[]
  /** file -> the project-internal files it imports. Every tracked file has an entry, possibly empty. */
  graph: Map<string, string[]>
  /** file -> the project-internal files that import it. Only files with at least one importer appear. */
  importedBy: Map<string, Set<string>>
  /** Resolve one relative specifier from one file to a tracked project file, or null if it leaves the project. */
  resolve: (fromFile: string, spec: string) => string | null
  /** Label -> number of files whose imports were skipped because that form is not traced (a language, or path aliases). Empty when every import form seen is traced. */
  untraced: Map<string, number>
}

/** Every `from X import a, b` in Python source as the dotted module each name could be (`X.a`, `X.b`), since the plain extractor stops at `X` and a submodule import would otherwise miss its file. */
function pythonFromImportModules(text: string): string[] {
  const out: string[] = []
  const re = /^[ \t]*from\s+([.\w]+)\s+import\s+(\([^)]*\)|[^\n]*)/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const base = m[1] ?? ''
    const list = (m[2] ?? '').replace(/#[^\n]*/g, '').replace(/[()]/g, ' ')
    for (const part of list.split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim() ?? ''
      if (/^\w+$/.test(name)) out.push(base.endsWith('.') ? `${base}${name}` : `${base}.${name}`)
    }
  }
  return out
}

/** Build the internal import graph for `cwd`. Only *relative* specifiers (and Python modules found in the project) become edges; the import forms that are skipped are counted in `untraced`. A bare specifier (`react`, `node:fs`) is external by definition and has no tracked file to point at. A file that cannot be read is skipped rather than aborting the build -- one unreadable file must not erase the whole graph. */
export function buildImportGraph(cwd: string): ImportGraph {
  const files = requireTrackedFiles(cwd)

  // Case-insensitive filesystems (Windows/macOS) treat Foo.ts and foo.ts as the same file, and an import specifier's casing need not match the tracked path's, so membership is checked through foldPath() rather than raw string equality.
  const filesByFoldedPath = new Map<string, string>()
  for (const f of files) filesByFoldedPath.set(foldPath(f), f)

  const rootDir = path.resolve(cwd)
  const probeModule = (base: string): string | null => {
    for (const candidate of [`${base}.py`, path.join(base, '__init__.py')]) {
      const match = filesByFoldedPath.get(foldPath(candidate))
      if (match !== undefined) return match
    }
    return null
  }

  /** Python: a leading-dot specifier starts in the importing folder (one dot) or a parent of it; an absolute dotted name is tried from the importing file's folder, the project root, and `src/` under the root (see the rule below). */
  const resolvePython = (fromFile: string, spec: string): string | null => {
    const dots = /^\.*/.exec(spec)?.[0].length ?? 0
    const parts = spec.slice(dots).split('.').filter((p) => p !== '')
    const fromDir = path.dirname(path.resolve(fromFile))
    if (dots > 0) {
      let base = fromDir
      for (let i = 1; i < dots; i++) base = path.dirname(base)
      return parts.length === 0 ? probeModule(path.join(base, '__init__')) ?? null : probeModule(path.join(base, ...parts))
    }
    if (parts.length === 0) return null
    // Rule: an absolute import resolves from the importer's own folder (a script's folder is on sys.path), the project root and `src/` under it, and from no folder in between, since a package's absolute imports never look inside the package.
    const isPackageDir = (d: string): boolean => filesByFoldedPath.has(foldPath(path.join(d, '__init__.py')))
    const ancestors: string[] = []
    for (let d = path.dirname(fromDir), prev = fromDir; d !== prev && foldPath(d).startsWith(foldPath(rootDir)); prev = d, d = path.dirname(d)) ancestors.push(d)
    // The nearest folder upward that is no package is the import root of the package the importer sits in; a dotted name may also start at any folder between the importer and the project root, a one-part name only at that import root.
    const importRoot = [fromDir, ...ancestors].find((d) => !isPackageDir(d))
    const roots = [fromDir, rootDir, path.join(rootDir, 'src')]
    if (importRoot !== undefined) roots.push(importRoot)
    if (parts.length >= 2) roots.push(...ancestors)
    for (const r of roots) {
      const match = probeModule(path.join(r, ...parts))
      if (match !== null) return match
    }
    return null
  }

  const resolveRelative = (fromFile: string, spec: string): string | null => {
    for (const candidate of relativeSpecifierCandidates(fromFile, spec)) {
      const match = filesByFoldedPath.get(foldPath(candidate))
      if (match !== undefined) return match
    }
    return null
  }
  /** The tracked declaration files (`model.d.ts`) beside the script a relative specifier names (`./model.js`), which a type-only change to either can reach. */
  const declarationCompanions = (fromFile: string, spec: string): string[] => {
    if (!TS_FAMILY_EXTENSIONS.has(path.extname(fromFile).toLowerCase())) return []
    const base = path.resolve(path.dirname(fromFile), spec.replace(/\.(m?js|cjs|jsx)$/, ''))
    return DECLARATION_EXTENSIONS.map((ext) => filesByFoldedPath.get(foldPath(base + ext))).filter((m): m is string => m !== undefined)
  }
  const workspace = buildWorkspaceResolver(files, rootDir, resolveRelative)

  /** Every tracked file `spec` names from `fromFile`: a relative path, a Python module, or a package name or alias a tsconfig or a workspace package.json resolves. */
  const resolveAll = (fromFile: string, spec: string): string[] => {
    const ext = path.extname(fromFile).toLowerCase()
    if (ext === '.py') return [resolvePython(fromFile, spec)].filter((r): r is string => r !== null)
    if (spec.startsWith('.')) return [resolveRelative(fromFile, spec), ...declarationCompanions(fromFile, spec)].filter((r): r is string => r !== null)
    return TS_FAMILY_EXTENSIONS.has(ext) ? workspace.resolveAll(fromFile, spec) : []
  }
  const resolve = (fromFile: string, spec: string): string | null => resolveAll(fromFile, spec)[0] ?? null

  const graph = new Map<string, string[]>()
  const importedBy = new Map<string, Set<string>>()
  const untraced = new Map<string, number>()

  for (const file of files) {
    const fileExt = path.extname(file).toLowerCase()
    // A kind with no import reader, that is no untraced language either, holds nothing the graph could use: keep its entry and skip the read.
    if (!importsMayBeRead(file) && untracedLanguageOf(file) === null && !TS_FAMILY_EXTENSIONS.has(fileExt) && fileExt !== '.py') {
      graph.set(file, [])
      continue
    }
    let text: string
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    const internal: string[] = []
    const specs = extractImports(text, importsExtensionFor(file))
    if (fileExt === '.py') specs.push(...pythonFromImportModules(text))
    const noteUntraced = (label: string): void => { untraced.set(label, (untraced.get(label) ?? 0) + 1) }
    const language = untracedLanguageOf(file)
    const targets = specs.map((spec) => resolveAll(file, spec))
    if (language !== null && specs.length > 0) noteUntraced(language)
    else if (TS_FAMILY_EXTENSIONS.has(fileExt)) {
      if (specs.some((spec, i) => spec.startsWith('.') && targets[i]?.length === 0)) noteUntraced(UNRESOLVED_LABEL)
      if (specs.some((spec, i) => isAliasSpecifier(spec) && targets[i]?.length === 0)) noteUntraced(ALIAS_LABEL)
      if (specs.some((spec, i) => !isAliasSpecifier(spec) && targets[i]?.length === 0 && workspace.namesWorkspacePackage(spec))) noteUntraced(WORKSPACE_LABEL)
    }
    for (const resolved of targets.flat()) {
      if (fileExt === '.py' && resolved === file) continue
      internal.push(resolved)
      let importers = importedBy.get(resolved)
      if (importers === undefined) {
        importers = new Set()
        importedBy.set(resolved, importers)
      }
      importers.add(file)
    }
    graph.set(file, internal)
  }

  const unreadConfigs = workspace.unreadConfigFiles()
  if (unreadConfigs > 0) untraced.set(CONFIG_CAP_LABEL, unreadConfigs)
  return { files, graph, importedBy, resolve, untraced }
}
