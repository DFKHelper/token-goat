// Guard: every src file that reads file text or stored index text has its count pinned and classified.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'
import { countConfigCallers, countSites, withoutComments, type SiteCounts } from './read_site_counter.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(HERE, '..', '..', 'src')
const TABLE_JSON = path.join(HERE, 'read_deny_readers.json')
const CONFIG_TABLE_JSON = path.join(HERE, 'read_config_callers.json')

const DENY_HELPERS: ReadonlySet<string> = new Set([
  'dropDeniedRows',
  // filters rows through readDenial for each file (read_deny.ts:keepAllowedRows)
  'keepAllowedRows',
  'readDenial',
  // builds one readDenial check for a sweep (read_deny.ts:readDenialJudge)
  'readDenialJudge',
  'assertReadAllowed',
  'indexVerdict',
  // the hook wrapper: its own body (hooks_read_slice.ts:hookReadDenied) is pinned to call readDenial
  'hookReadDenied',
])

/** The declarations of `name` in a source: functions, methods, and variables or properties bound to a value. */
function declarationsNamed(sf: ts.SourceFile, name: string): ts.Node[] {
  const found: ts.Node[] = []
  const visit = (node: ts.Node): void => {
    const named =
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isPropertyAssignment(node) ||
        ts.isPropertyDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    if (named) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** Whether a deny helper is called inside the body of a declaration named `name` (comments never count). */
const denyVerdicts = new Map<string, Map<string, 'absent' | 'no call' | 'ok'>>()
/** The deny verdict for `name` in `source`, computed once per distinct source: violations() asks for the same file's symbols on every call, and each call used to parse them again. */
export function symbolCallsDenyHelper(source: string, name: string): 'absent' | 'no call' | 'ok' {
  let byName = denyVerdicts.get(source)
  if (byName === undefined) {
    byName = new Map()
    denyVerdicts.set(source, byName)
  }
  const known = byName.get(name)
  if (known !== undefined) return known
  const verdict = symbolCallsDenyHelperUncached(source, name)
  byName.set(name, verdict)
  return verdict
}
function symbolCallsDenyHelperUncached(source: string, name: string): 'absent' | 'no call' | 'ok' {
  const sf = ts.createSourceFile('guard.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const decls = declarationsNamed(sf, name)
  if (decls.length === 0) return 'absent'
  let called = false
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const named = ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
      const id = ts.isIdentifier(callee) ? callee.text : named
      if (DENY_HELPERS.has(id)) called = true
    }
    ts.forEachChild(node, visit)
  }
  for (const decl of decls) visit(decl)
  return called ? 'ok' : 'no call'
}

export interface ReaderEntry {
  /** Raw file-text read sites in the file, aliased imports and destructured aliases included. */
  reads: number
  /** Uses of an index accessor that returns stored text. */
  accessors: number
  /** One true reason, starting with a kind from KINDS. */
  reason: string
}
export type ReaderTable = Readonly<Record<string, ReaderEntry>>

/** The kinds a reason may start with. `guarded at <file>:<symbol>:` names where the check lives; that file must call a deny helper; `file:a+b` names several symbols of one file. `unreviewed` is not accepted once the table has been reviewed (see REVIEWED). */
export const KINDS = [
  'own state:',
  'fixed path:',
  'in-process:',
  'names only:',
  'count only:',
  'no source path:',
] as const
const SITE = String.raw`[\w./]+:[\w.$]+(?:\+[\w.$]+)*`
const GUARDED_AT = new RegExp(String.raw`^guarded at (${SITE}(?:, ${SITE})*): \S`)
/** Set once every entry carries a reviewed reason; until then `unreviewed:` entries are tolerated. */
const REVIEWED = true

const TABLE: ReaderTable = JSON.parse(fs.readFileSync(TABLE_JSON, 'utf8')) as ReaderTable

export { withoutComments }

/** The counts of every file that reads, as the guard sees them. */
export function countAll(files: ReadonlyMap<string, string>): Map<string, SiteCounts> {
  const out = new Map<string, SiteCounts>()
  for (const [file, text] of files) {
    const c = countSites(text)
    if (c.reads > 0 || c.accessors > 0) out.set(file, c)
  }
  return out
}

const QUALIFIED_NAME = /([\w./]+\.ts):([a-z][a-z0-9]*[A-Z]\w*)/g

/** The first camelCase name a prose reason mentions that its file lacks; `other.ts:name` reads other.ts. */
function missingNamedFunction(reason: string, file: string, files: ReadonlyMap<string, string>): string | null {
  const holds = (where: string, name: string): boolean =>
    new RegExp(String.raw`\b${name}\b`).test(withoutComments(files.get(where) ?? ''))
  for (const [, where, name] of reason.matchAll(QUALIFIED_NAME)) {
    if (!holds(where!, name!)) return `${where}:${name}`
  }
  const bare = reason.replace(QUALIFIED_NAME, '').match(/\b[a-z][a-z0-9]*[A-Z]\w*\b/g) ?? []
  return bare.find((n) => !holds(file, n)) ?? null
}

function reasonProblem(reason: string, file: string, files: ReadonlyMap<string, string>): string | null {
  if (reason.startsWith('unreviewed:')) return REVIEWED ? 'is still unreviewed' : null
  if (KINDS.some((k) => reason.startsWith(k) && reason.length > k.length + 8)) {
    const missing = missingNamedFunction(reason, file, files)
    return missing === null ? null : `names ${missing} but that name is not in the file`
  }
  const m = GUARDED_AT.exec(reason)
  if (m === null) return 'has a reason that starts with no known kind'
  for (const listed of m[1]!.split(', ')) {
    const [file, symbols] = listed.split(':') as [string, string]
    const target = files.get(file)
    if (target === undefined) return `names a guard file that does not exist (${file})`
    // `file:a+b` is the short form of `file:a, file:b`: each symbol is checked on its own.
    for (const symbol of symbols.split('+')) {
      const site = `${file}:${symbol}`
      const verdict = symbolCallsDenyHelper(target, symbol.split('.').pop()!)
      if (verdict === 'absent') return `names ${site} as its guard but that symbol is not in the file`
      if (verdict === 'no call') return `names ${site} as its guard but no deny call sits inside that symbol`
    }
  }
  return null
}

/** The source files that break the rule, as `file: reason`. */
export function violations(
  files: ReadonlyMap<string, string>,
  counts: ReadonlyMap<string, SiteCounts>,
  table: ReaderTable = TABLE,
): string[] {
  const found: string[] = []
  for (const [file, c] of counts) {
    const pin = table[file]
    if (pin === undefined) {
      found.push(`${file}: ${c.reads} read site(s) and ${c.accessors} accessor use(s) with no table entry`)
      continue
    }
    const move = (what: string, was: number, now: number): void => {
      if (now > was) found.push(`${file}: ${what} rose from ${was} to ${now}: classify the new one`)
      if (now < was) found.push(`${file}: ${what} fell from ${was} to ${now}: lower the pin`)
    }
    move('read sites', pin.reads, c.reads)
    move('accessor uses', pin.accessors, c.accessors)
  }
  for (const [file, pin] of Object.entries(table)) {
    if (!files.has(file)) found.push(`${file}: table entry but the file does not exist`)
    else if (!counts.has(file)) found.push(`${file}: table entry but the file no longer reads`)
    const problem = reasonProblem(pin.reason, file, files)
    if (problem !== null) found.push(`${file}: reason ${problem}`)
  }
  return found
}

function walk(dir: string, out: Map<string, string>, base = dir): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walk(full, out, base)
    else if (e.name.endsWith('.ts')) {
      out.set(path.relative(base, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8'))
    }
  }
}

/** The readConfig* call sites of each file that has any, declarations and comments excluded. */
function countConfigAll(files: ReadonlyMap<string, string>): Map<string, number> {
  const out = new Map<string, number>()
  for (const [file, text] of files) {
    const n = countConfigCallers(text)
    if (n > 0) out.set(file, n)
  }
  return out
}

/** readConfig* pin breaches: a rise, a fall, a missing row, or a stale row. */
function configCallerViolations(
  counts: ReadonlyMap<string, number>,
  pins: Readonly<Record<string, number>>,
): string[] {
  const found: string[] = []
  for (const [file, n] of counts) {
    const pin = pins[file]
    if (pin === undefined) {
      found.push(`${file}: ${n} readConfig* call(s), no row in read_config_callers.json: review it`)
    } else if (n > pin) {
      found.push(`${file}: readConfig* call sites rose from ${pin} to ${n}: classify the new one`)
    } else if (n < pin) {
      found.push(`${file}: readConfig* call sites fell from ${pin} to ${n}: lower the pin`)
    }
  }
  for (const [file, pin] of Object.entries(pins)) {
    if (!counts.has(file)) {
      found.push(`${file}: pinned at ${pin} readConfig* call(s) but no longer calls one: remove the row`)
    }
  }
  return found
}

describe('index text emitters honor the host Read deny rules', () => {
  const files = new Map<string, string>()
  walk(SRC, files)
  const counts = countAll(files)
  const configCounts = countConfigAll(files)
  const configPins = JSON.parse(fs.readFileSync(CONFIG_TABLE_JSON, 'utf8')) as Record<string, number>
  pinnedPopulation({
    what: 'TypeScript files under src/',
    items: [...files.keys()],
    floor: 400,
    mustInclude: ['read_deny.ts', 'read_symbol.ts', 'search/parallel_search.ts', 'worker.ts'],
  })

  /** The counts of the tree with one file replaced or added. */
  function plant(file: string, text: string): { files: Map<string, string>; counts: Map<string, SiteCounts> } {
    const planted = new Map(files)
    planted.set(file, text)
    const replaced = new Map(counts)
    replaced.delete(file)
    for (const [k, v] of countAll(new Map([[file, text]]))) replaced.set(k, v)
    return { files: planted, counts: replaced }
  }

  /** The readConfig* counts of the tree with one file replaced or added. */
  function plantConfig(file: string, text: string): Map<string, number> {
    const replaced = new Map(configCounts)
    replaced.delete(file)
    for (const [k, v] of countConfigAll(new Map([[file, text]]))) replaced.set(k, v)
    return replaced
  }

  it('every file that reads file text or stored index text has its count pinned and classified', () => {
    expect(violations(files, counts)).toEqual([])
  })

  it('pins the worker, whose hash read happens before the indexer callback', () => {
    expect(TABLE['worker.ts']).toBeDefined()
  })

  it('fails by name on a second read planted in an already guarded file', () => {
    const guarded = 'text_trace.ts'
    expect(TABLE[guarded]).toBeDefined()
    const was = TABLE[guarded]!.reads
    const extra = "\nexport const planted = (p: string) => fs.readFileSync(p, 'utf8')\n"
    const p = plant(guarded, files.get(guarded)! + extra)
    expect(violations(p.files, p.counts)).toEqual([
      `${guarded}: read sites rose from ${was} to ${was + 1}: classify the new one`,
    ])
  })

  it('fails by name on a planted aliased import of a read', () => {
    const source = "import { readFileSync as rf } from 'node:fs'\nexport const f = (p: string) => rf(p)\n"
    const p = plant('planted_alias.ts', source)
    expect(violations(p.files, p.counts)).toEqual([
      'planted_alias.ts: 2 read site(s) and 0 accessor use(s) with no table entry',
    ])
  })

  it('fails by name on a planted openSync', () => {
    const source = "import * as fs from 'node:fs'\nexport const f = (p: string) => fs.openSync(p, 'r')\n"
    const p = plant('planted_open.ts', source)
    expect(violations(p.files, p.counts)).toEqual([
      'planted_open.ts: 1 read site(s) and 0 accessor use(s) with no table entry',
    ])
  })

  it('fails by name on planted destructured, promises, stream and helper reads', () => {
    const cases: Array<[string, string, number]> = [
      ['planted_destructure.ts', "const { readFileSync: rd } = fs\nexport const f = (p: string) => rd(p)\n", 3],
      ['planted_promises.ts', 'export const f = (p: string) => fs.promises.readFile(p)\n', 1],
      ['planted_handle.ts', "export const f = (p: string) => fs.promises.open(p, 'r')\n", 1],
      ['planted_stream.ts', 'export const f = (p: string) => createReadStream(p)\n', 1],
      ['planted_pdf.ts', 'export const f = (p: string) => readPdfFileWithinBounds(p)\n', 1],
    ]
    for (const [name, source, n] of cases) {
      const p = plant(name, source)
      expect(violations(p.files, p.counts), name).toEqual([
        `${name}: ${n} read site(s) and 0 accessor use(s) with no table entry`,
      ])
    }
  })

  it('fails by name on a planted accessor use, and ignores a read named only in a comment', () => {
    const emitter = "export const f = () => querySymbols({ name: 'x' })[0]!.body\n"
    const accessor = plant('planted_emitter.ts', emitter)
    expect(violations(accessor.files, accessor.counts)).toEqual([
      'planted_emitter.ts: 0 read site(s) and 1 accessor use(s) with no table entry',
    ])
    const text = '// readFileSync( is not called here\n/* openSync */\nexport const f = 1\n'
    const comment = plant('planted_comment.ts', text)
    expect(violations(comment.files, comment.counts)).toEqual([])
  })

  it('does not let a glob string swallow the code up to a later comment closer', () => {
    const source = "const glob = '**/*'\nexport const f = (p: string) => fs.readFileSync(p)\n/* closer */\n"
    expect(countSites(source).reads).toBe(1)
    const read = 'export const f = (p: string) => fs.readFileSync(p)\n'
    expect(countSites(`const a = '/*'\n${read}const b = '*/'\n`).reads).toBe(1)
  })

  it('does not count a checked wrapper', () => {
    expect(countSites('export const f = (p: string) => readFileText(p) ?? readFileBytes(p)\n').reads).toBe(0)
  })

  it('names a stale entry and a fallen count', () => {
    const stale = { ...TABLE, 'gone.ts': { reads: 1, accessors: 0, reason: 'own state: no such file at all' } }
    expect(violations(files, counts, stale)).toEqual(['gone.ts: table entry but the file does not exist'])
    const was = TABLE['text_trace.ts']!
    const bumped = { ...TABLE, 'text_trace.ts': { ...was, reads: was.reads + 1 } }
    expect(violations(files, counts, bumped)).toEqual([
      `text_trace.ts: read sites fell from ${was.reads + 1} to ${was.reads}: lower the pin`,
    ])
  })

  it('refuses a reason with no kind and a guard file with no deny call', () => {
    const was = TABLE['text_trace.ts']!
    const noKind = { ...TABLE, 'text_trace.ts': { ...was, reason: 'looks fine' } }
    expect(violations(files, counts, noKind)).toEqual([
      'text_trace.ts: reason has a reason that starts with no known kind',
    ])
    const badGuard = { ...TABLE, 'text_trace.ts': { ...was, reason: 'guarded at util.ts:x: not true' } }
    expect(violations(files, counts, badGuard)).toEqual([
      'text_trace.ts: reason names util.ts:x as its guard but that symbol is not in the file',
    ])
    const noFile = { ...TABLE, 'text_trace.ts': { ...was, reason: 'guarded at nowhere.ts:x: not true' } }
    expect(violations(files, counts, noFile)).toEqual([
      'text_trace.ts: reason names a guard file that does not exist (nowhere.ts)',
    ])
  })

  it('refuses a prose reason that names a function its file, or the file it qualifies, does not hold', () => {
    const file = 'answer_router.ts'
    const was = TABLE[file]!
    expect(was.reason, 'the entry qualifies its helper').toContain('read_deny.ts:dropDeniedRows')
    const reason = was.reason.replace('dropDeniedRows', 'dropDeniedRowz')
    const renamed = { ...TABLE, [file]: { ...was, reason } }
    expect(violations(files, counts, renamed)).toEqual([
      `${file}: reason names read_deny.ts:dropDeniedRowz but that name is not in the file`,
    ])
    const bare = { ...TABLE, [file]: { ...was, reason: 'names only: index rows, filtered by someHelperFn' } }
    expect(violations(files, counts, bare)).toEqual([
      `${file}: reason names someHelperFn but that name is not in the file`,
    ])
  })

  it('fails by name when the symbol is present but its deny call was moved to a sibling', () => {
    const file = 'text_trace.ts'
    const was = TABLE[file]!
    const m = /^guarded at ([\w./]+):([\w.$]+):/.exec(was.reason)
    expect(m, 'text_trace.ts keeps a single-symbol guard reason').not.toBeNull()
    const [guardFile, symbol] = [m![1]!, m![2]!]
    expect(symbolCallsDenyHelper(files.get(guardFile)!, symbol)).toBe('ok')
    const denyCall = /\b(?:readDenial|assertReadAllowed|dropDeniedRows)\(/g
    const stripped = files.get(guardFile)!.replace(denyCall, 'noop(')
    const extra = 'export function plantedSibling(p: string): void {\n  assertReadAllowed(p)\n}\n'
    const sibling = `${stripped}\n${extra}`
    expect(symbolCallsDenyHelper(sibling, symbol)).toBe('no call')
    const planted = plant(guardFile, sibling)
    expect(violations(planted.files, planted.counts)).toContain(
      `${file}: reason names ${guardFile}:${symbol} as its guard but no deny call sits inside that symbol`,
    )
  })

  describe('the short form guarded at file:a+b', () => {
    const file = 'graph_inspection.ts'
    const reasonOf = (list: string): ReaderTable => ({
      ...TABLE,
      [file]: { ...TABLE[file]!, reason: `guarded at ${list}: the deny check runs first` },
    })
    const names = (list: string[]): string => list.map((s) => `${file}:${s}`).join(', ')

    it('passes when every named function carries a deny call', () => {
      expect(violations(files, counts, reasonOf(`${file}:runDeps+runTypes+runScope+runDead`))).toEqual([])
    })

    it('still passes the comma form unchanged', () => {
      const listed = names(['runDeps', 'runTypes', 'runScope', 'runDead'])
      expect(violations(files, counts, reasonOf(listed))).toEqual([])
    })

    it('refuses one name that is not in the file, however many are fine', () => {
      expect(violations(files, counts, reasonOf(`${file}:runDeps+runNoSuchFn+runTypes`))).toEqual([
        `${file}: reason names ${file}:runNoSuchFn as its guard but that symbol is not in the file`,
      ])
    })

    it('refuses one name whose body has no deny call, however many are fine', () => {
      const extra = '\nexport function plantedNoDeny(): number {\n  return 1\n}\n'
      const planted = plant(file, files.get(file)! + extra)
      const table = reasonOf(`${file}:runDeps+plantedNoDeny+runTypes`)
      expect(violations(planted.files, planted.counts, table)).toEqual([
        `${file}: reason names ${file}:plantedNoDeny as its guard but no deny call sits inside that symbol`,
      ])
    })

    it('refuses a deny call taken out of a short-form function', () => {
      const denyCall = /\b(?:readDenial|assertReadAllowed|dropDeniedRows)\(/g
      const planted = plant(file, files.get(file)!.replace(denyCall, 'noop('))
      const table = reasonOf(`${file}:runDeps+runTypes`)
      expect(violations(planted.files, planted.counts, table)).toEqual([
        `${file}: reason names ${file}:runDeps as its guard but no deny call sits inside that symbol`,
      ])
    })

    it('refuses a dangling or doubled plus as no known kind', () => {
      for (const list of [`${file}:runDeps+`, `${file}:runDeps++runTypes`, `${file}:+runDeps`]) {
        expect(violations(files, counts, reasonOf(list)), list).toEqual([
          `${file}: reason has a reason that starts with no known kind`,
        ])
      }
    })
  })

  it('pins the readConfig* call sites of every src file by count', () => {
    expect(configCallerViolations(configCounts, configPins)).toEqual([])
  })

  it('fails by name on a planted second readConfig* call in a pinned file', () => {
    const extra = '\nexport const plantedCall = () => readConfigSource(\'x\')\n'
    const planted = plantConfig('cli_doctor.ts', files.get('cli_doctor.ts')! + extra)
    expect(configCallerViolations(planted, configPins)).toEqual([
      'cli_doctor.ts: readConfig* call sites rose from 1 to 2: classify the new one',
    ])
  })

  it('fails by name on a planted readConfig* call in a file with no row', () => {
    const planted = plantConfig('planted_config.ts', "export const f = () => readConfigSource('x')\n")
    expect(configCallerViolations(planted, configPins)).toEqual([
      'planted_config.ts: 1 readConfig* call(s), no row in read_config_callers.json: review it',
    ])
  })

  it('fails by name when a pinned file no longer calls readConfig*', () => {
    const planted = plantConfig('cli_doctor.ts', 'export const x = 1\n')
    expect(configCallerViolations(planted, configPins)).toEqual([
      'cli_doctor.ts: pinned at 1 readConfig* call(s) but no longer calls one: remove the row',
    ])
  })

  it('counts a call once, through an import alias too, and never a declaration or a comment', () => {
    expect(countConfigCallers("const x = readConfigSource('a')\n")).toBe(1)
    const aliased = [
      "import { readConfigSource as load } from './config_project.js'",
      "export const a = load('x')",
      "export const b = load('y')",
    ].join('\n')
    expect(countConfigCallers(aliased)).toBe(2)
    const decl = [
      'export function readConfigSource(p: string): string {',
      '  return p',
      '}',
      "// readConfigSource('x')",
    ].join('\n')
    expect(countConfigCallers(decl)).toBe(0)
  })

  it('counts a database opened from a caller path, a direct driver open and an indexFileSync call', () => {
    const cases: Array<[string, string]> = [
      ['planted_sqlite.ts', 'export const f = (p: string) => openReadonlySqlite(p)\n'],
      ['planted_driver.ts', 'export const f = (p: string) => new Database(p)\n'],
      ['planted_index.ts', 'export const f = (p: string) => indexFileSync(p)\n'],
    ]
    for (const [name, source] of cases) {
      const p = plant(name, source)
      expect(violations(p.files, p.counts), name).toEqual([
        `${name}: 1 read site(s) and 0 accessor use(s) with no table entry`,
      ])
    }
  })
})
