import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from '../helpers/bundle.js'
import { pinnedPopulation } from './population.js'

// A global pattern shaped `<...[^>]*>` or `<[^>]+>` re-reads the rest of the text from every `<` that has no `>` after it, so a page of n unclosed openings costs n squared (found in the wiki strip, the heading and title readers, the docx check marks and the caption reader). This guard lists every such regex literal under src/ and refuses one that is not named below. It sees regex literals only: a pattern built with `new RegExp(...)` or a template (injection_scan.ts builds one, and keeps `[^>]*>` out of its head-only form) and a sticky pattern without `g` (mcp_compress_packs.ts ANCHOR_AT_RE, run from a rising offset) are not seen. Fixture provenance: HAND-DERIVED, the planted sources below are written for this test.

const SRC = join(ROOT, 'src')

// The tag-shaped part: a `<`, then `[^>]` repeated; whatever follows, a failed match re-reads up to the next `>`.
const TAG_SHAPE = /<.*?\[\^>\][*+]/

/** One finding: the file, its 1-based line and the regex source. */
interface Finding {
  file: string
  line: number
  source: string
}

/** Regex literals on a line, with their source and flags; a comment line has none. */
function regexLiterals(line: string): Array<{ source: string; flags: string }> {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return []
  const found: Array<{ source: string; flags: string }> = []
  const literal = /(?<![\w)\]'"`])\/(?![/*])((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])+)\/([dgimsuvy]*)/g
  for (let m = literal.exec(line); m !== null; m = literal.exec(line)) found.push({ source: m[1] as string, flags: m[2] as string })
  return found
}

/** Every global, unanchored tag-shaped regex literal in `files` (path to text). */
export function findRescanningTagPatterns(files: Record<string, string>): Finding[] {
  const out: Finding[] = []
  for (const [file, text] of Object.entries(files)) {
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      for (const { source, flags } of regexLiterals(lines[i] as string)) {
        if (!flags.includes('g') || source.startsWith('^') || !TAG_SHAPE.test(source)) continue
        out.push({ file, line: i + 1, source })
      }
    }
  }
  return out
}

function listSources(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSources(full))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

// Sites that hold a pattern of that shape and are safe, each with the verified reason.
const SAFE: Array<{ file: string; source: string; reason: string }> = [
  { file: 'src/languages/common.ts', source: '<[^>]+>', reason: 'the shared replaceTags helper: it hands this pattern only the text up to the last `>`, so every `<` reaches a `>`' },
  { file: 'src/languages/common.ts', source: '<script\\b(?:[^>]*>|)', reason: 'the empty alternative matches when no `>` follows, so a failed opener does not rescan' },
]

// Sites that are still quadratic on a long run of unclosed openers; each is a debt, not a verdict. limit: re-reads to the end of the text from each unclosed opener; revisit-when: the site is rewritten with a one-pass scan and this entry deleted (the stale-entry row below then keeps the list honest).
const DEBT: Array<{ file: string; source: string }> = [
  { file: 'src/hint_target.ts', source: '<([A-Za-z_][\\w:.-]*)(?=[\\s/>])[^>]*?(\\/?)>' },
  { file: 'src/hints/file_type_handler.ts', source: '<g[^>]*\\bid=["\']([^"\']+)["\']' },
  { file: 'src/languages/html.ts', source: '<link[^>]*href=(["\'])((?:(?!\\1)[\\s\\S])+)\\1' },
  { file: 'src/languages/html.ts', source: '<script[^>]*src=(["\'])((?:(?!\\1)[\\s\\S])+)\\1' },
  { file: 'src/pptx_extract.ts', source: '<Relationship\\b[^>]*\\bType="[^"]*\\/(chart|diagramData)"' },
]

const named = (f: Finding, list: Array<{ file: string; source: string }>): boolean =>
  list.some((e) => e.file === f.file && e.source === f.source)

describe('a tag pattern does not rescan the text from every opening', () => {
  const files: Record<string, string> = {}
  const paths = listSources(SRC).map((path) => relative(ROOT, path).split('\\').join('/'))
  for (const rel of pinnedPopulation({ what: 'source files scanned for tag patterns', items: paths, floor: 400, mustInclude: ['src/languages/common.ts'] })) {
    files[rel] = readFileSync(join(ROOT, rel), 'utf8')
  }
  const found = findRescanningTagPatterns(files)

  it('finds no global unanchored tag pattern in src that is not named above', () => {
    const unnamed = found.filter((f) => !named(f, SAFE) && !named(f, DEBT))
    expect(unnamed.map((f) => `${f.file}:${f.line} ${f.source}`)).toEqual([])
  })

  it('keeps every named site real, so a rewritten site leaves the list', () => {
    for (const entry of [...SAFE, ...DEBT]) expect(found.some((f) => named(f, [entry])), `${entry.file} ${entry.source}`).toBe(true)
  })

  // Negative controls: planted sources run through the same scanner.
  it('flips on a new global tag strip', () => {
    expect(findRescanningTagPatterns({ 'src/x.ts': 'const A = text.replace(/<[^>]+>/g, "")' })).toHaveLength(1)
    expect(findRescanningTagPatterns({ 'src/x.ts': 'const B = /<a[^>]*href=(["\'])x\\1/gi' })).toHaveLength(1)
    expect(findRescanningTagPatterns({ 'src/x.ts': 'const C = /<ri:[a-z]+\\b[^>]*?>/g' })).toHaveLength(1)
  })

  it('does not flip on an anchored pattern, a pattern without g, or a comment', () => {
    expect(findRescanningTagPatterns({ 'src/x.ts': 'const D = /^<a[^>]*>/gm' })).toEqual([])
    expect(findRescanningTagPatterns({ 'src/x.ts': 'const E = /<a[^>]*>/i' })).toEqual([])
    expect(findRescanningTagPatterns({ 'src/x.ts': '// const F = /<a[^>]*>/g' })).toEqual([])
    expect(findRescanningTagPatterns({ 'src/x.ts': 'const G = /[^>]*/g' })).toEqual([])
  })
})
