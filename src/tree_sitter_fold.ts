/** The hook's door to the tree-sitter parse code, which a hook start does not load: the parse chunk is imported on first need, and until then these answer as if tree-sitter were unavailable while noting that the answer was premature. A caller that can await loads the chunk first ({@link loadTreeSitterFold}); a sync caller that met the premature answer asks {@link throwIfTreeSitterNeeded} and its async owner loads and runs it again, so the final answer is the one the eager import gave. */
import { TREE_SITTER_LANGUAGES } from './language_specs.js'
import type { Language } from './language_specs.js'
import type * as ParseModule from './parser_treesitter_parse.js'
import type { SymbolEntry } from './parser_types.js'

type ParseApi = typeof ParseModule

/** Thrown to an async owner when a sync fold answered "unavailable" only because the parse chunk was not loaded yet. */
export class TreeSitterNeeded extends Error {
  constructor() {
    super('tree-sitter parse code is not loaded yet')
    this.name = 'TreeSitterNeeded'
  }
}

let api: ParseApi | null = null
let loadFailed = false
let needed = false

/** Import the parse chunk once; a failed import is final for this process and reads as "tree-sitter unavailable", the way a missing native module already does. */
export async function loadTreeSitterFold(): Promise<void> {
  if (api !== null || loadFailed) return
  try {
    api = await import('./parser_treesitter_parse.js')
  } catch {
    loadFailed = true
  }
}

/** Whether a premature answer was given since the last {@link clearTreeSitterNeeded}. */
export function treeSitterWasNeeded(): boolean {
  return needed
}

export function clearTreeSitterNeeded(): void {
  needed = false
}

/** Throw {@link TreeSitterNeeded} when a premature answer was given, leaving the mark cleared. */
export function throwIfTreeSitterNeeded(): void {
  if (!needed) return
  needed = false
  throw new TreeSitterNeeded()
}

/** The parse API when it is loaded; otherwise null, with the premature answer noted unless the load already failed. */
function loaded(): ParseApi | null {
  if (api !== null) return api
  if (!loadFailed) needed = true
  return null
}

/** The same answer as parser_treesitter_parse.ts's: a language outside the tree-sitter set is false without loading anything. */
export function isTreeSitterAvailable(lang: Language): boolean {
  if (!TREE_SITTER_LANGUAGES.includes(lang)) return false
  return loaded()?.isTreeSitterAvailable(lang) ?? false
}

/** The same answer as parser_treesitter_parse.ts's. */
export function treeSitterCoreAvailable(language?: string): boolean {
  if (language !== undefined) return isTreeSitterAvailable(language as Language)
  return loaded()?.treeSitterCoreAvailable() ?? false
}

/** The same answer as parser_treesitter_parse.ts's; null when the parse chunk is not loaded. */
export function parseSourceSymbolsTreeSitterOnly(content: string, filePath: string, language: Language): SymbolEntry[] | null {
  return loaded()?.parseSourceSymbolsTreeSitterOnly(content, filePath, language) ?? null
}

/** Drop the loaded chunk and every mark, so a test can start from a hook that has just begun. */
export function resetTreeSitterFoldForTesting(): void {
  api = null
  loadFailed = false
  needed = false
}
