/** `token-goat dep-docs <package>` — surgical read for an installed npm dependency. Same "narrow slice instead of a whole-file/whole-directory dump" philosophy as `symbol`/`read`/`section`/`outline`/`skeleton` (see `read_commands.ts`), applied to the question "how do I use this library" instead of "what does this file contain". Rather than an agent doing a raw Read/Grep sweep across `node_modules/<package>/`'s README, `package.json`, and type declarations, this extracts exactly the three things that are cheap and reliable to pull from an arbitrary installed package: 1. The README (most npm packages document their API there). 2. A handful of `package.json` fields worth surfacing (description, version, entry points). 3. If a `.d.ts` file is resolvable (bundled in the package, or via a companion `@types/<package>` install), a compact one-line-per-declaration signature outline of its top-level exported declarations — mirrors `read_commands.ts::runSkeleton`'s one-line-per-symbol format (kind + name + first line of body/signature), not a full-body dump. Takes the `typescript` compiler API from `ts_compiler.ts`, as `ts_refs.ts` does, so a missing/broken install degrades to "no declaration outline" instead of throwing, and it never gets statically bundled into `dist/token-goat.mjs`. Unlike `ts_refs.ts`, no `ts.Program`/type checker is needed here — `.d.ts` declarations never contain bodies, so a single `ts.createSourceFile` syntactic parse of the one file is enough to list its top-level exports. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { dirExists, displaySafeText, displaySafeJson } from './paths.js'
import type TsModule from 'typescript'
import { resolveProjectRoot } from './project.js'
import { loadConfig } from './config.js'
import { decodeSource, stripBom } from './encoding.js'
import { trimToBudget, capJsonRows, estimateTokens, type JsonRowCapResult } from './overflow_guard.js'
import { recordStat, savedTokensFromBytes } from './stats.js'
import { suggestPackageNames } from './util_suggest.js'
import { PER_FILE_COUNTERFACTUAL_CEILING } from './util.js'
import { loadTs } from './ts_compiler.js'
import { guardAndFenceFileText } from './fence_cap.js'
import { fileExists } from './read_commands.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { redactSecrets } from './secret_redact.js'
import { fenceFileFieldIfMatched, fenceJsonStrings, fenceWithMatches } from './untrusted_fence.js'
import { scanForInjectionPatterns, UNTRUSTED_FILE_TAG } from './injection_scan.js'
import { readDenial } from './read_deny.js'

// ---- filesystem helpers -------------------------------------------------------

function readFileTextOrNull(p: string): string | null {
  // A dependency file the host's Read rules deny is left out of the answer; the check never throws.
  if (readDenial(p) !== null) return null
  try {
    return decodeSource(fs.readFileSync(p))
  } catch {
    return null
  }
}

/** A directory, or a symlink or junction that resolves to one (npm link and pnpm install packages that way). */
function isDirectoryEntry(parent: string, entry: fs.Dirent): boolean {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return fs.statSync(path.join(parent, entry.name)).isDirectory()
  } catch {
    return false
  }
}

/** Every installed package name directly under `nodeModulesDir` (top-level plus scoped `@scope/name`). */
function listInstalledPackageNames(nodeModulesDir: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true })
  } catch {
    return []
  }
  const names: string[] = []
  for (const entry of entries) {
    if (!isDirectoryEntry(nodeModulesDir, entry) || entry.name.startsWith('.')) continue
    if (entry.name.startsWith('@')) {
      let scoped: fs.Dirent[]
      try {
        scoped = fs.readdirSync(path.join(nodeModulesDir, entry.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const s of scoped) {
        if (isDirectoryEntry(path.join(nodeModulesDir, entry.name), s)) names.push(`${entry.name}/${s.name}`)
      }
      continue
    }
    names.push(entry.name)
  }
  return names
}

// ---- README resolution ---------------------------------------------------------

const README_NAME_RE = /^readme(\.(md|markdown|txt))?$/i

function findReadmeFile(pkgDir: string): string | null {
  const direct = findReadmeIn(pkgDir)
  if (direct !== null) return direct
  return findReadmeIn(path.join(pkgDir, 'docs'))
}

function findReadmeIn(dir: string): string | null {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  const matches = entries.filter((e) => e.isFile() && README_NAME_RE.test(e.name))
  if (matches.length === 0) return null
  // Prefer README.md over extensionless README over README.txt.
  const rank = (name: string): number => {
    if (/\.md$|\.markdown$/i.test(name)) return 0
    if (/\.txt$/i.test(name)) return 2
    return 1
  }
  matches.sort((a, b) => rank(a.name) - rank(b.name))
  return path.join(dir, (matches[0] as fs.Dirent).name)
}

// ---- types (.d.ts) resolution ---------------------------------------------------

interface TypesLocation {
  path: string
  source: 'bundled' | '@types'
}

/** npm's `@types/<name>` package directory name for a (possibly scoped) package name. */
function typesPackageDirName(pkgName: string): string {
  if (pkgName.startsWith('@')) {
    const rest = pkgName.slice(1)
    const slash = rest.indexOf('/')
    if (slash === -1) return rest
    return `${rest.slice(0, slash)}__${rest.slice(slash + 1)}`
  }
  return pkgName
}

/** Recursively finds a `"types"` string anywhere under one `exports` target. */
function findTypesInTarget(target: unknown, depth = 0): string | undefined {
  if (depth > 4 || typeof target !== 'object' || target === null) return undefined
  const obj = target as Record<string, unknown>
  if (typeof obj['types'] === 'string') return obj['types']
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') continue
    const found = findTypesInTarget(v, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** The first plain string leaf under one `exports` target, in key order. */
function firstStringLeaf(target: unknown, depth = 0): string | undefined {
  if (typeof target === 'string') return target
  if (depth > 4 || typeof target !== 'object' || target === null) return undefined
  for (const v of Object.values(target as Record<string, unknown>)) {
    const found = firstStringLeaf(v, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** The declaration file named by a package.json `exports` map: the main entry first (its `types`, else the sibling declaration file of its entry), sub-paths last. */
function findTypesInExports(exportsField: unknown): string | undefined {
  const toDts = (entry: string): string => entry.replace(/\.[cm]?[jt]s$/, '.d.ts')
  if (typeof exportsField === 'string') return toDts(exportsField)
  if (typeof exportsField !== 'object' || exportsField === null) return undefined
  const obj = exportsField as Record<string, unknown>
  const keys = Object.keys(obj)
  const isSubpathMap = keys.some((k) => k.startsWith('.'))
  const main = isSubpathMap ? obj['.'] : obj
  const mainTypes = findTypesInTarget(main)
  if (mainTypes !== undefined) return mainTypes
  const mainEntry = firstStringLeaf(main)
  if (mainEntry !== undefined) return toDts(mainEntry)
  if (!isSubpathMap) return undefined
  for (const k of keys) {
    if (k === '.') continue
    const found = findTypesInTarget(obj[k])
    if (found !== undefined) return found
  }
  return undefined
}

function resolveTypesLocation(pkgDir: string, pkgJson: Record<string, unknown>, nodeModulesDir: string, pkgName: string): TypesLocation | null {
  const declared =
    (typeof pkgJson['types'] === 'string' ? pkgJson['types'] : undefined) ??
    (typeof pkgJson['typings'] === 'string' ? pkgJson['typings'] : undefined) ??
    findTypesInExports(pkgJson['exports'])

  if (declared !== undefined) {
    const candidates = [declared, declared.endsWith('.d.ts') ? declared : `${declared}.d.ts`, declared.replace(/\.[cm]?[jt]s$/, '.d.ts')]
    for (const c of candidates) {
      const p = path.join(pkgDir, c)
      if (fileExists(p)) return { path: p, source: 'bundled' }
    }
  }

  // Common convention: an `index.d.ts` sitting beside the main entry with no explicit "types"/"typings" field declaring it.
  const main = typeof pkgJson['main'] === 'string' ? (pkgJson['main'] as string) : 'index.js'
  const mainDts = path.join(pkgDir, main.replace(/\.[cm]?js$/, '.d.ts'))
  if (fileExists(mainDts)) return { path: mainDts, source: 'bundled' }
  const indexDts = path.join(pkgDir, 'index.d.ts')
  if (fileExists(indexDts)) return { path: indexDts, source: 'bundled' }

  // Companion @types/<package> package.
  const typesDirName = typesPackageDirName(pkgName)
  const typesPkgDir = path.join(nodeModulesDir, '@types', typesDirName)
  const typesPkgJsonRaw = readFileTextOrNull(path.join(typesPkgDir, 'package.json'))
  if (typesPkgJsonRaw !== null) {
    try {
      const typesPkgJson = JSON.parse(typesPkgJsonRaw) as Record<string, unknown>
      const entry =
        (typeof typesPkgJson['types'] === 'string' ? typesPkgJson['types'] : undefined) ??
        (typeof typesPkgJson['main'] === 'string' ? typesPkgJson['main'] : undefined) ??
        'index.d.ts'
      // Same three-candidate strategy as the bundled-types `declared` resolution above: an entry falling back to `main` commonly names a .js/.mjs/.cjs/.ts sibling of the real .d.ts (e.g. "main": "foo.js" whose real declaration file is "foo.d.ts"), not a name that already ends in .d.ts or that .d.ts can simply be appended to -- appending alone produced the non-existent "foo.js.d.ts" and silently fell through to a hardcoded "index.d.ts" guess that is equally wrong for a non-"index" main, reporting no types found even though the real declaration file was sitting right there.
      const entryCandidates = [entry, entry.endsWith('.d.ts') ? entry : `${entry}.d.ts`, entry.replace(/\.[cm]?[jt]s$/, '.d.ts')]
      for (const c of entryCandidates) {
        const entryPath = path.join(typesPkgDir, c)
        if (fileExists(entryPath)) return { path: entryPath, source: '@types' }
      }
    } catch {
      // Malformed @types package.json -- fall through to the plain index.d.ts guess below.
    }
    const fallback = path.join(typesPkgDir, 'index.d.ts')
    if (fileExists(fallback)) return { path: fallback, source: '@types' }
  }

  return null
}

// ---- .d.ts signature outline -----------------------------------------------------

export interface DeclarationRow {
  kind: string
  name: string
  line: number
  signature: string
}

const MAX_SIGNATURE_CHARS = 200

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '')?.trim() ?? ''
  return line.length > MAX_SIGNATURE_CHARS ? `${line.slice(0, MAX_SIGNATURE_CHARS - 3)}...` : line
}

function isExportedStatement(ts: typeof TsModule, node: TsModule.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false
  const mods = ts.getModifiers(node)
  return mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false
}

/** One-line-per-declaration outline of a `.d.ts` file's top-level exported declarations, mirroring `read_commands.ts::runSkeleton`'s format. */
export function extractDtsOutline(filePath: string, content: string): DeclarationRow[] | null {
  const ts = loadTs()
  if (ts === null) return null

  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const rows: DeclarationRow[] = []

  const push = (kind: string, name: string, node: TsModule.Node): void => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
    rows.push({ kind, name, line, signature: firstLine(node.getText(sourceFile)) })
  }

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && isExportedStatement(ts, stmt)) {
      push('function', stmt.name.text, stmt)
    } else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined && isExportedStatement(ts, stmt)) {
      push('class', stmt.name.text, stmt)
    } else if (ts.isInterfaceDeclaration(stmt) && isExportedStatement(ts, stmt)) {
      push('interface', stmt.name.text, stmt)
    } else if (ts.isTypeAliasDeclaration(stmt) && isExportedStatement(ts, stmt)) {
      push('type', stmt.name.text, stmt)
    } else if (ts.isEnumDeclaration(stmt) && isExportedStatement(ts, stmt)) {
      push('enum', stmt.name.text, stmt)
    } else if (ts.isModuleDeclaration(stmt) && isExportedStatement(ts, stmt)) {
      push('namespace', stmt.name.getText(sourceFile), stmt)
    } else if (ts.isVariableStatement(stmt) && isExportedStatement(ts, stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) push('const', decl.name.text, decl)
      }
    } else if (ts.isExportAssignment(stmt)) {
      push(stmt.isExportEquals === true ? 'export=' : 'export default', '(default)', stmt)
    } else if (ts.isExportDeclaration(stmt)) {
      // A re-export has no export modifier: name each listed binding, or the module a star re-export takes its names from.
      const clause = stmt.exportClause
      if (clause === undefined) {
        push('export *', stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '', stmt)
      } else if (ts.isNamespaceExport(clause)) {
        push('export * as', clause.name.text, stmt)
      } else {
        // The signature is the specifier's own text plus its module, never the statement's first line, which for a long list is one shared line printed against every name.
        const from = stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier) ? ` from ${echoedValue(stmt.moduleSpecifier.text)}` : ''
        for (const specifier of clause.elements) {
          const line = sourceFile.getLineAndCharacterOfPosition(specifier.getStart(sourceFile)).line + 1
          const own = `export { ${specifier.getText(sourceFile)} }${from}`
          rows.push({ kind: 'export', name: specifier.name.text, line, signature: own.length > MAX_SIGNATURE_CHARS ? `${own.slice(0, MAX_SIGNATURE_CHARS - 3)}...` : own })
        }
      }
    }
  }

  return rows
}

// ---- overflow guarding ------------------------------------------------------------

function guardReadmeField(text: string, budgetTokens: number, reserveTokens: number): { text: string; truncated: boolean } {
  const cfg = loadConfig()
  if (!cfg.overflow_guard.enabled) return { text, truncated: false }
  const trimmed = trimToBudget(text, budgetTokens, 'dep-docs', { reserveTokens })
  return { text: trimmed, truncated: trimmed !== text }
}

/** {@link fenceFileFieldIfMatched} without the `injection_detected` stat, for sizing a candidate output that is not the one printed. */
function measureFileField(text: string): string {
  const redacted = redactSecrets(text).text
  let matches: string[]
  try {
    matches = scanForInjectionPatterns(redacted)
  } catch {
    matches = []
  }
  return matches.length > 0 ? fenceWithMatches(redacted, matches, UNTRUSTED_FILE_TAG) : displaySafeText(redacted)
}

function guardDeclarationRows(rows: readonly DeclarationRow[], budgetTokens: number): JsonRowCapResult<DeclarationRow> {
  const cfg = loadConfig()
  if (!cfg.overflow_guard.enabled) return { items: [...rows], truncated: false, totalCount: rows.length }
  return capJsonRows(rows, budgetTokens)
}

function recordDepDocsStat(fullSourceBytes: number, emittedText: string, packageName: string): void {
  const emittedBytes = Buffer.byteLength(emittedText, 'utf8')
  const bytesSaved = Math.max(1, fullSourceBytes - emittedBytes)
  recordStat('dep_docs', bytesSaved, savedTokensFromBytes(bytesSaved), undefined, packageName)
}

// ---- public entry point ------------------------------------------------------

export interface DepDocsOptions {
  packageName: string
  json?: boolean
  /** Project root `packageName` resolves `node_modules/` against. Defaults to `process.cwd()`. */
  projectRoot?: string
}

export interface DepDocsResult {
  text: string
  code: number
}

/** The folder from `base` up to the project root (never above it) whose node_modules holds `packageName`, as Node resolves it; the root when none does, so a not-found message names the root's node_modules. */
function nearestInstalledFolder(base: string, root: string, packageName: string): string {
  const rel = path.relative(root, base)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return root
  let dir = base
  for (;;) {
    if (fileExists(path.join(dir, 'node_modules', packageName, 'package.json'))) return dir
    if (path.relative(root, dir) === '') return root
    const parent = path.dirname(dir)
    if (parent === dir) return root
    dir = parent
  }
}

export function runDepDocs(opts: DepDocsOptions): DepDocsResult {
  const base = path.resolve(opts.projectRoot ?? process.cwd())
  const root = resolveProjectRoot({ project: base })
  const nodeModulesDir = path.join(nearestInstalledFolder(base, root, opts.packageName), 'node_modules')
  const pkgDir = path.join(nodeModulesDir, opts.packageName)
  const pkgJsonPath = path.join(pkgDir, 'package.json')

  if (!dirExists(pkgDir) || !fileExists(pkgJsonPath)) {
    const known = listInstalledPackageNames(nodeModulesDir)
    const suggestions = suggestPackageNames(opts.packageName, known)
    // Package names come from node_modules, which is third-party by definition, and the requested name is echoed back in token-goat's own sentence.
    const hint = suggestions.length > 0 ? ` (did you mean: ${suggestions.map(displaySafeText).join(', ')}?)` : ''
    return { text: `Package ${echoedValue(opts.packageName)} not found under ${displaySafeText(nodeModulesDir)}${hint}`, code: 1 }
  }

  const pkgJsonDenial = readDenial(pkgJsonPath)
  if (pkgJsonDenial !== null) return { text: `[tg] ${pkgJsonDenial}`, code: 1 }
  const pkgJsonRaw = fs.readFileSync(pkgJsonPath, 'utf8')
  let pkgJson: Record<string, unknown>
  try {
    pkgJson = JSON.parse(stripBom(pkgJsonRaw)) as Record<string, unknown>
  } catch (e) {
    return { text: `Malformed package.json for ${echoedValue(opts.packageName)}: ${displaySafeText(e instanceof Error ? e.message : String(e))}`, code: 1 }
  }

  const name = typeof pkgJson['name'] === 'string' ? (pkgJson['name'] as string) : opts.packageName
  const version = typeof pkgJson['version'] === 'string' ? (pkgJson['version'] as string) : null
  const description = typeof pkgJson['description'] === 'string' ? (pkgJson['description'] as string) : null
  const main = typeof pkgJson['main'] === 'string' ? (pkgJson['main'] as string) : null

  const readmeFile = findReadmeFile(pkgDir)
  const readmeRaw = readmeFile !== null ? (readFileTextOrNull(readmeFile) ?? '') : ''
  // A README is the package publisher's text, so it is redacted before the cap can cut a secret short of its pattern.
  const readme = redactSecrets(readmeRaw).text

  const typesLocation = resolveTypesLocation(pkgDir, pkgJson, nodeModulesDir, opts.packageName)
  const typescriptAvailable = loadTs() !== null
  const dtsContent = typesLocation !== null ? readFileTextOrNull(typesLocation.path) : null
  const declarations = dtsContent !== null ? extractDtsOutline(typesLocation?.path ?? '', dtsContent) : null

  const fullSourceBytes =
    (readmeFile !== null ? Math.min(Buffer.byteLength(readmeRaw, 'utf8'), PER_FILE_COUNTERFACTUAL_CEILING) : 0) +
    Math.min(Buffer.byteLength(pkgJsonRaw, 'utf8'), PER_FILE_COUNTERFACTUAL_CEILING) +
    (dtsContent !== null ? Math.min(Buffer.byteLength(dtsContent, 'utf8'), PER_FILE_COUNTERFACTUAL_CEILING) : 0)

  if (opts.json === true) {
    // README and declarations share ONE overflow_guard.max_tokens budget for the combined JSON payload (matching the text path's single trimToBudget() pass over the whole assembled string, src/dep_docs.ts below). Budgeting each field against the full max_tokens independently would let their combined output run up to ~2x the configured ceiling.
    const cfg = loadConfig()
    const maxTokens = cfg.overflow_guard.max_tokens
    // `shrink` is the tokens the serialized envelope (JSON escaping, the keys, a fence's notice) spent beyond the raw fields, held back from both fields' budgets.
    const build = (shrink: number, field: (text: string) => string): string => {
      const readmeField = readmeFile !== null ? guardReadmeField(readme, maxTokens, shrink) : null
      const readmeTokensUsed = readmeField !== null ? estimateTokens(readmeField.text) : 0
      const remainingBudget = Math.max(0, maxTokens - shrink - readmeTokensUsed)
      const declCap = declarations !== null ? guardDeclarationRows(declarations, remainingBudget) : null
      const payload = {
        package: name,
        version,
        description,
        main,
        packageJsonPath: pkgJsonPath,
        readme:
          readmeField !== null
            ? { file: readmeFile as string, text: readmeField.text, truncated: readmeField.truncated }
            : null,
        types:
          typesLocation !== null ? { entry: typesLocation.path, source: typesLocation.source } : null,
        typescriptAvailable,
        declarations:
          declCap !== null ? { items: declCap.items, truncated: declCap.truncated, totalCount: declCap.totalCount } : null,
      }
      // Every string here is the publisher's (package.json fields, README, declaration signatures) or a path, so each is fenced where the scan flags it.
      return displaySafeJson(fenceJsonStrings(payload, field))
    }
    // The cap bounds the raw fields, but the output is the serialized envelope, which escaping and a fence grow. Measure what would print, re-cap with the overshoot held back, and stop when it fits, as guardThenFence does for text.
    let shrink = 0
    if (cfg.overflow_guard.enabled) {
      for (let pass = 0; pass < 8; pass++) {
        const excess = estimateTokens(build(shrink, measureFileField)) - maxTokens
        if (excess <= 0) break
        shrink += excess
      }
    }
    const text = build(shrink, fenceFileFieldIfMatched)
    recordDepDocsStat(fullSourceBytes, text, opts.packageName)
    return { text, code: 0 }
  }

  // Name, version, description and entry point are all fields of a dependency's own package.json.
  const lines: string[] = [`# ${displaySafeText(name)}${version !== null ? `  v${displaySafeText(version)}` : ''}`]
  if (description !== null) lines.push(displaySafeText(description))
  lines.push('')
  lines.push(`Package: ${displaySafeText(pkgDir)}`)
  if (main !== null) lines.push(`Main: ${displaySafeText(main)}`)

  if (typesLocation !== null) {
    lines.push(`Types: ${displaySafeText(typesLocation.path)}  (${typesLocation.source})`)
    if (!typescriptAvailable) lines.push('  (declaration outline not extracted: typescript compiler API not installed)')
  } else if (!typescriptAvailable) {
    lines.push('Types: not extracted (typescript compiler API not installed)')
  } else {
    lines.push('Types: none found (no bundled .d.ts, no companion @types package)')
  }

  if (declarations !== null) {
    lines.push('')
    lines.push(`## Type declarations (${declarations.length})`)
    for (const d of declarations) {
      lines.push(`  ${d.line.toString().padStart(6)}  ${displaySafeText(d.kind).padEnd(10)}  ${displaySafeText(d.name)}  ${displaySafeText(d.signature)}`)
    }
  }

  lines.push('')
  if (readmeFile !== null) {
    lines.push(`## README (${readmeFile})`)
    lines.push('')
    lines.push(readme)
  } else {
    lines.push('## README')
    lines.push('(none found)')
  }

  // The whole listing is fenced: its header and declaration rows are the publisher's package.json and .d.ts, and its README the publisher's prose.
  const text = guardAndFenceFileText(lines.join('\n'), 'dep-docs')
  recordDepDocsStat(fullSourceBytes, text, opts.packageName)
  return { text, code: 0 }
}
