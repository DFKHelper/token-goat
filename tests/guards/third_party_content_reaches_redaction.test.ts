/** Structural guard on redaction/fencing parity for the third-party content channel. `third_party_content_reaches_fence.test.ts` pins the population of functions that reach a third-party content source (a GitHub PR fetch, a Google Doc fetch, a cross-cache recall read) and asserts each one also reaches the injection fence. Fencing and secret redaction are two independent protections, and nothing before this guard asked whether the SAME population also reaches `redactSecrets`. That gap was real: `pr-slice`'s diff/comments/description text was fenced against prompt injection but never redacted, so a leaked credential pasted into a PR comment, or committed then reverted in a diff, reached the model unredacted -- the exact class already fixed for WebSearch/WebFetch/MCP results (see CLAUDE.arch.md's Security Boundaries section, "Every path that persists bytes goes through redactSecrets"). This guard reuses the SAME population and source-module exclusion the fence guard already maintains (imported, not copied) rather than growing a second, divergence-prone list. It differs from the fence guard in one respect: some sources on that list carry no free text a credential could hide in (a bare filename), or are already redacted at a lower layer this guard names and a comment on the source explains -- those get a per-site EXEMPT reason instead of REDACT_TERMINALS, and the reason must be checkable, not just plausible. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'
import { codeOnly, functionMap, parseTopLevelFunctions, reaches } from './reachability.js'
import { THIRD_PARTY_SOURCE_CALLS, SOURCE_MODULE_FILES, srcFiles } from './third_party_content_reaches_fence.test.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC_DIR = path.join(HERE, '..', '..', 'src')

/** Self-exclusion token so this guard's own source (which quotes redactSecrets/EXEMPT reasons in prose) never satisfies its own scan. Never appears in real code: /NOSUCH[X]TOKEN/. */
const SELF_EXCLUDE_MARKER = 'NOSUCH[X]TOKEN'
void SELF_EXCLUDE_MARKER

/** Helpers that redact before they fence, each defined in another file, so a caller's same-file walk cannot see the redactSecrets call inside them. The last test below checks that each one still reaches redactSecrets through its own file, so this list cannot vouch for a helper that stopped redacting. */
const REDACTING_FENCE_HELPERS: ReadonlyArray<{ file: string; fn: string }> = [
  { file: 'untrusted_fence.ts', fn: 'fenceFileText' },
  { file: 'untrusted_fence.ts', fn: 'fenceFieldIfMatched' },
  { file: 'untrusted_fence.ts', fn: 'fenceFileFieldIfMatched' },
  { file: 'fence_cap.ts', fn: 'guardRedactAndFence' },
  { file: 'fence_cap.ts', fn: 'guardAndFenceFileText' },
  { file: 'fence_cap.ts', fn: 'redactReadText' },
  { file: 'fence_cap.ts', fn: 'redactDiffHunks' },
  { file: 'fence_cap.ts', fn: 'redactCutPieces' },
]

const REDACT_TERMINALS: readonly string[] = ['redactSecrets(', ...REDACTING_FENCE_HELPERS.map((h) => `${h.fn}(`)]

/** True when `body` reaches the redaction boundary itself. */
function callsRedact(body: string): boolean {
  return REDACT_TERMINALS.some((terminal) => body.includes(terminal))
}

/** Per-site adjudication for a function that reaches a THIRD_PARTY_SOURCE_CALLS entry but not `redactSecrets` directly. Each reason names a checkable mechanism, not a plausible-sounding exemption -- the class of gap CLAUDE.md's own testing conventions call out as the most-repeated defect generator in this repo. */
const EXEMPT: ReadonlyMap<string, string> = new Map([
  [
    'cli.ts::cmdGdriveSections',
    'fetchDoc/getDocSections/getSectionContent are always called here with fresh forced to false ' +
      'on the second, display-feeding call, which reads back through web_cache.ts::getWebOutput -- ' +
      'the same in-memory _byId cache storeWebOutput populates with redactSecrets-cleaned text ' +
      'before this function ever runs. Checkable: web_cache.ts::storeWebOutput redacts before ' +
      '_byId.set, and getWebOutput reads _byId first.',
  ],
  [
    'cli_recall.ts::runRecallCommand',
    'searchRecall/listRecentRecall (both branches of this one function) read back the FTS recall ' +
      'index, which indexRecallEntry receives already-redacted text from -- ' +
      'bash_output_cache.ts, web_cache.ts, and mcp_cache.ts all call redactSecrets before calling ' +
      'indexRecallEntry -- and which indexRecallEntry masks again after stripping colour codes ' +
      '(recall_index.ts::maskStripped), so a coloured key and value that the first pass could not ' +
      'see is not stored in clear.',
  ],
])

interface Site {
  readonly file: string
  readonly fn: string
}

function redactionSites(): Site[] {
  const out: Site[] = []
  for (const file of srcFiles()) {
    if (SOURCE_MODULE_FILES.has(path.basename(file))) continue
    const src = fs.readFileSync(file, 'utf8')
    const fns = parseTopLevelFunctions(src)
    if (fns.length === 0) continue
    const byName = functionMap(fns)
    for (const fn of fns) {
      const touchesSource = reaches(fn, byName, (body) =>
        THIRD_PARTY_SOURCE_CALLS.some((call) => new RegExp(`\\b${call}\\s*\\(`).test(body)),
      )
      if (touchesSource) out.push({ file: path.basename(file), fn: fn.name })
    }
  }
  return out
}

describe('every function reaching third-party content is adjudicated for redaction, not just fencing', () => {
  it('finds a real population rather than passing on an empty scan', () => {
    pinnedPopulation({
      what: 'functions reaching a THIRD_PARTY_SOURCE_CALLS entry in src/*.ts (same population the fence guard walks)',
      items: redactionSites().map((s) => `${s.file}::${s.fn}`),
      floor: 10,
      mustInclude: ['read_commands.ts::runPrSlice'],
    })
  })

  it('reaches redactSecrets or carries a checkable exemption, per site', () => {
    const sites = redactionSites()
    const unadjudicated: string[] = []
    for (const site of sites) {
      const key = `${site.file}::${site.fn}`
      if (EXEMPT.has(key)) continue
      const src = fs.readFileSync(path.join(SRC_DIR, site.file), 'utf8')
      const fns = parseTopLevelFunctions(src)
      const byName = functionMap(fns)
      const fn = fns.find((f) => f.name === site.fn)
      if (fn === undefined) continue
      const redacted = reaches(fn, byName, callsRedact)
      if (!redacted) unadjudicated.push(key)
    }
    expect(
      unadjudicated,
      'These functions read a third-party content source (see THIRD_PARTY_SOURCE_CALLS in ' +
        'third_party_content_reaches_fence.test.ts) but never reach redactSecrets(...) and carry no ' +
        'exemption in this file\'s EXEMPT map. Read each one: if the value can hold a credential, ' +
        'route it through redactSecrets before formatting/fencing; if it structurally cannot ' +
        '(a filename, an already-redacted cache read), add a checkable reason to EXEMPT.\n  ' +
        unadjudicated.join('\n  '),
    ).toEqual([])

    const stale = [...EXEMPT.keys()].filter((k) => !sites.some((s) => `${s.file}::${s.fn}` === k))
    expect(stale, `EXEMPT names a site that no longer reaches a third-party source:\n  ${stale.join('\n  ')}`).toEqual([])
  })

  it('runPrSlice reaches the cut-text redactors on the diff/comments/description branches', () => {
    // Mechanism check, not prose: confirms the actual fix (each hunk, comment body and description field redacted alone as a cut text) stays present rather than being silently dropped by a future edit.
    const src = fs.readFileSync(path.join(SRC_DIR, 'read_commands.ts'), 'utf8')
    expect(src).toContain('const fileDiff = redactDiffHunks(rawFileDiff)')
    expect(src).toContain('body: redactReadText(c.body)')
    expect(src).toContain('diffHunk: redactDiffHunks(c.diffHunk)')
    expect(src).toContain('title: redactReadText(rawDesc.title)')
  })

  it('every helper counted as a redaction terminal reaches redactSecrets in its own file', () => {
    const notRedacting = REDACTING_FENCE_HELPERS.filter(({ file, fn }) => {
      const fns = parseTopLevelFunctions(fs.readFileSync(path.join(SRC_DIR, file), 'utf8'))
      const helper = fns.find((f) => f.name === fn)
      return helper === undefined || !reaches(helper, functionMap(fns), isRedactionCall)
    })
    expect(notRedacting.map((h) => `${h.file}::${h.fn}`), 'a helper listed in REDACTING_FENCE_HELPERS no longer redacts, or no longer exists').toEqual([])
  })

  it('redactOrWithhold reaches redactCutSecrets in its own file', () => {
    expect(reachesIn('redact_or_withhold.ts', 'redactOrWithhold', ['redactCutSecrets('])).toBe(true)
  })
})

const REDACTION_CALLS = ['redactSecrets(', 'redactCutSecrets(', 'redactOrWithhold('] as const

/** `body` with block, whole-line and trailing comments and string literals removed, so only code can match. */
function codeWithoutComments(body: string): string {
  return codeOnly(body).replace(/\/\/.*$/gm, ' ')
}

/** Whether a function body calls any redaction entry point. */
function isRedactionCall(body: string): boolean {
  const code = codeWithoutComments(body)
  return REDACTION_CALLS.some((call) => code.includes(call))
}

/** Whether `fn` in `src` reaches a `terminals` call through same-file calls; a name in a comment is no call. */
function reachesInSource(src: string, fn: string, terminals: readonly string[]): boolean {
  const fns = parseTopLevelFunctions(src)
  const found = fns.find((f) => f.name === fn)
  if (found === undefined) return false
  return reaches(found, functionMap(fns), (body) => {
    const code = codeWithoutComments(body)
    return terminals.some((t) => code.includes(t))
  })
}

/** Whether `fn` in `file` reaches any of `terminals` through same-file calls. */
function reachesIn(file: string, fn: string, terminals: readonly string[]): boolean {
  return reachesInSource(fs.readFileSync(path.join(SRC_DIR, file), 'utf8'), fn, terminals)
}

/** Output paths for file or image text that no third-party call leads to; rows name their redaction calls. */
const FILE_TEXT_OUTPUT_PATHS: ReadonlyArray<{ file: string; fn: string; terminals: readonly string[] }> = [
  { file: 'config_commands.ts', fn: 'cmdCompactDoc', terminals: ['redactReadText(', 'redactReadJson('] },
  { file: 'cli_cmd_formats.ts', fn: 'fenceOcrText', terminals: ['redactOrWithhold('] },
  { file: 'injection_scan.ts', fn: 'fenceUntrustedOcrText', terminals: ['redactOrWithhold('] },
  { file: 'injection_scan.ts', fn: 'fenceUntrustedFileContent', terminals: ['redactOrWithhold('] },
  { file: 'injection_scan.ts', fn: 'fenceNumberedFileContent', terminals: ['redactOrWithhold('] },
]

describe('file and image text outputs reach redaction', () => {
  it.each(FILE_TEXT_OUTPUT_PATHS)('$file::$fn reaches a redaction call', ({ file, fn, terminals }) => {
    const why = `${file}::${fn} no longer reaches ${terminals.join(' or ')}`
    expect(reachesIn(file, fn, terminals), why).toBe(true)
  })

  it('fenceOcrText redacts on the path that skips the fence, not only through it', () => {
    const fns = parseTopLevelFunctions(fs.readFileSync(path.join(SRC_DIR, 'cli_cmd_formats.ts'), 'utf8'))
    const body = codeWithoutComments(fns.find((f) => f.name === 'fenceOcrText')?.body ?? '')
    expect(body).toMatch(/injectionFencingEnabled\(\)\)\s*return redactOrWithhold\(/)
  })
})

describe('a redaction call named only in a comment does not count', () => {
  const CALL = ['redactOrWithhold(']

  it('counts a real call', () => {
    const source = 'function f(x: string) {\n  return redactOrWithhold(x, true)\n}'
    expect(reachesInSource(source, 'f', CALL)).toBe(true)
  })

  it.each([
    ['a whole-line comment', 'function f(x: string) {\n  // calls redactOrWithhold(x)\n  return x\n}'],
    ['a block comment', 'function f(x: string) {\n  /* redactOrWithhold(x) */\n  return x\n}'],
    ['a trailing comment', 'function f(x: string) {\n  return x // redactOrWithhold(x)\n}'],
    ['a string literal', "function f(x: string) {\n  return 'redactOrWithhold(' + x\n}"],
  ])('ignores %s', (_name, src) => {
    expect(reachesInSource(src, 'f', CALL)).toBe(false)
  })
})
