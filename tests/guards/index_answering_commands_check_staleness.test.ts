/** Structural guard for the "answers from a stale row with no warning" defect class (C5). `symbol`/`read`/`skeleton`/`outline` always ran `staleWarning`/`healStaleIndex` before answering, so an on-disk edit that bypassed the dirty queue self-corrected before the answer went out. Four other commands that also answer straight from indexed rows -- `refs`, `ask`, `semantic`, and `trace --bodies` -- had no staleness check of their own at all, and silently served pre-edit rows with no warning and no self-heal until that was fixed by adding `warnIfFilesStale` and wiring it into `runRefsSingle`, `runAsk`, `runSemantic`, and `cmdTrace`. A per-path regression test (tests/stale_index_warns_on_multi_file_answers.test.ts) pins those four fixed sites against a real, unmocked index. It says nothing about the next command someone adds that queries the index (`queryRefs`/`searchSymbolsFts`) and renders matched-file body content without going through the same staleness check -- so this guard enumerates every exported command function in `src/graph_commands.ts` and `src/read_commands.ts` whose body calls `queryRefs(` or `searchSymbolsFts(` and classifies each one as COVERED (calls `warnIfFilesStale`/`staleWarning` itself) or EXEMPT (its output never carries verbatim/synthesized body content from the matched files -- only file/symbol/line metadata -- so a stale row cannot leak stale *content*, only a stale line number a fresh reindex will correct on the next drain). */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'
import { parseTopLevelFunctions, stripComments } from './reachability.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC_DIR = path.join(HERE, '..', '..', 'src')
const SCAN_FILES = [
  'graph_commands.ts',
  'graph_traversal.ts',
  'graph_inspection.ts',
  'graph_analysis.ts',
  'read_inspect.ts',
  'read_commands.ts',
  'read_refs.ts',
  'read_semantic.ts',
  'read_symbol.ts',
  'text_commands.ts',
]

interface CommandSite {
  readonly file: string
  readonly name: string
  readonly body: string
}

/** Every top-level function in the scanned files whose body queries the index directly via queryRefs( or searchSymbolsFts(. Nested helpers that only forward to one of these (rather than calling it themselves) are not picked up -- this guard targets the command entry points that decide what to render, not every intermediate query wrapper. The one exception is read_refs.ts's collectRefs(, the query-and-filter step every `refs` spec form shares: it returns rows and renders nothing, so its callers are the functions that print them, and they are found through it rather than dropping out of the scan. */
function commandSites(): readonly CommandSite[] {
  const out: CommandSite[] = []
  for (const name of SCAN_FILES) {
    const file = path.join(SRC_DIR, name)
    const src = fs.readFileSync(file, 'utf8')
    for (const fn of parseTopLevelFunctions(src)) {
      const body = stripComments(fn.body)
      if (/\bqueryRefs\s*\(|\bcountRefsByFile\s*\(|\bsearchSymbolsFts\s*\(|\bcollectRefs\s*\(|\bresolveCallers\s*\(|\bforEachAllowedSymbol\s*\(|\benclosingLine\b|\bkind:\s*k\b/.test(body)) {
        out.push({ file: name, name: fn.name, body })
      }
    }
  }
  return out
}

function key(site: CommandSite): string {
  return `${site.file}::${site.name}`
}

type Bucket = 'checks-staleness-itself' | 'refreshes-then-checks-staleness' | 'metadata-only-output-no-body-content-rendered'

/** Classification for every command site this guard has found. A site missing here, or whose bucket no longer matches its real behavior, fails one of the tests below. */
const CLASSIFICATION: ReadonlyMap<string, { bucket: Bucket; reason: string }> = new Map([
  [
    'read_refs.ts::runRefsSingle',
    {
      bucket: 'checks-staleness-itself',
      reason: 'calls warnIfFilesStale(results.map(r => r.filePath)) before rendering (C5 fix).',
    },
  ],
  [
    'read_semantic.ts::runSemantic',
    {
      bucket: 'checks-staleness-itself',
      reason: 'calls warnIfFilesStale(hits.map(h => h.filePath)) before rendering hit bodies (C5 fix).',
    },
  ],
  [
    'graph_commands.ts::runAsk',
    {
      bucket: 'checks-staleness-itself',
      reason: 'calls warnIfFilesStale(hits.map(h => h.filePath)) before backend dispatch (C5 fix).',
    },
  ],
  [
    'graph_commands.ts::runCallChain',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'emits a caller/callee chain of file:line/symbol-name entries only; never reads or renders a matched file\'s body text.',
    },
  ],
  [
    'graph_commands.ts::runImpact',
    {
      bucket: 'checks-staleness-itself',
      reason: 'emits the set of symbols/files impacted by a change as file:line/symbol-name entries only, no body content; it warns through warnIfFilesStale on the files it names.',
    },
  ],
  [
    'graph_inspection.ts::runDead',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'prints no body text, but its answer is the symbols with no reference rows, so an old or partial index makes it wrong rather than stale-looking; it prints the index coverage line when files are missing, and a file edited since indexing is not refreshed here.',
    },
  ],
  [
    'graph_analysis.ts::runSimilar',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'emits name/kind/file/line for FTS-matched symbols only; never reads or renders body text.',
    },
  ],
  [
    'graph_analysis.ts::runContextFor',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'uses hit.body only internally, to estimate a token budget (estimateTokens(h.body ?? \'\')) -- the emitted entries carry only file/symbol/kind/line/readCmd, never the body text itself.',
    },
  ],
  [
    'graph_analysis.ts::runTestFor',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'emits candidate test file paths/symbol names only, no body content.',
    },
  ],
  [
    'graph_analysis.ts::runCoverageGaps',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'prints no body text, but its answer is the symbols with no covering test rows, so a partial index makes it wrong rather than stale-looking; it prints the index coverage line when files are missing, and a file edited since indexing is not refreshed here.',
    },
  ],
  [
    'graph_traversal.ts::resolveCallers',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'internal helper used to resolve a symbol\'s callers by name/file; queries refs for name resolution only, never reads or renders body text.',
    },
  ],
  [
    'graph_traversal.ts::hasAncestorDispatchRef',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'internal boolean predicate over queryRefs results (does an ancestor method have a dispatch ref); never reads or renders body text.',
    },
  ],
  [
    'graph_commands.ts::allowedRefTotal',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'internal helper that returns one number, the count of a name\'s references outside denied files; runCallers is its only caller and carries its own staleness check; it reads and renders no body text.',
    },
  ],
  [
    'read_refs.ts::renderRefsTargets',
    {
      bucket: 'checks-staleness-itself',
      reason: 'calls warnIfFilesStale(refRows.map(r => r.filePath)) after the per-target loop, before rendering -- covers the multi-symbol and cross-file refs spec forms the same way runRefsSingle covers the single-symbol form.',
    },
  ],
  [
    'graph_commands.ts::runCallers',
    {
      bucket: 'refreshes-then-checks-staleness',
      reason: "prints file:line of each caller from index rows, so it heals the files of those rows (healStaleResultFiles), asks again, and warns for any that stay old.",
    },
  ],
  [
    'graph_inspection.ts::runScope',
    {
      bucket: 'refreshes-then-checks-staleness',
      reason: "matches a line number against the index rows of one file, so it heals that file first and warns (and marks the JSON stale) when it stays old.",
    },
  ],
  [
    'graph_inspection.ts::runTypes',
    {
      bucket: 'refreshes-then-checks-staleness',
      reason: "with a file it prints that file declaration lines from index rows, so it heals the file first and warns (and marks the JSON stale) when it stays old.",
    },
  ],
  [
    'read_inspect.ts::runFind',
    {
      bucket: 'refreshes-then-checks-staleness',
      reason: "lists files from index symbol names, so it heals the matched files, scans again, and warns for any that stay old.",
    },
  ],
  [
    'read_inspect.ts::runLocate',
    {
      bucket: 'refreshes-then-checks-staleness',
      reason: 'lists files from index symbol names, so it heals the files it found, scans again, and warns for any that stay old.',
    },
  ],
  [
    'read_refs.ts::collectRefs',
    {
      bucket: 'metadata-only-output-no-body-content-rendered',
      reason: 'internal helper that queries and filters one name\'s refs and returns the rows; renders nothing. runRefsSingle and renderRefsTargets print those rows, are found here through their collectRefs( call, and check staleness themselves.',
    },
  ],
])

describe('every index-answering command checks staleness or is proven metadata-only (stale-content defect class)', () => {
  it('finds a real, non-empty population of index-querying command functions', () => {
    const sites = commandSites()
    pinnedPopulation({
      what: 'exported command functions in graph_commands.ts/read_commands.ts that call queryRefs(, searchSymbolsFts( or collectRefs( directly',
      items: sites.map(key),
      floor: 8,
      mustInclude: ['runRefsSingle', 'runSemantic', 'runAsk', 'runCallChain'],
    })
  })

  it('every discovered site is classified', () => {
    const sites = commandSites()
    const unclassified = sites.filter((s) => !CLASSIFICATION.has(key(s)))
    expect(
      unclassified.map(key),
      'These command functions query the index (queryRefs/searchSymbolsFts) but have no CLASSIFICATION ' +
        'entry -- add one deciding whether they need warnIfFilesStale/staleWarning (if they render body ' +
        'content from the matched files) or are metadata-only (file/symbol/line only, no body text).',
    ).toEqual([])
  })

  it('every classification is still real (site exists, bucket still matches reality)', () => {
    const sites = new Map(commandSites().map((s) => [key(s), s]))
    const stale = [...CLASSIFICATION.keys()].filter((k) => !sites.has(k))
    expect(stale, 'these keys are classified but the scan no longer finds a matching command function').toEqual([])

    for (const [k, { bucket }] of CLASSIFICATION) {
      const site = sites.get(k)
      if (!site) continue
      if (bucket === 'refreshes-then-checks-staleness') {
        expect(
          /\bhealStaleResultFiles\s*\(|\bhealStaleIndex\s*\(/.test(site.body) && /\bwarnIfFilesStale\s*\(|\bstaleWarning\s*\(/.test(site.body),
          `${k} is classified as refreshing edited files before it answers but its body no longer calls both ` +
            'healStaleResultFiles(...) (or healStaleIndex) and warnIfFilesStale(...) -- it would print pre-edit line numbers.',
        ).toBe(true)
      } else if (bucket === 'checks-staleness-itself') {
        expect(
          /\bwarnIfFilesStale\s*\(|\bstaleWarning\s*\(/.test(site.body),
          `${k} is classified as checking staleness itself but its body no longer calls ` +
            'warnIfFilesStale(...) or staleWarning(...) -- the exact regression C5 fixed.',
        ).toBe(true)
      } else {
        expect(
          !/\bwarnIfFilesStale\s*\(|\bstaleWarning\s*\(/.test(site.body),
          `${k} is classified as metadata-only (not needing its own staleness check) but its body now ` +
            'calls warnIfFilesStale/staleWarning anyway -- reclassify it as checks-staleness-itself so ' +
            'this guard actually verifies the call stays there on a future refactor.',
        ).toBe(true)
      }
    }
  })

  it('a metadata-only site that starts rendering .body/resolveBody output without also gaining a staleness check is caught', () => {
    // Belt-and-braces: for every metadata-only site, if its body text renders a `.body`/`resolveBody(` value into anything that looks like emitted output (a template literal, a pushed object field, a console.log/JSON.stringify argument) rather than only using it for a numeric/boolean decision (token counting, truthiness), it must also call warnIfFilesStale/staleWarning.
    const sites = new Map(commandSites().map((s) => [key(s), s]))
    const offenders: string[] = []
    for (const [k, { bucket }] of CLASSIFICATION) {
      if (bucket !== 'metadata-only-output-no-body-content-rendered') continue
      const site = sites.get(k)
      if (!site) continue
      const rendersBodyText =
        /(?:entries\.push|results\.push|out\.push|\.push)\([^)]*\bbody\b/.test(site.body) ||
        /`[^`]*\$\{[^}]*\bbody\b[^}]*\}[^`]*`/.test(site.body)
      const checksStaleness = /\bwarnIfFilesStale\s*\(|\bstaleWarning\s*\(/.test(site.body)
      if (rendersBodyText && !checksStaleness) offenders.push(k)
    }
    expect(
      offenders,
      'These sites are classified metadata-only but their body appears to push/interpolate a `.body` ' +
        'field into emitted output without any staleness check -- reclassify as checks-staleness-itself ' +
        'and add warnIfFilesStale/staleWarning, or fix the emission to stop carrying body content.',
    ).toEqual([])
  })
})
