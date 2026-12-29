/** Type-resolved reference disambiguation for TypeScript, using the TypeScript compiler API. `read_refs.ts::runRefs` matches references by identifier NAME alone (the `refs` table has no def-site linkage — see `db.ts`'s `refs` schema), so two unrelated symbols sharing a name (two different classes each with a `run()` method) get conflated: a caller of one is reported as a reference to the other. This module adds an opt-in "exact" tier for `.ts`/`.tsx`/`.mts`/ `.cts` symbols: given the symbol's definition site and its name-matched candidate references, it uses `ts.Program` + the type checker's `getSymbolAtLocation` to resolve each candidate's actual bound symbol and keeps only the ones whose declaration falls inside the definition's own [lineStart, lineEnd] span. Takes `typescript` from ts_compiler.ts's lazy require, so a missing/broken install degrades to `null` instead of throwing, and `typescript` never gets bundled into `dist/token-goat.mjs`. Scoping / performance: building a `ts.Program` for a whole project is the exact cost this product exists to avoid paying on every `refs` call. Instead of the project's full tsconfig `include` set, the program's `rootNames` are just the definition file plus the (deduped) set of candidate reference files -- TypeScript still resolves each root's own `import` graph (that is unavoidable: correctly resolving `foo.run()` requires knowing `foo`'s type, which requires loading whatever module declares it), but never touches files outside that reachable closure. On this repo's own ~600-file tree a single-symbol `refs` call with a handful of candidate files type-checks in well under a second (see `tests/ts_refs.test.ts`'s perf-sanity case). As a second guard against a pathologically interconnected project, {@link MAX_CANDIDATE_FILES} caps how many distinct candidate files this tier will attempt before silently falling back to the existing name-based results. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type TsModule from 'typescript'
import type { RefEntry } from './parser_types.js'
import { loadTs } from './ts_compiler.js'

// Above this many distinct candidate files, program construction cost is no longer bounded by "a handful of files near the definition" -- skip the tier and fall back to name-based results rather than risk `refs` becoming slow on a large, densely-interconnected project.
const MAX_CANDIDATE_FILES = 50

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])
const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])

/** True when `filePath`'s extension is a TypeScript source extension (`.ts`/`.tsx`/`.mts`/`.cts`). */
export function isTsPath(filePath: string): boolean {
  return TS_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

export interface ResolveTypedRefsInput {
  /** Absolute (index-normalized) path of the file that DEFINES the symbol. */
  defFile: string
  /** 1-based start line of the definition's span (`SymbolEntry.lineStart`). */
  defLineStart: number
  /** 1-based end line of the definition's span (`SymbolEntry.lineEnd`). */
  defLineEnd: number
  /** The symbol's name, used only as a sanity check that a resolved node's text matches. */
  symbolName: string
  /** Name-matched candidate references to disambiguate (from `queryRefs`). */
  candidates: readonly RefEntry[]
}

/** Filter `input.candidates` down to the ones whose TypeScript-resolved binding actually points at the definition described by `input.defFile`/`defLineStart`/`defLineEnd`. Returns `null` (never throws) when the tier cannot be applied at all -- `typescript` isn't available, the definition isn't a TS file, there are too many distinct candidate files ({@link MAX_CANDIDATE_FILES}), the program can't be built, or the definition's own declaration can't be located in it -- so callers should treat `null` as "fall back to the name-based `candidates` list unchanged", not as "zero references found". A candidate whose own position can't be resolved to an identifier (e.g. tree-sitter/TS parse drift, or a non-TS/JS candidate file) is kept rather than dropped: this tier only ever narrows results by proven type mismatch, never by uncertainty, so a resolution gap degrades toward the old name-based behavior for that one row instead of silently losing a real reference. */
export function resolveTypedRefs(input: ResolveTypedRefsInput, setAside?: TypedSetAside): RefEntry[] | null {
  const ts = loadTs()
  if (ts === null) return null
  if (!isTsPath(input.defFile)) return null

  const candidateFiles = new Set<string>()
  for (const c of input.candidates) candidateFiles.add(c.filePath)
  if (candidateFiles.size > MAX_CANDIDATE_FILES) {
    if (setAside !== undefined) setAside.nameOnly = Math.max(setAside.nameOnly ?? 0, candidateFiles.size)
    return null
  }

  const rootNames = Array.from(new Set([input.defFile, ...candidateFiles]))

  let program: TsModule.Program
  try {
    program = buildScopedProgram(ts, rootNames, input.defFile)
  } catch {
    return null
  }
  return resolveInProgram(ts, program, input, setAside)
}

// A session roots one program per tsconfig at every file its inputs have needed so far, so it trades the per-symbol cap for a cumulative one; an input that would push the roots past this many files falls back to name-based results.
const MAX_BATCH_FILES = 2000

/** {@link resolveTypedRefs} for many definitions at once, through one {@link createTypedRefsSession}, so a scan that would otherwise build one program per symbol (`dead` over a whole project) pays for one. Returns one entry per input, in order, each with the same `null` meaning as {@link resolveTypedRefs}. */
export function resolveTypedRefsBatch(inputs: readonly ResolveTypedRefsInput[], setAside?: TypedSetAside): Array<RefEntry[] | null> {
  return createTypedRefsSession().resolve(inputs, setAside)
}

/** Rows set aside as not calling the definition. `rows` counts every one; `sameFile` and `language` count the rows the name rules set aside (a call in a file with its own same-named definition, a call from a language that cannot call it), and the type checker set aside the rest. */
export interface TypedSetAside {
  rows: number
  sameFile?: number
  language?: number
  /** The most files a name was matched in when the type check was skipped for being over the file limit; the rows for it are name matches only. */
  nameOnly?: number
}

/** A run-scoped typed-refs resolver for a caller that asks in several rounds, such as `impact` expanding one hop at a time. */
export interface TypedRefsSession {
  /** One entry per input, in order, each with the same `null` meaning as {@link resolveTypedRefs}; every entry is `null` when `typescript` is unavailable. */
  resolve(inputs: readonly ResolveTypedRefsInput[], setAside?: TypedSetAside): Array<RefEntry[] | null>
}

interface SessionProgram {
  options: TsModule.CompilerOptions
  host: TsModule.CompilerHost
  roots: Set<string>
  program?: TsModule.Program
  failed: boolean
}

/** A {@link TypedRefsSession} that keeps one program per tsconfig and grows its roots as later rounds need new files. Each rebuild goes through a host that caches every parsed source file, and an already-bound file is not bound again, so a round that adds a few files costs module resolution and the new files' parse rather than a fresh ~600ms program. */
export function createTypedRefsSession(): TypedRefsSession {
  const byConfig = new Map<string, SessionProgram>()
  const configByDir = new Map<string, string>()

  const programFor = (ts: typeof TsModule, defFile: string): SessionProgram => {
    const dir = path.dirname(defFile)
    let configKey = configByDir.get(dir)
    if (configKey === undefined) {
      configKey = ts.findConfigFile(dir, ts.sys.fileExists, 'tsconfig.json') ?? ''
      configByDir.set(dir, configKey)
    }
    let state = byConfig.get(configKey)
    if (state === undefined) {
      const options = scopedOptions(ts, configKey === '' ? undefined : configKey)
      state = { options, host: cachingHost(ts, options), roots: new Set(), failed: false }
      byConfig.set(configKey, state)
    }
    return state
  }

  return {
    resolve(inputs, setAside) {
      const out: Array<RefEntry[] | null> = inputs.map(() => null)
      if (!inputs.some((i) => isTsPath(i.defFile))) return out
      const ts = loadTs()
      if (ts === null) return out
      const groups = new Map<SessionProgram, number[]>()
      inputs.forEach((input, i) => {
        if (!isTsPath(input.defFile)) return
        const state = programFor(ts, input.defFile)
        const group = groups.get(state)
        if (group === undefined) groups.set(state, [i])
        else group.push(i)
      })
      for (const [state, indices] of groups) {
        if (state.failed) continue
        const missing = new Set<string>()
        for (const i of indices) for (const f of rootsOf(inputs[i]!)) if (!state.roots.has(f)) missing.add(f)
        if (missing.size > 0 && state.roots.size + missing.size <= MAX_BATCH_FILES) {
          for (const f of missing) state.roots.add(f)
          try {
            state.program = ts.createProgram({ rootNames: [...state.roots], options: state.options, host: state.host })
          } catch {
            state.failed = true
            continue
          }
        }
        const program = state.program
        if (program === undefined) continue
        for (const i of indices) {
          const input = inputs[i]!
          if (rootsOf(input).some((f) => !state.roots.has(f))) continue
          try {
            out[i] = resolveInProgram(ts, program, input, setAside)
          } catch {
            out[i] = null
          }
        }
      }
      return out
    },
  }
}

/** The files a program must be rooted at to resolve `input`: its definition and every TypeScript or JavaScript candidate file; a candidate in another language is kept unresolved by {@link resolveInProgram}, so it needs no root. */
function rootsOf(input: ResolveTypedRefsInput): string[] {
  const roots = [input.defFile]
  for (const c of input.candidates) if (TS_JS_EXTENSIONS.has(path.extname(c.filePath).toLowerCase())) roots.push(c.filePath)
  return roots
}

/** A compiler host that parses each file once for the life of the session and hands the same SourceFile to every later program. */
function cachingHost(ts: typeof TsModule, options: TsModule.CompilerOptions): TsModule.CompilerHost {
  const host = scopedHost(ts, options) ?? ts.createCompilerHost(options)
  const parse = host.getSourceFile.bind(host)
  const parsed = new Map<string, TsModule.SourceFile | undefined>()
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    if (shouldCreateNewSourceFile === true) return parse(fileName, languageVersionOrOptions, onError, true)
    if (parsed.has(fileName)) return parsed.get(fileName)
    const file = parse(fileName, languageVersionOrOptions, onError, false)
    parsed.set(fileName, file)
    return file
  }
  return host
}

function resolveInProgram(ts: typeof TsModule, program: TsModule.Program, input: ResolveTypedRefsInput, setAside?: TypedSetAside): RefEntry[] | null {
  const checker = program.getTypeChecker()
  const defSourceFile = program.getSourceFile(input.defFile)
  if (defSourceFile === undefined) return null

  const defSymbol = findDeclarationSymbolInRange(
    ts,
    checker,
    defSourceFile,
    input.symbolName,
    input.defLineStart,
    input.defLineEnd,
  )
  if (defSymbol === null) return null

  const out: RefEntry[] = []
  let dropped = 0
  for (const ref of input.candidates) {
    if (!TS_JS_EXTENSIONS.has(path.extname(ref.filePath).toLowerCase())) {
      out.push(ref)
      continue
    }
    const sourceFile = program.getSourceFile(ref.filePath)
    if (sourceFile === undefined) {
      out.push(ref)
      continue
    }
    const matches = refMatchesDefinition(ts, checker, sourceFile, ref, input.symbolName, defSymbol)
    if (matches === null || matches) out.push(ref)
    else dropped += 1
  }
  if (setAside !== undefined) setAside.rows += dropped
  return out
}

/** Builds a `ts.Program` rooted at exactly `rootNames` (the definition file plus its name-matched candidate reference files), using the nearest `tsconfig.json` above `defFile` for compiler options (module resolution, path aliases, `jsx`, etc.) if one exists, falling back to a permissive default set otherwise. `fileNames`/`include` from that tsconfig are intentionally NOT used as the root set -- only its `options` -- so this never balloons into a whole-project program; TypeScript still follows `rootNames`' own `import`/`require` graph as needed to type them, which is unavoidable for correct resolution (see module doc). */
function buildScopedProgram(
  ts: typeof TsModule,
  rootNames: readonly string[],
  searchFrom: string,
): TsModule.Program {
  const options = scopedOptions(ts, ts.findConfigFile(path.dirname(searchFrom), ts.sys.fileExists, 'tsconfig.json'))
  const host = scopedHost(ts, options)
  if (host === undefined) return ts.createProgram({ rootNames: [...rootNames], options })
  return ts.createProgram({ rootNames: [...rootNames], options, host })
}

/** The compiler options a scoped program uses: permissive defaults, overlaid by the project's tsconfig at `configPath` when one exists and parses. */
function scopedOptions(ts: typeof TsModule, configPath: string | undefined): TsModule.CompilerOptions {
  const options: TsModule.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: false,
    skipLibCheck: true,
    noEmit: true,
    resolveJsonModule: true,
    esModuleInterop: true,
  }

  if (configPath !== undefined) {
    try {
      const raw = ts.readConfigFile(configPath, ts.sys.readFile)
      if (raw.error === undefined) {
        const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, path.dirname(configPath))
        Object.assign(options, parsed.options)
      }
    } catch {
      // Malformed/unreadable tsconfig.json -- keep the permissive defaults above rather than fail the whole tier over an unrelated config problem.
    }
  }
  // noEmit must stay true regardless of what the project's own tsconfig says -- this program is only ever used for type resolution, never for emitting output.
  options.noEmit = true
  return options
}

/** A compiler host that skips JSDoc parsing where the installed TypeScript allows it, or undefined to keep the default host. */
function scopedHost(ts: typeof TsModule, options: TsModule.CompilerOptions): TsModule.CompilerHost | undefined {
  // Parsing every JSDoc comment in every file the program pulls in is pure waste here: this tier only ever asks the checker whether two identifiers resolve to the same declaration, and never reads a doc comment or reports a diagnostic. Skipping it in .ts files takes program construction from ~700ms to ~600ms on this repo, with the same 626 files loaded. ParseForTypeErrors rather than ParseNone so JSDoc in plain .js files, where it is the only place a type can be declared, is still parsed. The enum arrived in TypeScript 5.3 and typescript is an optional dependency, so an older install just keeps the default host.
  const jsDocParsingMode = ts.JSDocParsingMode?.ParseForTypeErrors
  if (jsDocParsingMode === undefined) return undefined
  const host = ts.createCompilerHost(options)
  host.jsDocParsingMode = jsDocParsingMode
  return host
}

/** Finds the symbol bound to the declaration name inside `sourceFile` whose own line falls within `[lineStart, lineEnd]` (1-based, inclusive) and whose identifier text is `name`. Returns `null` if no such declaration identifier is found. */
function findDeclarationSymbolInRange(
  ts: typeof TsModule,
  checker: TsModule.TypeChecker,
  sourceFile: TsModule.SourceFile,
  name: string,
  lineStart: number,
  lineEnd: number,
): TsModule.Symbol | null {
  let found: TsModule.Symbol | null = null

  const visit = (node: TsModule.Node): void => {
    if (found !== null) return
    if (ts.isIdentifier(node) && node.text === name) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
      if (line >= lineStart && line <= lineEnd && isDeclarationName(ts, node)) {
        const symbol = checker.getSymbolAtLocation(node)
        if (symbol !== undefined) {
          found = symbol
          return
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

/** True when `node` is the NAME identifier of a declaration (not a reference/use of it). */
function isDeclarationName(ts: typeof TsModule, node: TsModule.Identifier): boolean {
  const parent = node.parent as TsModule.Node | undefined
  if (parent === undefined) return false
  if (
    (ts.isClassDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent)) &&
    parent.name === node
  ) {
    return true
  }
  return false
}

/** Resolves the identifier matching `ref` inside `sourceFile` and returns whether its bound symbol's declaration(s) include `defSymbol`. Returns `null` (rather than `false`) when the position can't be resolved to a matching identifier at all, so the caller treats it as "uncertain, keep the candidate" instead of "proven mismatch, drop it". */
function refMatchesDefinition(
  ts: typeof TsModule,
  checker: TsModule.TypeChecker,
  sourceFile: TsModule.SourceFile,
  ref: RefEntry,
  symbolName: string,
  defSymbol: TsModule.Symbol,
): boolean | null {
  const line0 = ref.line - 1
  if (line0 < 0 || line0 >= sourceFile.getLineStarts().length) return null
  let position: number
  try {
    position = sourceFile.getPositionOfLineAndCharacter(line0, ref.col)
  } catch {
    return null
  }

  // One row stands for every call of the name on its line (extractRefs keeps one per name and line), so the row belongs to this definition when ANY of them binds to it, and is a proven mismatch only when all of them do not.
  const direct = findIdentifiersNearPosition(ts, sourceFile, line0, position, symbolName)
  const nodes = direct.length > 0 ? direct : findAliasedIdentifiersNearPosition(ts, sourceFile, line0, position, symbolName)
  if (nodes.length === 0) return null
  let uncertain = false
  for (const node of nodes) {
    const verdict = identifierMatchesDefinition(ts, checker, node, defSymbol)
    if (verdict === true) return true
    if (verdict === null) uncertain = true
  }
  return uncertain ? null : false
}

/** Whether the declaration the identifier `node` resolves to is `defSymbol`'s declaration; `null` when that cannot be decided from this program. */
function identifierMatchesDefinition(ts: typeof TsModule, checker: TsModule.TypeChecker, node: TsModule.Identifier, defSymbol: TsModule.Symbol): boolean | null {
  // In `return { widget, other }` the identifier `widget` is both a property name and a use of the value, and getSymbolAtLocation hands back the PROPERTY symbol, which matches no definition and so drops the ref. Measured: `refs m.ts::widget` answered "No references found" for a file that plainly references it, while the byte-identical JavaScript answered correctly -- only .ts paths route through this checker (isTsPath in read_commands.ts), so the two languages disagreed about the same construct. getShorthandAssignmentValueSymbol is the TypeScript API's own answer to exactly this question.
  let symbol =
    ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node)
  if (symbol === undefined) return null
  if (symbol.flags & ts.SymbolFlags.Alias) {
    try {
      symbol = checker.getAliasedSymbol(symbol)
    } catch {
      // Unresolvable alias (e.g. ambient/global) -- fall through and compare the alias symbol itself, which will simply fail to match rather than throw.
    }
  }
  if (symbol === defSymbol) return true

  const declarations = symbol.getDeclarations() ?? []
  // An import whose module the ad-hoc program cannot resolve (a workspace package specifier like '@x/core') aliases to the checker's declaration-less "unknown" symbol. That says nothing about which definition the call reaches, so it is undecidable rather than a mismatch.
  if (declarations.length === 0 && String(symbol.escapedName) === 'unknown') return null
  const defDeclarations = defSymbol.getDeclarations() ?? []
  for (const d of declarations) {
    for (const dd of defDeclarations) {
      if (d === dd) return true
    }
  }
  const destructured = declarations.find((d): d is TsModule.BindingElement => ts.isBindingElement(d))
  if (destructured !== undefined) return destructuredMatchesDefinition(ts, checker, destructured, defSymbol)
  // A `super.` call runs the ancestor's own body, so it never reaches the override that replaces that body.
  if (ts.isPropertyAccessExpression(node.parent) && node.parent.expression.kind === ts.SyntaxKind.SuperKeyword) return false
  const ancestor = isAncestorMember(ts, checker, declarations, defDeclarations)
  if (ancestor !== false) return ancestor
  // A sibling package imported by name resolves to its built .d.ts, never the source declaration the definition is: the row stays when that .d.ts belongs to the definition's own package (same package.json name), and a library or third-party .d.ts is still a mismatch.
  const defPackage = packageNameAbove(defDeclarations[0]?.getSourceFile().fileName)
  if (defPackage !== undefined && defDeclarations.every((d) => !d.getSourceFile().isDeclarationFile) && declarations.some((d) => d.getSourceFile().isDeclarationFile && packageNameAbove(d.getSourceFile().fileName) === defPackage)) return null
  return false
}

// limit: the cache holds one entry per folder asked about and is dropped at 2000 entries; revisit-when: a project with more folders than that asks about them all in one run.
const packageNameCache = new Map<string, string | null>()

/** The `name` of the nearest package.json above `file` (undefined when none names one or the file is damaged), looked up once per folder. */
function packageNameAbove(file: string | undefined): string | undefined {
  if (file === undefined) return undefined
  const visited: string[] = []
  let dir = path.dirname(file)
  let found: string | null = null
  for (;;) {
    const hit = packageNameCache.get(dir)
    if (hit !== undefined) {
      found = hit
      break
    }
    visited.push(dir)
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) {
      try {
        const name = (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: unknown }).name
        found = typeof name === 'string' && name !== '' ? name : null
      } catch {
        found = null
      }
      break
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (packageNameCache.size > 2000) packageNameCache.clear()
  for (const d of visited) packageNameCache.set(d, found)
  return found ?? undefined
}

/** A call to a name bound by `const { f } = await import('./m.js')` reaches the property `f` of that module, not the local variable; resolve the property to its declaration and compare. Returns null (keep the row) when the checker cannot name the property. */
function destructuredMatchesDefinition(ts: typeof TsModule, checker: TsModule.TypeChecker, element: TsModule.BindingElement, defSymbol: TsModule.Symbol): boolean | null {
  const pattern = element.parent
  if (!ts.isObjectBindingPattern(pattern)) return null
  const key = element.propertyName ?? element.name
  if (!ts.isIdentifier(key)) return null
  let property: TsModule.Symbol | undefined
  try {
    property = checker.getTypeAtLocation(pattern).getProperty(key.text)
    if (property !== undefined && property.flags & ts.SymbolFlags.Alias) property = checker.getAliasedSymbol(property)
  } catch {
    return null
  }
  if (property === undefined) return null
  if (property === defSymbol) return true
  const declarations = property.getDeclarations() ?? []
  if (declarations.length === 0) return null
  const defDeclarations = defSymbol.getDeclarations() ?? []
  return declarations.some((d) => defDeclarations.includes(d))
}

/** Whether a class or interface in `defDeclarations` inherits from one that declares one of `declarations`. */
function isAncestorMember(ts: typeof TsModule, checker: TsModule.TypeChecker, declarations: readonly TsModule.Declaration[], defDeclarations: readonly TsModule.Declaration[]): boolean {
  const owners = new Set<TsModule.Node>()
  for (const d of declarations) {
    if (ts.isClassLike(d.parent) || ts.isInterfaceDeclaration(d.parent)) owners.add(d.parent)
  }
  for (const dd of defDeclarations) {
    const parent = dd.parent
    if (!ts.isClassLike(parent) && !ts.isInterfaceDeclaration(parent)) continue
    for (const ancestor of ancestorDeclarations(ts, checker, parent)) {
      if (owners.has(ancestor)) return true
    }
  }
  return false
}

/** The class and interface declarations `decl` inherits from through extends or implements, at any depth. */
function ancestorDeclarations(ts: typeof TsModule, checker: TsModule.TypeChecker, decl: TsModule.ClassLikeDeclaration | TsModule.InterfaceDeclaration): Set<TsModule.Node> {
  const found = new Set<TsModule.Node>()
  const pending: Array<TsModule.ClassLikeDeclaration | TsModule.InterfaceDeclaration> = [decl]
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const clause of current.heritageClauses ?? []) {
      for (const heritage of clause.types) {
        for (const inherited of declarationsOfExpression(ts, checker, heritage.expression)) {
          if (!(ts.isClassLike(inherited) || ts.isInterfaceDeclaration(inherited)) || found.has(inherited)) continue
          found.add(inherited)
          pending.push(inherited)
        }
      }
    }
  }
  return found
}

/** The declarations an expression names, following an import alias to the declaration it re-exports. */
function declarationsOfExpression(ts: typeof TsModule, checker: TsModule.TypeChecker, expr: TsModule.Expression): readonly TsModule.Declaration[] {
  let symbol = checker.getSymbolAtLocation(expr)
  if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
    try {
      symbol = checker.getAliasedSymbol(symbol)
    } catch {
      return []
    }
  }
  return symbol?.getDeclarations() ?? []
}

/** Every identifier at or after `position` on the line that is a local name `name` was imported under (`import { name as local }`), or an empty list when the file aliases no such import or none of its local names sit there. `extractRefs` records a use of the alias under the imported name, so the identifier on that line is the alias and not `name` itself; resolving it follows the import to the definition, where a property of the same spelling resolves to something else and drops the row. */
function findAliasedIdentifiersNearPosition(
  ts: typeof TsModule,
  sourceFile: TsModule.SourceFile,
  line0: number,
  position: number,
  name: string,
): TsModule.Identifier[] {
  const out: TsModule.Identifier[] = []
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      if (element.propertyName === undefined || element.propertyName.text !== name) continue
      out.push(...findIdentifiersNearPosition(ts, sourceFile, line0, position, element.name.text))
    }
  }
  return out.sort((a, b) => a.getStart(sourceFile) - b.getStart(sourceFile))
}

/** Finds every identifier matching `name` at or after `position` on source line `line0` (0-based), leftmost first. `refs`' recorded (line, col) is the START of the enclosing expression the extractor matched (e.g. for `foo.run()` it is `foo`'s column, not `run`'s -- see `extractRefs`/`calleeName` in `parser.ts`, whose `record(name, node)` passes the whole call-expression node, not the callee identifier), so this can't require the position to land exactly inside the target identifier's span. Instead it scans every identifier on that line whose text matches `name` and whose start is at or after `position`. `extractRefs` keeps one row per (name, line) (see the `seen` set there), so a line with two calls of the name (`Promise.all([db.close(), queue.close()])`) has one row and several identifiers, and the caller has to ask about each. */
function findIdentifiersNearPosition(
  ts: typeof TsModule,
  sourceFile: TsModule.SourceFile,
  line0: number,
  position: number,
  name: string,
): TsModule.Identifier[] {
  const lineStarts = sourceFile.getLineStarts()
  const lineStart = lineStarts[line0]
  const lineEnd = line0 + 1 < lineStarts.length ? (lineStarts[line0 + 1] as number) : sourceFile.text.length
  if (lineStart === undefined) return []

  const found: TsModule.Identifier[] = []
  const visit = (node: TsModule.Node): void => {
    const start = node.getStart(sourceFile)
    if (node.getEnd() < lineStart || start >= lineEnd) return
    if (ts.isIdentifier(node) && node.text === name && start >= position && start < lineEnd) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found.sort((a, b) => a.getStart(sourceFile) - b.getStart(sourceFile))
}
