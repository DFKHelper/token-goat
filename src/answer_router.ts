/** `token-goat answer` -- a deterministic question router. Classifies a plain-English question to one of a small set of high-precision intents, resolves the question's subject against the index (is it a symbol? is it a file?), and delegates in-process to the existing command that already answers that intent. No model call, no inference, no file bodies. The routing rule is precision over recall: a question that does not match an intent confidently, or whose subject does not resolve to a real index row, is refused with a reason and a suggested command rather than answered approximately. An answer the agent trusts and stops checking is far more expensive than a refusal it can act on. */

import { isAbsolute } from 'node:path'
import { getFileEntry, querySymbols } from './index_reader.js'
import { isIgnoredIndexPath } from './baseline.js'
import { indexedFilesNamed } from './indexed_file_names.js'
import { keepAllowedRows } from './read_deny.js'
import { displaySafeText, toDisplayPath } from './paths.js'
import { resolveSpecPath } from './spec_path.js'
import { ambiguityPicks, isCDeclarationRow, resolveSymbolSpec } from './read_spec.js'
import type { SymbolEntry } from './parser_types.js'
import { resolveProjectRoot } from './project.js'
import { runCallers, runImpact } from './graph_commands.js'
import { runTestFor } from './graph_analysis.js'
import { runDeps } from './graph_inspection.js'
import { runExports, runImports } from './read_inspect.js'
import { runSymbol } from './read_symbol.js'
import { runBrief } from './read_brief.js'
import { runSection } from './read_section.js'
import { estimateBudget } from './pack.js'
import { extractErrorMessage, isTestOnlyPathRule } from './util.js'
import { formatTerminalHit, searchWithNearRetry } from './search/search_cli.js'
import type { SearchChannel } from './search/types.js'
import { emit, emitErr } from './emit.js'
import { type AnswerRoute, recordStat } from './stats.js'
import { formatCommandError } from './command_error.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { redactReadText } from './fence_cap.js'

export interface AnswerOptions {
  question: string
}

/** Emitted for every refusal so the caller always gets a reason and a next step, never a bare failure. The prefix `cannot answer deterministically:` is parsed by scripts/eval-retrieval.ts (a refusal is stderr carrying it with an empty stdout), so a second command rides after it as `; or: <alternative>` and the prefix never moves. */
export function refusal(why: string, suggestion: string, alternative?: string): string {
  return `cannot answer deterministically: ${why}; try: ${suggestion}${alternative === undefined ? '' : `; or: ${alternative}`}`
}

export type AnswerIntent = 'where' | 'callers' | 'tests' | 'exports' | 'imports' | 'importers' | 'impact' | 'explain'

/** Questions that must refuse even when they name a resolvable symbol. These ask for judgement, intent, runtime behaviour, or a reading of a body -- none of which any index row can answer. This guard runs before intent matching precisely because the over-firing case is a judgement question that happens to contain a symbol name ("why does foldPath normalize", "is foldPath correct"). */
const JUDGEMENT_PATTERNS: readonly RegExp[] = [
  /\bwhy\b/i,
  /\bshould (?:i|we|it|this|that)\b/i,
  /^(?:is|are|does|do|did|can|could|would|will|has|have)\b/i,
  /^(?:explain|describe|summari[sz]e|review|assess|evaluate|compare|analy[sz]e)\b/i,
  /^how\b/i,
  /\bwhat(?:'s| is)? (?:the )?(?:bug|issue|problem|point|difference)\b/i,
  /\bwhat(?:'s| is) wrong\b/i,
  /\bat runtime\b/i,
  /\bwhat value\b/i,
  /\breturns? when\b/i,
  // Only a word of its own: `better-sqlite3`, `utils.safe` and a quoted `best` are names, not a request for judgement.
  /(?<![\w\-.'"`])(?:correct|incorrect|buggy|broken|safe|unsafe|better|worse|best)(?![\w\-'"`]|\.\w)/i,
]

interface IntentRule {
  intent: AnswerIntent
  re: RegExp
}

/** Intent patterns, matched against the whitespace-normalized, question-mark-stripped question. Each must capture the subject in group 1, and each is anchored at both ends so a question that merely contains one of these phrases inside a longer sentence does not match -- a partial match is the over-firing shape this router exists to avoid. */
const INTENT_RULES: readonly IntentRule[] = [
  { intent: 'callers', re: /^who calls (.+)$/i },
  { intent: 'callers', re: /^what calls (.+)$/i },
  { intent: 'callers', re: /^callers of (.+)$/i },
  { intent: 'callers', re: /^call ?-?sites of (.+)$/i },
  { intent: 'callers', re: /^(?:all )?(.+) call ?-?sites$/i },
  { intent: 'callers', re: /^(?:who|what) uses (.+)$/i },

  { intent: 'tests', re: /^wh(?:at|ich) tests? (?:covers?|exercises?|tests?|touch(?:es)?) (.+)$/i },
  { intent: 'tests', re: /^tests? for (.+)$/i },
  { intent: 'tests', re: /^test coverage (?:for|of) (.+)$/i },

  { intent: 'exports', re: /^what does (.+) export$/i },
  { intent: 'exports', re: /^exports of (.+)$/i },
  { intent: 'exports', re: /^(.+) exports$/i },

  // The reverse direction: the files that import X, as opposed to what X imports.
  { intent: 'importers', re: /^(?:what|who|which (?:files?|modules?)) imports? (.+)$/i },
  { intent: 'importers', re: /^importers of (.+)$/i },
  // Only the `which files`/`which modules` form: `what depends on X` stays with impact below, which already answers a file subject with its importers.
  { intent: 'importers', re: /^which (?:files?|modules?) depends? on (.+)$/i },

  { intent: 'imports', re: /^what does (.+) import$/i },
  { intent: 'imports', re: /^imports of (.+)$/i },
  // The bare form is the commoner of the pair in the captured corpus (34 hits vs 15 for `X exports`). It is only safe alongside file-only subject resolution for this intent: with a symbol fallback, the corpus lines `Add imports` and `Update imports` resolve `Add`/`Update` to whatever same-named symbol sorts first.
  { intent: 'imports', re: /^(.+) imports$/i },

  { intent: 'impact', re: /^what breaks if (.+) changes?$/i },
  { intent: 'impact', re: /^what breaks if (?:i|we|you) chang(?:e|ed) (.+)$/i },
  { intent: 'impact', re: /^what breaks when (?:i|we|you) chang(?:e|ed) (.+)$/i },
  { intent: 'impact', re: /^what breaks when (.+) chang(?:es|ed)$/i },
  { intent: 'impact', re: /^what depends on (.+)$/i },
  { intent: 'impact', re: /^what(?:'s| is) impacted by (?:changing )?(.+)$/i },
  { intent: 'impact', re: /^blast radius of (?:changing )?(.+)$/i },
  { intent: 'impact', re: /^impact of (?:changing )?(.+)$/i },

  // Only the two phrasings that cannot be read as a judgement question; `how does X work` and `explain X` stay refused by JUDGEMENT_PATTERNS.
  { intent: 'explain', re: /^what does (.+) do$/i },
  { intent: 'explain', re: /^what(?:'s| is) (.+) for$/i },

  { intent: 'where', re: /^where(?:'s| is) (.+) (?:defined|declared)$/i },
  // Ahead of the bare `where is X`, which would otherwise capture `the code for X` as a four-word subject and refuse it.
  { intent: 'where', re: /^(?:where(?:'s| is) )?(?:the )?(?:code|source|definition|implementation) (?:for|of) (.+)$/i },
  { intent: 'where', re: /^where(?:'s| is) (.+)$/i },
  { intent: 'where', re: /^where does (.+) live$/i },
]

export interface Classification {
  intent: AnswerIntent
  subject: string
  /** The second question of `where is X defined and <rest>`, with `it`, `this` and `that` already read as the subject. */
  rest?: string
}

const DEFINED_AND_REST = /^(where(?:'s| is) .+? (?:defined|declared)) (?:and|then) (.+)$/i

/** Collapses runs of whitespace and drops trailing question marks so every pattern below can use literal single spaces, which is what keeps them free of the ambiguous-quantifier backtracking the repo's regexp lint rejects. Also strips a leading imperative framing verb: agents overwhelmingly phrase a question as an instruction to themselves ("Check env.ts exports"), and 2,388 of the 25,425 distinct questions captured from a real session transcript open with "Check " alone. The verb carries no subject and no intent, so removing it widens recall without widening the match. */
export function normalizeQuestion(question: string): string {
  const collapsed = question.replace(/\s+/g, ' ').trim().replace(/[?\s]+$/, '')
  // Retrieval verbs only. An edit verb (`add`, `update`, `wire`, `patch`, `fix`) is deliberately absent: stripping it would turn "Add imports" -- an instruction to write code -- into a query about a file named `Add`. `read` is included because it is the single most common lead-in on retrieval-shaped lines in the captured corpus, and its edit-instruction cases carry multi-word subjects that subject resolution refuses anyway. The article is peeled only as part of the verb, so a bare "the blast radius of X" is untouched: the captured corpus writes it as "Measure the blast radius of ...", where the article belongs to the framing and not to the question. A `me` after the verb goes with it, so "show me the source for X" reads as "source for X".
  return collapsed.replace(/^(?:check|show|list|find|get|print|inspect|read|locate|verify|measure|view|trace|identify) (?:me )?(?:the |a |an )?/i, '')
}

/** True when the question asks for judgement, intent, or runtime behaviour, which no index row can answer. Checked before intent matching, and reported as its own refusal reason so the caller is not told "no intent matched" about a question that matched one. */
export function isJudgementQuestion(rawQuestion: string): boolean {
  const question = normalizeQuestion(rawQuestion)
  return JUDGEMENT_PATTERNS.some((p) => p.test(question))
}

/** Returns the matched intent and raw subject text, or null when nothing matches confidently. */
export function classify(rawQuestion: string): Classification | null {
  const question = normalizeQuestion(rawQuestion)
  if (isJudgementQuestion(question)) return null
  const two = DEFINED_AND_REST.exec(question)
  if (two?.[1] !== undefined && two[2] !== undefined) {
    const first = classify(two[1])
    if (first !== null && first.intent === 'where') return { ...first, rest: two[2].replace(/\b(?:it|this|that)\b/gi, () => first.subject) }
  }
  for (const rule of INTENT_RULES) {
    const m = rule.re.exec(question)
    if (m && m[1] !== undefined) {
      const subject = normalizeSubject(m[1])
      if (subject.length > 0) return { intent: rule.intent, subject }
    }
  }
  return null
}

/** Strips the decoration agents put around a subject (quotes, backticks, a leading article) without touching the identifier itself. */
export function normalizeSubject(raw: string): string {
  let s = raw.trim()
  // Peel quotes and punctuation in a loop, not in a fixed order: a subject arrives as `` `foldPath`, `` about as often as `` `foldPath` ``, and a single quote-then-punctuation pass leaves the backtick attached, so the identifier never resolves.
  for (;;) {
    const next = s.replace(/^[`'"]+/, '').replace(/[`'".,;:!]+$/, '').trim()
    if (next === s) break
    s = next
  }
  s = s.replace(/^(?:the|a|an) /i, '')
  // A kind word after one name (`the foo function`) is decoration; two words before it are left alone.
  s = s.replace(/^(\S+) (?:function|class|method)$/i, '$1')
  return s.trim()
}

/** One definition of an ambiguous subject and the `Parent.name` / `@line` spelling that picks it alone. */
export interface DefinitionPick {
  file: string
  qualifier: string
  /** Set on a C or C++ row that only declares the function: its line. */
  declarationLine?: number
  /** Set by {@link soleNonTestDef} on the one definition chosen beside declarations: the note that names them. */
  declaredAt?: string
}

/** A pick for one candidate row, marking a body-less C or C++ declaration. */
function toPick(p: { candidate: SymbolEntry; qualifier: string }): DefinitionPick {
  return { file: p.candidate.filePath, qualifier: p.qualifier, ...(isCDeclarationRow(p.candidate) ? { declarationLine: p.candidate.lineStart } : {}) }
}

export type ResolvedSubject =
  | { kind: 'symbol'; name: string; file: string; qualifier?: string }
  | { kind: 'ambiguous-defs'; subject: string; picks: DefinitionPick[] }
  | { kind: 'file'; path: string }
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'symbol-only'; name: string; file: string }

/** Which table the subject is looked up in first, and whether the other one is allowed at all. `symbol-first` -- `where`/`callers`/`impact`: these ask about a definition, so a symbol wins and a file is the fallback (the router then refuses, naming `outline`). `file-first` -- `tests`: `what tests cover config` means the file, `what tests cover foldPath` means the symbol, and both have to work, so the file interpretation leads and the symbol backs it up. `file-only` -- `exports`/`imports`: these are module-level properties, and a symbol subject is a category error rather than a thing to redirect. Resolving them symbol-first is what made `Check config exports` answer about src/bridges/openclaw_install.ts, because a same-named symbol sorted first and the intent then followed it to ITS defining file: measured over the 32 distinct subjects the captured corpus uses with this shape, 12 of the 14 that resolved were wrong. */
export type SubjectMode = 'symbol-first' | 'file-first' | 'file-only'

/** Page size for the scan in {@link resolveSymbolHit}. Not a cap: the scan pages until it finds a hit or the index runs out. */
const SYMBOL_SCAN_PAGE = 200

/** One indexed symbol with this exact name in this project, never one in a vendored, generated, or tool-metadata tree. Deliberately paged rather than filtered from a single capped query. Ignored trees sort FIRST under `querySymbols`'s `ORDER BY file_path` -- `node_modules/` and `.git/` both come before `src/` -- so they are exactly the rows that fill the front of any page, and a fixed cap followed by a filter would report "no such symbol" for a symbol that is plainly there. That is not hypothetical: this project's index holds 147 rows named `constructor` under `node_modules/` from six files alone. Paging until a hit or exhaustion has no such blind spot, and costs one extra query only when a project really has that much vendored code indexed. */
function resolveSymbolHit(subject: string, rootDir: string): { name: string; file: string } | null {
  for (let offset = 0; ; offset += SYMBOL_SCAN_PAGE) {
    const rows = querySymbols({ name: subject, rootDir, limit: SYMBOL_SCAN_PAGE, offset })
    if (rows.length === 0) return null
    const hit = rows.find((r) => !isIgnoredIndexPath(r.filePath, rootDir))
    if (hit) return { name: hit.name, file: hit.filePath }
    if (rows.length < SYMBOL_SCAN_PAGE) return null
  }
}

/** Every indexed definition of exactly this name in this project, outside vendored, generated, and tool-metadata trees. Paged to exhaustion for the same reason as {@link resolveSymbolHit}: ignored trees sort first, so a capped page would miss real rows. */
function collectSymbolDefs(subject: string, rootDir: string): SymbolEntry[] {
  const defs: SymbolEntry[] = []
  for (let offset = 0; ; offset += SYMBOL_SCAN_PAGE) {
    const rows = querySymbols({ name: subject, rootDir, limit: SYMBOL_SCAN_PAGE, offset })
    for (const r of rows) if (!isIgnoredIndexPath(r.filePath, rootDir)) defs.push(r)
    if (rows.length < SYMBOL_SCAN_PAGE) return defs
  }
}

/** The subject read as one exact indexed path, outside vendored trees. */
function exactFileHit(subject: string, rootDir: string): ResolvedSubject | null {
  const entry = getFileEntry(resolveSpecPath(subject))
  return entry && !isIgnoredIndexPath(entry.filePath, rootDir) ? { kind: 'file', path: entry.filePath } : null
}

/** The subject read as a file: an exact path, else the project's file list matched by basename ("config.ts") or by extensionless stem ("config"). Several matches is reported as ambiguity rather than resolved by picking one, which would be a confident wrong answer. The match runs over the `files` table rather than over symbol rows: `files` is the authoritative list of what is indexed (a file with no extracted symbols has no symbol rows at all), it needs one query instead of a capped path-suffix scan, and it makes the candidate set independent of how many symbols each file happens to contain. */
function resolveFileHit(subject: string, rootDir: string): ResolvedSubject | null {
  const exact = exactFileHit(subject, rootDir)
  if (exact) return exact
  if (subject.includes('/') || subject.includes('\\')) return null

  // A denied file is not a candidate: an ambiguity refusal or a suggested command would print its path.
  const paths = keepAllowedRows(indexedFilesNamed(subject, rootDir), (p) => p)
  if (paths.length === 0) return null
  if (paths.length === 1 && paths[0] !== undefined) return { kind: 'file', path: paths[0] }
  return { kind: 'ambiguous', candidates: paths }
}

/** Looks the subject up in the index, in the order `mode` prescribes. Returns null when the subject is in neither table -- the router then refuses rather than falling back to a fuzzy or semantic match and presenting it as fact. Vendored dependency trees are excluded on every path: this repo indexes 6 files under node_modules, and unfiltered they answered "where is worker" with a pdfjs type declaration and "who calls worker" with a line of pdf.mjs. */
export function resolveSubject(subject: string, mode: SubjectMode = 'symbol-first'): ResolvedSubject | null {
  // Every lookup is scoped to THIS project. The symbols table is machine-wide, so an unscoped name query answers from whichever project happens to sort first: asking this repo "where does normalizePath live" resolved to a JavaScript file in an unrelated website checkout, and "tests for runWorker" to a scratch repro script on another drive. Both were confident, both were wrong, and neither was visible to a test whose index only ever holds one project.
  const rootDir = resolveProjectRoot({ project: process.cwd() })

  // Split on the LAST `::` by index rather than a regex: a Windows drive-letter path makes a lazy leading group ambiguous, and the file side is the part that may legitimately contain a colon.
  const sep = subject.lastIndexOf('::')
  if (sep > 0 && sep + 2 < subject.length) {
    const file = resolveSpecPath(subject.slice(0, sep))
    const symbolPart = subject.slice(sep + 2)
    const hit = querySymbols({ filePath: file, name: symbolPart, rootDir, limit: 1 })[0]
    if (hit && !isIgnoredIndexPath(hit.filePath, rootDir)) return { kind: 'symbol', name: hit.name, file: hit.filePath }
    // A `Class.method` (or `name@line`) subject names no row by its literal text; resolve it the way `read`, `brief` and `callers` do, so the delegate gets a spec that picks the same one definition.
    if (!symbolPart.includes('.') && !/@\d+$/.test(symbolPart)) return null
    const resolution = resolveSymbolSpec(subject, undefined, rootDir)
    if (resolution?.kind === 'ok' && !isIgnoredIndexPath(resolution.entry.filePath, rootDir)) return { kind: 'symbol', name: resolution.entry.name, file: resolution.entry.filePath, qualifier: symbolPart }
    if (resolution?.kind === 'ambiguous') return { kind: 'ambiguous-defs', subject, picks: ambiguityPicks(resolution.symbol, resolution.candidates).map(toPick) }
    return null
  }

  // A subject holding whitespace is no symbol name and no basename, but it can be a path with a space in it (`"src dir/big file.ts"`), which only an exact lookup answers.
  if (/\s/.test(subject)) return exactFileHit(subject, rootDir)

  if (mode === 'symbol-first') {
    const hit = resolveSymbolHit(subject, rootDir)
    if (hit) return { kind: 'symbol', name: hit.name, file: hit.file }
    return resolveFileHit(subject, rootDir)
  }

  const file = resolveFileHit(subject, rootDir)
  if (file) return file

  const hit = resolveSymbolHit(subject, rootDir)
  if (!hit) return null
  // `file-only`: the subject names a symbol and nothing else, so say so and point at the command that does take a symbol, rather than silently answering about the symbol's defining file.
  return mode === 'file-first'
    ? { kind: 'symbol', name: hit.name, file: hit.file }
    : { kind: 'symbol-only', name: hit.name, file: hit.file }
}

/** Intents whose delegate takes a file path; a symbol subject resolves to its defining file. */
const FILE_INTENTS: ReadonlySet<AnswerIntent> = new Set<AnswerIntent>(['tests', 'exports', 'imports', 'importers'])

/** The phrasing that re-asks a file intent about one specific path, for the ambiguous refusal's next step. */
const FILE_INTENT_PHRASE: Readonly<Partial<Record<AnswerIntent, string>>> = { tests: 'tests for', exports: 'exports of', imports: 'imports of', importers: 'importers of' }

/** Refuses a symbol question whose subject has several definitions, naming each as the `file::Parent.name` (or `@line`) spelling that re-asks it for exactly that definition. */
function refuseAmbiguousDefs(subject: string, picks: DefinitionPick[], rootDir: string, command: 'brief' | 'callers' | 'impact'): number {
  // The file is a label built from the indexed path, so under strict it stays readable; a container's name is stored file text and can be a credential, so it is redacted where it is listed. The command offered is the first pick that needed no redaction, else an outline of the first pick's file, since a spec naming a placeholder resolves to nothing.
  const pairs = picks.map((p) => {
    const file = toDisplayPath(rootDir, p.file)
    return { file, spec: `${file}::${p.qualifier}` }
  })
  const runnable = pairs.find((p) => redactReadText(p.spec, [p.file]) === p.spec)?.spec
  const shown = pairs.slice(0, 5).map((p) => redactReadText(p.spec, [p.file]))
  const more = pairs.length - shown.length
  const outline = `token-goat outline ${viaArg(toDisplayPath(rootDir, picks[0]?.file ?? ''))}`
  return refuse('ambiguous', `${echoedValue(subject)} has ${pairs.length} definitions in this project (${shown.join(', ')}${more > 0 ? `, +${more} more` : ''})`, runnable !== undefined ? `token-goat ${command} ${quotedArg(runnable)}` : outline, runnable !== undefined ? outline : `token-goat search ${quotedArg(subject)} -p`)
}

/** Refuses a tests question on a bare name defined in several non-test files, naming each file with the question that asks for it alone. */
function refuseAmbiguousTestsFor(subject: string, files: string[], rootDir: string): number {
  const shown = files.slice(0, 5).map((f) => displaySafeText(toDisplayPath(rootDir, f)))
  const more = files.length - shown.length
  // One runnable command per file, joined as `refusal` joins its own: `try: first; or: next; or: ...; or: search`.
  const commands = shown.map((display) => `token-goat answer ${quotedArg(`tests for ${display}`)}`)
  const [first = '', ...rest] = commands
  return refuse('ambiguous', `${echoedValue(subject)} has ${files.length} definitions in this project (${shown.join(', ')}${more > 0 ? `, +${more} more` : ''})`, first, [...rest, `token-goat search ${quotedArg(subject)} -p`].join('; or: '))
}

/** The bare name's definitions as pickable specs. */
function picksFor(subject: string, defs: SymbolEntry[]): DefinitionPick[] {
  return ambiguityPicks(subject, defs).map(toPick)
}

/** The one definition a bare name keeps once its definitions in test files are set aside, or null when none or several remain. A name defined once in source and again in a test (a helper, a fixture, a stub of the same name) is not ambiguous to the person asking: the test copy exists to exercise the real one. */
function soleNonTestDef(picks: DefinitionPick[], rootDir: string): DefinitionPick | null {
  const kept = picks.filter((p) => !isTestOnlyDefPath(rootDir, p.file))
  if (kept.length > 1) {
    // One definition beside body-less C or C++ declarations is the definition, and the declarations are named in a note.
    const defining = kept.filter((p) => p.declarationLine === undefined)
    const declared = kept.filter((p) => p.declarationLine !== undefined)
    const only = defining[0]
    const first = declared[0]
    if (defining.length === 1 && only !== undefined && first !== undefined) {
      const more = declared.length > 1 ? ` (+${declared.length - 1} more)` : ''
      return { ...only, declaredAt: displaySafeText(`declared at ${toDisplayPath(rootDir, first.file)}:${first.declarationLine ?? 0}${more}`) }
    }
  }
  return kept.length === 1 ? (kept[0] ?? null) : null
}

/** Test-only path by the shared list of what a test file is (util.ts), read narrowly: only Go and Python suffixes count as _test, so go_test.ts is product code, and test_ counts only in Python. */
export function isTestOnlyPath(p: string): boolean {
  return isTestOnlyPathRule(p)
}

/** Test-only by the project-relative path; a path outside rootDir is never test-only, by any ancestor. */
function isTestOnlyDefPath(rootDir: string, p: string): boolean {
  const rel = toDisplayPath(rootDir, p)
  return !isAbsolute(rel) && isTestOnlyPath(rel)
}

/** The note naming a symbol whose every definition sits in a test file; null when one does not. */
function testOnlyDefsNote(name: string, rootDir: string): string | null {
  const defs = collectSymbolDefs(name, rootDir)
  if (defs.length === 0 || !defs.every((d) => isTestOnlyDefPath(rootDir, d.filePath))) return null
  const paths = [...new Set(defs.map((d) => displaySafeText(toDisplayPath(rootDir, d.filePath))))]
  const more = paths.length - 5
  return `defined only in test files: ${paths.slice(0, 5).join(', ')}${more > 0 ? `, +${more} more` : ''}`
}

/** A word bash and PowerShell both pass on as written: no whitespace, no shell syntax, no `,` (PowerShell's array operator, which turns `a,b` into two arguments) and no leading `@` (PowerShell splatting). */
const PLAIN_ARG = /^(?!@)[A-Za-z0-9_./=:@+-]+$/

/** A path or name argument in a `via:` line or a refusal's suggested command: bare while it holds only characters no shell treats specially, so the common line stays a command that splits on spaces into its own argv, and quoted otherwise, so `src/my file.ts` stays one argument and `src/(group)/a.ts` or a `$ref` symbol reaches the command as written. */
function viaArg(value: string): string {
  return PLAIN_ARG.test(value) ? value : quotedArg(value)
}

/** Routes a callers or impact question to the one definition the subject names: a `file::symbol` subject or a name with exactly one definition in this project. Several definitions refuse, and the delegate always receives the resolved `file::symbol` spec, since a bare name makes the graph command pick whichever definition it likes while the `via:` line claims the one resolved here. */
function answerGraph(intent: 'callers' | 'impact', subject: string, resolved: { name: string; file: string; qualifier?: string }, rootDir: string): number {
  let target = resolved
  let declaredAt: string | undefined
  if (!subject.includes('::')) {
    const defs = collectSymbolDefs(resolved.name, rootDir)
    if (defs.length > 1) {
      const picks = picksFor(subject, defs)
      const sole = soleNonTestDef(picks, rootDir)
      if (sole === null) return refuseAmbiguousDefs(subject, picks, rootDir, intent)
      target = { name: resolved.name, file: sole.file, qualifier: sole.qualifier }
      declaredAt = sole.declaredAt
    }
  }
  const spec = `${toDisplayPath(rootDir, target.file)}::${target.qualifier ?? target.name}`
  const shown = displaySafeText(spec)
  if (intent === 'callers') {
    emit(`via: token-goat callers ${viaArg(shown)} --limit ${ANSWER_DELEGATE_LIMIT}`)
    if (declaredAt !== undefined) emit(declaredAt)
    return routed('callers', runCallers({ symbol: spec, limit: ANSWER_DELEGATE_LIMIT }))
  }
  emit(`via: token-goat impact ${viaArg(shown)} --top ${ANSWER_DELEGATE_LIMIT}`)
  if (declaredAt !== undefined) emit(declaredAt)
  return routed('impact', runImpact({ symbol: spec, top: ANSWER_DELEGATE_LIMIT }))
}

/** Briefs one definition, noting it when only test files define it; ambiguous names refuse. */
function answerExplain(question: string, subject: string, rootDir: string): number | UnresolvedIdentifier {
  let target: { name: string; file: string; qualifier?: string } | null = null
  let declaredAt: string | undefined
  if (subject.includes('::')) {
    const r = resolveSubject(subject)
    if (r?.kind === 'symbol') target = { name: r.name, file: r.file, ...(r.qualifier !== undefined ? { qualifier: r.qualifier } : {}) }
    if (r?.kind === 'ambiguous-defs') return refuseAmbiguousDefs(subject, r.picks, rootDir, 'brief')
  } else if (!/\s/.test(subject)) {
    const defs = collectSymbolDefs(subject, rootDir)
    const picks = defs.length > 1 ? picksFor(subject, defs) : []
    const sole = soleNonTestDef(picks, rootDir)
    if (defs.length > 1 && sole === null) return refuseAmbiguousDefs(subject, picks, rootDir, 'brief')
    const lone = defs.length === 1 ? defs[0] : undefined
    declaredAt = sole?.declaredAt
    target = sole !== null ? { name: subject, file: sole.file, qualifier: sole.qualifier } : lone !== undefined ? { name: lone.name, file: lone.filePath } : null
    if (target === null) {
      const file = resolveSubject(subject, 'file-only')
      if (file?.kind === 'file') return refuseFileNeedsSymbol(subject, 'explain', toDisplayPath(rootDir, file.path))
      if (file?.kind === 'ambiguous') {
        const first = toDisplayPath(rootDir, file.candidates[0] ?? '')
        return refuse('ambiguous', `${echoedValue(subject)} names ${file.candidates.length} files in this project`, `token-goat outline ${viaArg(first)}`, `token-goat search ${quotedArg(subject)} -p`)
      }
    }
  }
  if (target === null) return unresolvedIdentifier(question, subject, 'an indexed symbol')
  const spec = `${toDisplayPath(rootDir, target.file)}::${target.qualifier ?? target.name}`
  emit(`via: token-goat brief ${viaArg(displaySafeText(spec))} --limit ${ANSWER_DELEGATE_LIMIT}`)
  if (declaredAt !== undefined) emit(declaredAt)
  const testNote = testOnlyDefsNote(target.name, rootDir)
  if (testNote !== null) emit(testNote)
  return routed('brief', runBrief({ spec, limit: ANSWER_DELEGATE_LIMIT, projectRoot: rootDir }))
}

/** Row cap the router puts on every symbol-intent delegate, so an answer stays smaller than the file it exists to save you from reading. Measured against this repo's own index: `callers normalizePath` (500+ refs) emits 24,274 bytes unbounded versus 21,091 for src/paths.ts itself, and 878 bytes at 20 rows; `impact` and `symbol` already default to 20 at the CLI, so this is the bound the whole router shares. Every `via:` line names the flag that reproduces the window it printed, and the delegate discloses whatever it withheld. */
export const ANSWER_DELEGATE_LIMIT = 20

/** See {@link SubjectMode}: `exports`/`imports` are module-level and take no symbol, `tests` accepts either with the file reading first, everything else is about a definition. */
function subjectModeFor(intent: AnswerIntent): SubjectMode {
  if (intent === 'exports' || intent === 'imports' || intent === 'importers') return 'file-only'
  return intent === 'tests' ? 'file-first' : 'symbol-first'
}

/** Why {@link runAnswer} refused, as booked in the detail of its `answer:refused` ledger row. */
type RefusalReason = 'empty' | 'judgement' | 'no-intent' | 'unresolved' | 'ambiguous' | 'symbol-only' | 'file-needs-symbol' | 'size-unavailable'

/** Routes booked. limit: ANSWER_ROUTES (stats.ts) lacks tokens, section; revisit-when: both are added. */
type BookedRoute = AnswerRoute | 'tokens' | 'section'

/** Books one `answer:<route>` row: `route` is the command the `via:` line names, or `refused`; `outcome` is the delegate's result or the refusal reason. Zero bytes and zero tokens, since the delegate books its own saving under its own kind; this row is what says the call came through the router and how it ended. The question text is never stored. */
function recordAnswer(route: BookedRoute, outcome: string): void {
  recordStat(`answer:${route}`, 0, 0, undefined, outcome)
}

/** Every refusal names two next commands, `try: <suggestion>; or: <alternative>`, so the caller can pick one without a further turn of asking which. */
function refuse(reason: RefusalReason, why: string, suggestion: string, alternative: string): number {
  recordAnswer('refused', reason)
  emitErr(formatCommandError(refusal(why, suggestion, alternative)))
  return 1
}

/** Books the route taken and passes the delegate's exit code through. A nonzero code is kept as `exit N` rather than folded into `answered`, since the delegate ran but found nothing or failed. */
function routed(route: Exclude<BookedRoute, 'refused'>, code: number): number {
  recordAnswer(route, code === 0 ? 'answered' : `exit ${code}`)
  return code
}

/** A subject that is no indexed symbol or file but is shaped like an identifier, so `search` is worth running on it before giving up. The async entry point runs that search; the sync one refuses. */
interface UnresolvedIdentifier {
  subject: string
  question: string
  what: string
}

/** What the inline search for an unresolved identifier covers: the three channels that match names and text without loading the embedding model, which keeps the answer quick and the same on every run. `semantic` stays the first suggestion in the refusal, for the concept questions this search cannot help with. */
const ANSWER_SEARCH_CHANNELS: ReadonlyArray<SearchChannel> = ['symbol', 'heading', 'text']

/** Hits the inline search returns, the same bound spirit as {@link ANSWER_DELEGATE_LIMIT}; the `via:` line names it so the window reproduces. */
const ANSWER_SEARCH_LIMIT = 10

/** One identifier or file name: a letter, `_` or `$` first, then word characters, `$`, `.` or `-`. A path, a `::` spec or a phrase is not searched. */
const SEARCHABLE_SUBJECT = /^[A-Za-z_$][\w$.-]*$/

function refuseUnresolved(question: string, subject: string, what: string, note = ''): number {
  return refuse('unresolved', `${echoedValue(subject)} is not ${what}${note}`, `token-goat semantic ${quotedArg(question)}`, `token-goat search ${quotedArg(subject)} -p`)
}

/** An unresolved subject: identifier-shaped ones go to the inline search (async entry point) and the rest refuse now. */
function unresolvedIdentifier(question: string, subject: string, what: string): number | UnresolvedIdentifier {
  return SEARCHABLE_SUBJECT.test(subject) ? { subject, question, what } : refuseUnresolved(question, subject, what)
}

function refuseFileNeedsSymbol(subject: string, intent: string, display: string): number {
  return refuse('file-needs-symbol', `${echoedValue(subject)} is a file, and ${intent} needs a symbol`, `token-goat outline ${viaArg(display)}`, `token-goat exports ${viaArg(display)}`)
}

/** Size questions, anchored at both ends like the intent rules. `long` and `many symbols` are left out on purpose: "how long" asks about time as often as about length, and a count of symbols is `outline`, not `tokens`. */
const SIZE_RULES: readonly RegExp[] = [
  /^how (?:big|large) is (.+)$/i,
  /^how many (?:lines|tokens) (?:are )?(?:there )?in (.+)$/i,
  /^how many (?:lines|tokens) does (.+) (?:have|contain)$/i,
  /^(?:the )?(?:file )?size of (.+)$/i,
  /^(?:the )?(?:line|token) count (?:of|for) (.+)$/i,
]

/** The subject of a size question, or null when the question is not one. Matched before the judgement guard, which refuses every question that opens with `how`. */
export function classifySize(rawQuestion: string): string | null {
  const question = normalizeQuestion(rawQuestion)
  for (const re of SIZE_RULES) {
    const subject = re.exec(question)?.[1]
    if (subject !== undefined && normalizeSubject(subject).length > 0) return normalizeSubject(subject)
  }
  return null
}

/** Routes a size question about a file to `tokens`, whose table is the answer; a symbol has no size of its own in the index, so that refuses naming the defining file's `tokens` and `outline`, which gives each symbol's line span. */
function answerSize(question: string, subject: string, rootDir: string): number | UnresolvedIdentifier {
  const resolved = resolveSubject(subject, 'file-first')
  if (resolved === null) return unresolvedIdentifier(question, subject, 'an indexed symbol or file')
  if (resolved.kind === 'ambiguous') {
    const shown = resolved.candidates.slice(0, 5).map((c) => toDisplayPath(rootDir, c))
    const first = shown[0] ?? ''
    return refuse('ambiguous', `${echoedValue(subject)} names ${resolved.candidates.length} files in this project (${shown.join(', ')}${resolved.candidates.length > shown.length ? `, +${resolved.candidates.length - shown.length} more` : ''})`, `token-goat tokens ${viaArg(first)}`, `token-goat outline ${viaArg(first)}`)
  }
  if (resolved.kind !== 'file') {
    const defining = toDisplayPath(rootDir, resolved.kind === 'ambiguous-defs' ? (resolved.picks[0]?.file ?? '') : resolved.file)
    return refuse('symbol-only', `${echoedValue(subject)} is a symbol; size is reported per file`, `token-goat tokens ${viaArg(defining)}`, `token-goat outline ${viaArg(defining)}`)
  }
  const display = toDisplayPath(rootDir, resolved.path)
  const entry = estimateBudget(rootDir, [resolved.path]).entries[0]
  if (entry === undefined) return refuse('size-unavailable', `${echoedValue(display)} could not be measured (unreadable, binary or over the size limit)`, `token-goat outline ${viaArg(display)}`, `token-goat skeleton ${viaArg(display)}`)
  const name = displaySafeText(entry.rel_path)
  const colW = Math.max(name.length, 4)
  emit(`via: token-goat tokens ${viaArg(displaySafeText(display))}`)
  emit([`${'File'.padEnd(colW)}  ${'~Tokens'.padStart(8)}  ${'Lines'.padStart(6)}`, `${'-'.repeat(colW)}  ${'-'.repeat(8)}  ${'-'.repeat(6)}`, `${name.padEnd(colW)}  ${String(entry.tokens).padStart(8)}  ${String(entry.lines).padStart(6)}`].join('\n'))
  return routed('tokens', 0)
}

/** The file and heading a section question names, or null: `the Security Boundaries section of CLAUDE.arch.md`, `what does the X heading in README.md say`, `section X of F`. Both halves are split on literal words with `indexOf`, never a pattern with two open-ended groups. */
export function parseSectionQuestion(rawQuestion: string): { file: string; heading: string } | null {
  const question = normalizeQuestion(rawQuestion).replace(/^what does /i, '').replace(/^the /i, '').replace(/ (?:say|cover|contain)$/i, '')
  const lower = question.toLowerCase()
  const keywordFirst = /^(?:section|heading) (.+)$/i.exec(question)?.[1]
  if (keywordFirst !== undefined) {
    const at = Math.max(keywordFirst.toLowerCase().lastIndexOf(' of '), keywordFirst.toLowerCase().lastIndexOf(' in '))
    return at > 0 ? { heading: normalizeSubject(keywordFirst.slice(0, at)), file: normalizeSubject(keywordFirst.slice(at + 4)) } : null
  }
  for (const joiner of [' section of ', ' section in ', ' heading of ', ' heading in ']) {
    const at = lower.indexOf(joiner)
    if (at > 0) return { heading: normalizeSubject(question.slice(0, at)), file: normalizeSubject(question.slice(at + joiner.length)) }
  }
  return null
}

/** Routes a heading question to `section` when the file half names one indexed file; anything else returns null and the question carries on to the normal refusals. The delegate reports a heading it cannot find, so the `via:` line is printed before it runs. */
function answerSection(file: string, heading: string, rootDir: string): number | null {
  if (file.length === 0 || heading.length === 0) return null
  const resolved = resolveSubject(file, 'file-only')
  if (resolved?.kind !== 'file') return null
  const spec = `${toDisplayPath(rootDir, resolved.path)}::${heading}`
  emit(`via: token-goat section ${viaArg(displaySafeText(spec))}`)
  const r = runSection({ spec, projectRoot: rootDir })
  if (r.text.length > 0) emit(r.text)
  return routed('section', r.code)
}

function answerImporters(file: string, display: string): number {
  emit(`via: token-goat deps ${viaArg(displaySafeText(display))} --importers`)
  return routed('deps', runDeps({ file, importers: true }))
}

/** Answers a question from the index alone and refuses, with two next commands, when it cannot. An unresolved identifier refuses here; {@link runAnswerAsync} searches for it first. */
export function runAnswer(opts: AnswerOptions): number {
  const outcome = routeQuestion(opts.question)
  return typeof outcome === 'number' ? outcome : refuseUnresolved(outcome.question, outcome.subject, outcome.what)
}

/** The CLI entry point: {@link runAnswer}, except that an unresolved identifier runs `search` inline and returns its top hits, so the caller does not spend a turn on the command the refusal would have named. No hits (or a failed search) refuses exactly as {@link runAnswer} does, with stdout empty. */
export async function runAnswerAsync(opts: AnswerOptions): Promise<number> {
  const outcome = routeQuestion(opts.question)
  return typeof outcome === 'number' ? outcome : answerBySearch(outcome)
}

async function answerBySearch(req: UnresolvedIdentifier): Promise<number> {
  let found: Awaited<ReturnType<typeof searchWithNearRetry>>
  try {
    found = await searchWithNearRetry({ query: req.subject, limit: ANSWER_SEARCH_LIMIT, projectRoot: resolveProjectRoot({ project: process.cwd() }), channels: ANSWER_SEARCH_CHANNELS })
  } catch (e) {
    return refuseUnresolved(req.question, req.subject, req.what, ` (the inline search failed: ${displaySafeText(extractErrorMessage(e))})`)
  }
  const { summary, answeredFrom } = found
  if (summary.totalHits === 0) return refuseUnresolved(req.question, req.subject, req.what)
  // A near name that answered the miss is named, so the reader sees the substitution; the header carries no elapsed time, which keeps a warm and a cold run byte for byte the same.
  const note = answeredFrom === null ? '' : `(note: no match for ${echoedValue(answeredFrom)}; showing results for near name ${echoedValue(summary.query)})\n`
  const counts = Object.entries(summary.channelCounts).map(([channel, n]) => `${channel}:${n}`).join(', ')
  const header = `${summary.totalHits} result${summary.totalHits === 1 ? '' : 's'} for ${echoedValue(summary.query)} [${counts}]`
  const hits = summary.results.slice(0, ANSWER_SEARCH_LIMIT).map((hit, idx) => formatTerminalHit(hit, idx + 1))
  // A search hit is a near match, not an answer: refuse, then print the hits on stderr below it.
  const refused = refuseUnresolved(req.question, req.subject, req.what, ' (the search hits below are not an answer)')
  emitErr(`via: token-goat search ${viaArg(displaySafeText(req.subject))} -p -c ${ANSWER_SEARCH_CHANNELS.join(',')} --limit ${ANSWER_SEARCH_LIMIT}`)
  emitErr(redactReadText([`${note}${header}`, ...hits].join('\n')))
  return refused
}

/** The routing core shared by both entry points: a number is the finished exit code, an {@link UnresolvedIdentifier} is a subject only the async entry point can try to find. */
function routeQuestion(rawQuestion: string): number | UnresolvedIdentifier {
  const question = rawQuestion.trim()
  if (question.length === 0) return refuse('empty', 'the question is empty', 'token-goat map --compact', 'token-goat answer --help')

  const rootDir = resolveProjectRoot({ project: process.cwd() })

  // Size and heading questions are matched before the judgement guard, which refuses everything that opens with `how` or `explain`; neither can be judgement, since each names a file and asks for a count or a named section.
  const sizeSubject = classifySize(question)
  if (sizeSubject !== null) return answerSize(question, sizeSubject, rootDir)
  const section = parseSectionQuestion(question)
  const sectionAnswer = section === null ? null : answerSection(section.file, section.heading, rootDir)
  if (sectionAnswer !== null) return sectionAnswer

  if (isJudgementQuestion(question)) {
    return refuse(
      'judgement',
      'that asks for judgement, intent, or runtime behaviour, which the index cannot answer -- it would need the code read and reasoned over',
      `token-goat semantic ${quotedArg(question)}`,
      `token-goat search ${quotedArg(question)}`,
    )
  }

  const classified = classify(question)
  // `name in path` names a file the index holds: read it as `path::name`, which the symbol route already keeps. Anything else stays as written.
  const inPath = classified === null ? null : /^(\S+) in (\S+)$/.exec(classified.subject)
  const cls = classified !== null && inPath?.[1] !== undefined && inPath[2] !== undefined && exactFileHit(inPath[2], rootDir) !== null
    ? { ...classified, subject: `${inPath[2]}::${inPath[1]}` }
    : classified
  if (cls === null) {
    return refuse(
      'no-intent',
      'no intent matched -- this router only answers where/who-calls/what-tests-cover/what-exports/what-imports/what-imports-it/what-breaks/what-does-X-do/how-big/which-section questions about a named symbol or file',
      `token-goat semantic ${quotedArg(question)}`,
      `token-goat search ${quotedArg(question)}`,
    )
  }

  if (cls.intent === 'explain') return answerExplain(question, cls.subject, rootDir)

  const resolved = resolveSubject(cls.subject, subjectModeFor(cls.intent))
  if (resolved === null) return unresolvedIdentifier(question, cls.subject, 'an indexed symbol or file')

  if (resolved.kind === 'ambiguous-defs') return refuseAmbiguousDefs(cls.subject, resolved.picks, rootDir, cls.intent === 'callers' || cls.intent === 'impact' ? cls.intent : 'brief')

  if (resolved.kind === 'ambiguous') {
    const shown = resolved.candidates.slice(0, 5).map((c) => toDisplayPath(rootDir, c))
    const more = resolved.candidates.length - shown.length
    const first = shown[0] ?? ''
    // A symbol intent that got here fell through to the file reading, so re-asking it with one of these paths would refuse again for being a file: point at `outline` instead.
    const fileIntent = FILE_INTENTS.has(cls.intent)
    const next = fileIntent
      ? `token-goat answer ${quotedArg(`${FILE_INTENT_PHRASE[cls.intent] ?? ''} ${first}`)}`
      : `token-goat outline ${viaArg(first)}`
    return refuse('ambiguous', `${echoedValue(cls.subject)} names ${resolved.candidates.length} files in this project (${shown.join(', ')}${more > 0 ? `, +${more} more` : ''})`, next, fileIntent ? `token-goat outline ${viaArg(first)}` : `token-goat search ${quotedArg(cls.subject)} -p`)
  }

  if (resolved.kind === 'symbol-only') {
    const defining = toDisplayPath(rootDir, resolved.file)
    return refuse('symbol-only', `${echoedValue(cls.subject)} is a symbol; ${cls.intent === 'importers' ? 'importers are' : 'exports/imports are'} file-level`, cls.intent === 'importers' ? `token-goat deps ${viaArg(defining)} --importers` : `token-goat ${cls.intent} ${viaArg(defining)}`, `token-goat outline ${viaArg(defining)}`)
  }

  if (FILE_INTENTS.has(cls.intent)) {
    let file = resolved.kind === 'symbol' ? resolved.file : resolved.path
    if (cls.intent === 'tests' && resolved.kind === 'symbol' && !cls.subject.includes('::')) {
      // A bare name defined in several files has no first one to pick: the files outside tests are the candidates, one means that file and several means asking which.
      const files = [...new Set(collectSymbolDefs(resolved.name, rootDir).map((d) => d.filePath))].filter((f) => !isTestOnlyDefPath(rootDir, f))
      if (files.length === 1 && files[0] !== undefined) file = files[0]
      if (files.length > 1) return refuseAmbiguousTestsFor(cls.subject, files, rootDir)
    }
    const display = toDisplayPath(rootDir, file)
    if (cls.intent === 'tests') {
      emit(`via: token-goat test-for ${viaArg(displaySafeText(display))}`)
      return routed('test-for', runTestFor({ file }))
    }
    if (cls.intent === 'exports') {
      emit(`via: token-goat exports ${viaArg(displaySafeText(display))}`)
      return routed('exports', runExports({ file: display, projectRoot: rootDir }))
    }
    if (cls.intent === 'importers') return answerImporters(file, display)
    emit(`via: token-goat imports ${viaArg(displaySafeText(display))}`)
    return routed('imports', runImports({ file: display, projectRoot: rootDir }))
  }

  if (resolved.kind === 'file') {
    const display = toDisplayPath(rootDir, resolved.path)
    // "What depends on src/x.ts" asks about a file, and a file's direct dependents are the files that import it: answering that beats refusing and pointing at an outline, which does not answer the question at all.
    if (cls.intent === 'impact') return answerImporters(resolved.path, display)
    return refuseFileNeedsSymbol(cls.subject, cls.intent, display)
  }

  if (cls.intent === 'callers' || cls.intent === 'impact') return answerGraph(cls.intent, cls.subject, resolved, rootDir)

  // `-p` is not decoration: `symbol` searches the machine-wide index unless the project scope is opted into, while the router always scopes to this project. Without it the pointer named a command whose output includes same-named definitions from every other checkout on the machine -- a `via:` line that does not reproduce its own window is worse than none, since the reader verifies against it and concludes the answer dropped rows. A `path::name` subject names one file: the delegate gets it, so the page is that definition and not every definition of the name.
  const pinnedFile = cls.subject.includes('::') ? toDisplayPath(rootDir, resolved.file) : null
  emit(`via: token-goat symbol ${viaArg(displaySafeText(resolved.name))} -p --exclude-vendored${pinnedFile === null ? '' : ` --file ${viaArg(displaySafeText(pinnedFile))}`}`)
  // The second question of `where is X defined and ...` is not answered here: one line names the command that does.
  if (cls.rest !== undefined) emit(`also asked: token-goat answer ${quotedArg(cls.rest)}`)
  const r = runSymbol({ name: resolved.name, projectRoot: rootDir, limit: ANSWER_DELEGATE_LIMIT, excludeVendored: true, ...(pinnedFile === null ? {} : { file: resolved.file }) })
  if (r.text.length > 0) emit(r.text)
  return routed('symbol', r.code)
}
