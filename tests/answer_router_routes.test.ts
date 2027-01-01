/** `token-goat answer` routes more questions instead of refusing them: a name defined once in source (and again in a test) is picked, a size question goes to `tokens`, a heading question to `section`, an unresolved identifier to an inline `search`, and every remaining refusal names two next commands as `try: <A>; or: <B>` behind the prefix scripts/eval-retrieval.ts parses. Each row is HAND-DERIVED: the scratch project's file contents and the question text are written here, independently of the router's patterns, and the expected `via:` lines are the commands the router documents, not output copied from a run. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { parseAnswer } from '../scripts/eval-retrieval.js'
import { classifySize, parseSectionQuestion, refusal, runAnswer, runAnswerAsync } from '../src/answer_router.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { getGlobalDb } from '../src/stats.js'

let root: string
let origCwd: string
let stdout: string
let stderr: string

function indexed(rel: string, body: string, base: string = root): void {
  const file = join(base, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body)
  indexFileSync(normalizePath(file))
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-answer-routes-')))
  origCwd = process.cwd()
  process.chdir(root)
  // HAND-DERIVED: names unique to this file. `routeTarget9r` is defined in source and again in a test file; `routeDupe9r` is defined in two source files; `routeOnly9r` is defined once and has a caller.
  indexed('route_def9r.ts', 'export function routeTarget9r(): number {\n  return 1\n}\nexport function routeOnly9r(): number {\n  return 2\n}\n')
  indexed('tests/route_def9r.test.ts', 'export function routeTarget9r(): number {\n  return 3\n}\n')
  indexed('route_caller9r.ts', "import { routeTarget9r } from './route_def9r.js'\nexport function routeUser9r(): number {\n  return routeTarget9r()\n}\n")
  indexed('dupe_a9r.ts', 'export function routeDupe9r(): number {\n  return 1\n}\n')
  indexed('dupe_b9r.ts', 'export function routeDupe9r(): number {\n  return 2\n}\n')
  indexed('route_doc9r.md', '# Route Doc 9r\n\n## Alpha Heading 9r\n\nalpha body text 9r\n\n## Beta Heading 9r\n\nbeta body text 9r\n')
  stdout = ''
  stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true })
})

/** The first stdout line, which is the `via:` line of a routed answer. */
function firstLine(): string {
  return stdout.split('\n')[0] ?? ''
}

function answerRows(): string[] {
  const rows = getGlobalDb().prepare(`SELECT kind, detail FROM stats WHERE kind LIKE 'answer:%' ORDER BY rowid`).all() as Array<{ kind: string; detail: string | null }>
  return rows.map((r) => `${r.kind} ${r.detail ?? ''}`)
}

/** A refusal is stderr carrying the prefix, with stdout empty: the shape scripts/eval-retrieval.ts reads as `refused`. */
function expectRefusal(why: RegExp, first: RegExp, second: RegExp): void {
  expect(stdout).toBe('')
  expect(stderr).toContain('cannot answer deterministically:')
  expect(stderr).toMatch(why)
  expect(stderr).toMatch(new RegExp(`; try: ${first.source}; or: ${second.source}`))
}

describe('a name defined once outside tests is picked, not refused as ambiguous', () => {
  it('routes callers to the source definition when a test file defines the same name', () => {
    // HAND-DERIVED: two definitions of routeTarget9r, one under tests/; the callers intent's own phrasing.
    expect(runAnswer({ question: 'Callers of routeTarget9r' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat callers route_def9r.ts::routeTarget9r --limit 20')
    expect(stderr).toBe('')
  })

  it('routes impact and explain the same way', () => {
    expect(runAnswer({ question: 'blast radius of routeTarget9r' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat impact route_def9r.ts::routeTarget9r --top 20')
    stdout = ''
    expect(runAnswer({ question: 'what does routeTarget9r do' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat brief route_def9r.ts::routeTarget9r --limit 20')
  })

  it('still refuses a name with two definitions in source, naming both next commands', () => {
    // Near miss: the rule is exactly one non-test definition, so two source definitions stay ambiguous.
    expect(runAnswer({ question: 'Callers of routeDupe9r' })).toBe(1)
    expectRefusal(/routeDupe9r.*2 definitions/, /token-goat callers \S+/, /token-goat outline dupe_a9r\.ts/)
  })

  // HAND-DERIVED: the same name in two test files and no source copy, so no definition is the one to brief.
  it('refuses a name defined in two test files, and lists both paths', () => {
    indexed('tests/a.test.ts', 'export function makeFixture(): number {\n  return 1\n}\n')
    indexed('tests/b.test.ts', 'export function makeFixture(): number {\n  return 2\n}\n')
    expect(runAnswer({ question: 'what does makeFixture do' })).toBe(1)
    expectRefusal(/makeFixture.*2 definitions/, /token-goat brief "tests\/(a|b)\.test\.ts::makeFixture"/, /token-goat outline tests\/(a|b)\.test\.ts/)
    expect(stderr).toContain('tests/a.test.ts::makeFixture')
    expect(stderr).toContain('tests/b.test.ts::makeFixture')
  })

  // HAND-DERIVED: the root sits under tests/, so every path has a tests/ ancestor; src calls ancestorDup9r.
  it('judges definitions by their path inside the project, not by a tests/ folder above it', () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-answer-ancestor-')))
    const appRoot = join(base, 'tests', 'app')
    try {
      indexed('src/ancestor_dup9r.ts', 'export function ancestorDup9r(): number {\n  return 1\n}\n', appRoot)
      indexed('tests/ancestor_dup9r.test.ts', 'export function ancestorDup9r(): number {\n  return 2\n}\n', appRoot)
      indexed('src/ancestor_only9r.ts', 'export function ancestorOnly9r(): number {\n  return 3\n}\n', appRoot)
      indexed('src/ancestor_use9r.ts', "import { ancestorDup9r } from './ancestor_dup9r.js'\nexport function ancestorUse9r(): number {\n  return ancestorDup9r()\n}\n", appRoot)
      process.chdir(appRoot)
      expect(runAnswer({ question: 'Callers of ancestorDup9r' })).toBe(0)
      expect(firstLine()).toBe('via: token-goat callers src/ancestor_dup9r.ts::ancestorDup9r --limit 20')
      stdout = ''
      expect(runAnswer({ question: 'what does ancestorDup9r do' })).toBe(0)
      expect(firstLine()).toBe('via: token-goat brief src/ancestor_dup9r.ts::ancestorDup9r --limit 20')
      expect(stdout).not.toContain('defined only in test files')
      stdout = ''
      expect(runAnswer({ question: 'what does ancestorOnly9r do' })).toBe(0)
      expect(firstLine()).toBe('via: token-goat brief src/ancestor_only9r.ts::ancestorOnly9r --limit 20')
      expect(stdout).not.toContain('defined only in test files')
    } finally {
      process.chdir(root)
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('size questions route to tokens', () => {
  it.each(['How big is route_def9r.ts', 'how many lines are in route_def9r.ts', 'How many lines does route_def9r.ts have?', 'size of route_def9r.ts'])('answers %s with the tokens table', (question) => {
    stdout = ''
    expect(runAnswer({ question })).toBe(0)
    expect(firstLine()).toBe('via: token-goat tokens route_def9r.ts')
    expect(stdout).toMatch(/File\s+~Tokens\s+Lines/)
    expect(stdout).toMatch(/route_def9r\.ts\s+\d+\s+\d+/)
  })

  it('refuses a size question about a symbol, naming tokens and outline of its file', () => {
    // A symbol has no size row of its own; the router must not answer with its file's size as if it were the symbol's.
    expect(runAnswer({ question: 'how big is routeOnly9r' })).toBe(1)
    expectRefusal(/routeOnly9r.*symbol; size is reported per file/, /token-goat tokens route_def9r\.ts/, /token-goat outline route_def9r\.ts/)
  })

  it('leaves other how-questions refused as judgement', () => {
    // Near misses: `how` alone must not reach the size route.
    expect(classifySize('how does routeTarget9r work')).toBeNull()
    expect(classifySize('how long does route_def9r.ts take')).toBeNull()
    expect(runAnswer({ question: 'how does routeTarget9r work' })).toBe(1)
    expect(stderr).toContain('judgement')
  })
})

describe('explain briefs one definition and notes when only test files define it', () => {
  it('briefs a lone test-only definition and notes it after the via line', () => {
    indexed('tests/solo_only9r.test.ts', 'export function soloTest9r(): number {\n  return 3\n}\n')
    expect(runAnswer({ question: 'what does soloTest9r do' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat brief tests/solo_only9r.test.ts::soloTest9r --limit 20')
    expect(stdout.split('\n')[1]).toBe('defined only in test files: tests/solo_only9r.test.ts')
    stdout = ''
    stderr = ''
    expect(runAnswer({ question: 'what does routeOnly9r do' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat brief route_def9r.ts::routeOnly9r --limit 20')
    expect(stdout).not.toContain('defined only in test files')
  })

  // HAND-DERIVED: one-line definitions; the file's path shape (test folder, basename) is the only input under test.
  it.each([
    ['src/foo.test.ts', 'fooTest9r', 'export function fooTest9r(): number {\n  return 9\n}\n'],
    ['src/foo.spec.ts', 'fooSpec9r', 'export function fooSpec9r(): number {\n  return 9\n}\n'],
    ['pkg/x_test.go', 'xGoTest9r', 'package pkg\n\nfunc xGoTest9r() int {\n\treturn 9\n}\n'],
    ['pkg/x_test.py', 'xPyTest9r', 'def xPyTest9r():\n    return 9\n'],
  ])('notes a lone definition in %s', (rel, name, body) => {
    indexed(rel, body)
    expect(runAnswer({ question: `what does ${name} do` })).toBe(0)
    expect(stdout.split('\n')[1]).toBe(`defined only in test files: ${rel}`)
  })

  it('does not note a definition in go_test.ts, which is product code', () => {
    indexed('src/tool_filters/go_test.ts', 'export function goTestFilter(): number {\n  return 8\n}\n')
    expect(runAnswer({ question: 'what does goTestFilter do' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat brief src/tool_filters/go_test.ts::goTestFilter --limit 20')
    expect(stdout).not.toContain('defined only in test files')
  })

  it('briefs a lone definition in a test_-prefixed product file', () => {
    indexed('src/tool_filters/test_runners9r.ts', 'export function vitestFilter9r(): number {\n  return 4\n}\n')
    expect(runAnswer({ question: 'what does vitestFilter9r do' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat brief src/tool_filters/test_runners9r.ts::vitestFilter9r --limit 20')
    expect(stdout).not.toContain('defined only in test files')
  })

  it('briefs a lone definition in a tests/ directory whose basename is not test-named, and notes it', () => {
    indexed('tests/helper_only9r.ts', 'export function dirOnly9r(): number {\n  return 5\n}\n')
    expect(runAnswer({ question: 'what does dirOnly9r do' })).toBe(0)
    expect(stdout.split('\n')[1]).toBe('defined only in test files: tests/helper_only9r.ts')
  })

  it('briefs a lone definition in a root-level test_*.py file, and notes it', () => {
    indexed('test_x9r.py', 'def pyOnly9r():\n    return 6\n')
    expect(runAnswer({ question: 'what does pyOnly9r do' })).toBe(0)
    expect(stdout.split('\n')[1]).toBe('defined only in test files: test_x9r.py')
  })

  it('briefs a file::symbol spec even when the symbol is test-only, and notes it', () => {
    indexed('tests/solo_spec9r.test.ts', 'export function specTest9r(): number {\n  return 7\n}\n')
    expect(runAnswer({ question: 'what does tests/solo_spec9r.test.ts::specTest9r do' })).toBe(0)
    expect(firstLine()).toBe('via: token-goat brief tests/solo_spec9r.test.ts::specTest9r --limit 20')
    expect(stdout.split('\n')[1]).toBe('defined only in test files: tests/solo_spec9r.test.ts')
  })
})

describe('heading questions route to section', () => {
  it.each(['the Alpha Heading 9r section of route_doc9r.md', 'what does the Alpha Heading 9r section of route_doc9r.md say', 'section Alpha Heading 9r of route_doc9r.md'])('answers %s with that section only', (question) => {
    stdout = ''
    expect(runAnswer({ question })).toBe(0)
    expect(firstLine()).toBe('via: token-goat section "route_doc9r.md::Alpha Heading 9r"')
    expect(stdout).toContain('alpha body text 9r')
    expect(stdout).not.toContain('beta body text 9r')
  })

  it('parses the file and the heading', () => {
    expect(parseSectionQuestion('the Alpha Heading 9r section of route_doc9r.md')).toEqual({ heading: 'Alpha Heading 9r', file: 'route_doc9r.md' })
    expect(parseSectionQuestion('section Alpha Heading 9r in route_doc9r.md')).toEqual({ heading: 'Alpha Heading 9r', file: 'route_doc9r.md' })
    expect(parseSectionQuestion('who calls routeTarget9r')).toBeNull()
  })

  it('does not route a heading question whose file is not indexed', () => {
    // Near miss: the section half parses, the file half resolves to nothing, so the router must not print a via: line for it.
    expect(runAnswer({ question: 'the Alpha Heading 9r section of nosuchfile9r.md' })).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('cannot answer deterministically:')
  })
})

describe('an unresolved identifier runs an inline search', () => {
  it('refuses, then prints the top hits on stderr below the refusal, booked as refused unresolved', async () => {
    // `routeTarget` is the shared stem of routeTarget9r, so the symbol channel has a hit for it though no symbol is named exactly that.
    const before = answerRows().length
    expect(await runAnswerAsync({ question: 'Callers of routeTarget' })).toBe(1)
    expectRefusal(/routeTarget.*is not an indexed symbol or file \(the search hits below are not an answer\)/, /token-goat semantic "Callers of routeTarget"/, /token-goat search "routeTarget" -p/)
    expect(stderr.split('\n')[1]).toBe('via: token-goat search routeTarget -p -c symbol,heading,text --limit 10')
    expect(stderr).toContain('routeTarget9r')
    // The temp root's random suffix can spell "8ms"; scrub the root in both printed forms so only a duration matches.
    expect(stderr.split(root).join('').split(root.replace(/\\/g, '/')).join('')).not.toMatch(/\d+ms/)
    expect(answerRows().slice(before)).toEqual(['answer:refused unresolved'])
  })

  it('escapes terminal escapes in a hit preview before it reaches stderr', async () => {
    // HAND-DERIVED: a CSI erase-display sequence inside a repo line, which a terminal would act on if it reached stderr raw.
    indexed('route_esc9r.md', '# Route Esc 9r\n\nrouting Esc9r \u001b[2J keeps the escape in the preview\n')
    expect(await runAnswerAsync({ question: 'Callers of Esc9r' })).toBe(1)
    expect(stderr).toContain('routing Esc9r \\x1b[2J keeps the escape in the preview')
    expect(stderr).not.toContain('\u001b')
  })

  it('keeps a hit that follows a preview with an unterminated OSC on stderr', async () => {
    // HAND-DERIVED: an OSC title sequence with no terminator in one repo file; a second file holds a plain hit on the same query.
    indexed('route_osc_a9r.md', '# Route Osc A 9r\n\nosc \u001b]0;title zzOsc9r\n')
    indexed('route_osc_z9r.md', '# Route Osc Z 9r\n\nsecond zzOsc9r plain line\n')
    expect(await runAnswerAsync({ question: 'Callers of zzOsc9r' })).toBe(1)
    expect(stderr).toContain('second zzOsc9r plain line')
    expect(stderr).toContain('osc \\x1b]0;title zzOsc9r')
  })

  it('refuses with stdout empty when the search finds nothing', async () => {
    const before = answerRows().length
    expect(await runAnswerAsync({ question: 'Callers of zzqxjv9r' })).toBe(1)
    expectRefusal(/zzqxjv9r.*is not an indexed symbol or file/, /token-goat semantic "Callers of zzqxjv9r"/, /token-goat search "zzqxjv9r" -p/)
    expect(answerRows().slice(before)).toEqual(['answer:refused unresolved'])
  })

  it('does not search for a subject that is not identifier-shaped', async () => {
    expect(await runAnswerAsync({ question: 'Callers of the thing that parses config 9r' })).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('cannot answer deterministically:')
  })

  it('the sync entry point refuses the same question without searching', () => {
    expect(runAnswer({ question: 'Callers of routeTarget' })).toBe(1)
    expectRefusal(/routeTarget.*is not an indexed symbol or file/, /token-goat semantic "Callers of routeTarget"/, /token-goat search "routeTarget" -p/)
  })
})

describe('every refusal shape names two commands', () => {
  it('formats try and or behind the unchanged prefix', () => {
    expect(refusal('why', 'token-goat semantic "x"', 'token-goat search "x"')).toBe('cannot answer deterministically: why; try: token-goat semantic "x"; or: token-goat search "x"')
    // The one-command form stays valid for callers that have no second command.
    expect(refusal('why', 'token-goat semantic "x"')).toBe('cannot answer deterministically: why; try: token-goat semantic "x"')
  })

  it.each([
    ['empty', '  ', /the question is empty/, /token-goat map --compact/, /token-goat answer --help/],
    ['judgement', 'Why does routeTarget9r return one', /judgement/, /token-goat semantic "Why does routeTarget9r return one"/, /token-goat search "Why does routeTarget9r return one"/],
    ['no-intent', 'Which job failed 9r', /no intent matched/, /token-goat semantic "Which job failed 9r"/, /token-goat search "Which job failed 9r"/],
    ['file-needs-symbol', 'where is route_def9r.ts defined', /is a file, and where needs a symbol/, /token-goat outline route_def9r\.ts/, /token-goat exports route_def9r\.ts/],
    ['symbol-only (exports)', 'Check routeOnly9r exports', /is a symbol/, /token-goat exports route_def9r\.ts/, /token-goat outline route_def9r\.ts/],
    ['symbol-only (importers)', 'what imports routeOnly9r', /is a symbol/, /token-goat deps route_def9r\.ts --importers/, /token-goat outline route_def9r\.ts/],
  ])('%s: %s', (_reason, question, why, first, second) => {
    expect(runAnswer({ question })).toBe(1)
    expectRefusal(why, first, second)
  })

  it('a refusal reads as refused to the eval parser, including an inline search refusal', async () => {
    expect(runAnswer({ question: 'Which job failed 9r' })).toBe(1)
    expect(parseAnswer(stdout, stderr).route).toBe('refused')
    stdout = ''
    stderr = ''
    expect(await runAnswerAsync({ question: 'Callers of routeTarget' })).toBe(1)
    expect(parseAnswer(stdout, stderr).route).toBe('refused')
  })
})
