/** Modules the hook entry must not load at start-up. Every tool call starts a hook, and V8 parses every byte of the eager set before running any of it, so a module that only the indexer or an installer needs costs every host on every call. Each name below was once in that set and was cut by moving what the hook needed into a smaller module; this reads the built files, as dist_chunks_deduped.test.ts does, and names the chain of chunks that pulls one back in. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { HOOK_BUNDLE, ROOT } from '../helpers/bundle.js'
import { pinnedPopulation } from './population.js'

const DIST = path.join(ROOT, 'dist')

/** Module to the reason it has no business in the start-up set. */
const KEPT_OUT: Readonly<Record<string, string>> = {
  'src/parser.ts': 'the index writer and the regex fallback: the hook folds a read through parser_treesitter_parse.ts, which holds only the tree-sitter half',
  'src/parser_treesitter_parse.ts': 'the tree-sitter half of the parser: a hook that folds a source read loads it on first need through tree_sitter_fold.ts, and a start does not',
  'src/parser_treesitter.ts': 'the tree-sitter symbol extractors, reached only through parser_treesitter_parse.ts',
  'src/parser_refs.ts': 'the reference extractor of the indexer, reached only through parser_treesitter_parse.ts',
  'src/parser_structured.ts': 'the YAML, TOML, JSON, CSS and Markdown symbol extractors of the indexer; the section reader takes its line scanners from structured_line_scan.ts',
}

/** A module the hook does need, so an empty or misread set cannot pass for a clean one. */
const MUST_STAY = ['src/hooks_read.ts', 'src/section_reader.ts', 'src/tree_sitter_fold.ts']

/** Chunk filenames `file` imports with a static `import ... from "./..."`; a deferred `import("./...")` is not one. */
function staticEdges(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8')
  const out = new Set<string>()
  for (const re of [/from\s*"(\.\/[^"]+\.mjs)"/g, /(?:^|[;\n])import\s*"(\.\/[^"]+\.mjs)"/g]) {
    for (const m of text.matchAll(re)) if (m[1] !== undefined) out.add(path.basename(m[1]))
  }
  return [...out]
}

/** Each chunk the hook entry reaches by static edges, with the chunk it was first reached from. */
function eagerSet(): Map<string, string | null> {
  const parent = new Map<string, string | null>([[path.basename(HOOK_BUNDLE), null]])
  const queue = [path.basename(HOOK_BUNDLE)]
  while (queue.length > 0) {
    const from = queue.shift()!
    for (const to of staticEdges(path.join(DIST, from))) {
      if (parent.has(to) || !fs.existsSync(path.join(DIST, to))) continue
      parent.set(to, from)
      queue.push(to)
    }
  }
  return parent
}

/** CAPTURE: esbuild writes `// src/<module>` above each module it inlines; the names come from the built file itself. */
function modulesOf(file: string): Set<string> {
  const out = new Set<string>()
  for (const m of fs.readFileSync(path.join(DIST, file), 'utf8').matchAll(/^\/\/ (src\/[\w./-]+)$/gm)) out.add(m[1]!)
  return out
}

function chainTo(parent: ReadonlyMap<string, string | null>, chunk: string): string {
  const chain: string[] = []
  for (let at: string | null | undefined = chunk; at !== null && at !== undefined; at = parent.get(at)) chain.unshift(at)
  return chain.join(' -> ')
}

/** The shortest run of static imports in src/ from the hook library to `target`, for the message: the built chunks say which file holds a module, this says which import put it there. */
function sourceChain(target: string): string {
  const entry = 'src/hook_lib.ts'
  const parent = new Map<string, string | null>([[entry, null]])
  const queue = [entry]
  while (queue.length > 0) {
    const from = queue.shift()!
    const text = fs.readFileSync(path.join(ROOT, from), 'utf8')
    for (const m of text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^'"]*?(?:from\s*)?['"](\.[^'"]+)['"]/gm)) {
      const base = path.posix.join(path.posix.dirname(from), m[1]!.replace(/\.js$/, ''))
      const to = [`${base}.ts`, `${base}/index.ts`].find((c) => fs.existsSync(path.join(ROOT, c)))
      if (to === undefined || parent.has(to)) continue
      parent.set(to, from)
      queue.push(to)
    }
  }
  const chain: string[] = []
  for (let at: string | null | undefined = target; at !== null && at !== undefined; at = parent.get(at)) chain.unshift(at)
  return parent.has(target) ? chain.join(' -> ') : `(no static import chain found for ${target})`
}

describe('the hook start-up set leaves out indexer and installer code', () => {
  const parent = eagerSet()
  const holders = new Map<string, string[]>()
  for (const chunk of parent.keys()) {
    for (const mod of modulesOf(chunk)) holders.set(mod, [...(holders.get(mod) ?? []), chunk])
  }

  it('read the hook entry and a set that holds what the hook needs', () => {
    expect(fs.existsSync(HOOK_BUNDLE), `${HOOK_BUNDLE} is missing: the build did not run`).toBe(true)
    pinnedPopulation({ what: 'modules in the hook start-up set', items: [...holders.keys()], floor: 50, mustInclude: MUST_STAY })
  })

  for (const [mod, why] of Object.entries(KEPT_OUT)) {
    it(`does not load ${mod}`, () => {
      const chunks = holders.get(mod) ?? []
      expect(
        chunks.map((c) => `${chainTo(parent, c)}  |  imports: ${sourceChain(mod)}`),
        `${mod} is back in the hook start-up set (${why}). It rides in a chunk reached by the first chain below; the last link of the import chain is the one to cut, or move what that importer takes into a leaf module:`,
      ).toEqual([])
    })
  }
})
