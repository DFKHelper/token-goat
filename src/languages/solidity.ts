/** Solidity symbol extractor: contracts, interfaces and libraries with their state variables, functions, constructors, fallback and receive functions, modifiers, structs, enums, events and errors, plus file-level functions, structs, enums, errors and user-defined value types. Imports are the quoted path of each `import` form. */

import { quotedTarget, scanBraceLanguage, type BraceAdapterResult, type BraceLanguage, type Decl, type DeclContext } from './brace_engine.js'

const CONTRACT_RE = /^(?:abstract\s+)?(contract|interface|library)\s+([A-Za-z_$][\w$]*)/
const FUNCTION_RE = /^function\s+([A-Za-z_$][\w$]*)/
const SPECIAL_FUNCTION_RE = /^(constructor|fallback|receive)\s*\(/
const MODIFIER_RE = /^modifier\s+([A-Za-z_$][\w$]*)/
const TYPE_RE = /^(struct|enum)\s+([A-Za-z_$][\w$]*)/
const LINE_RE = /^(event|error)\s+([A-Za-z_$][\w$]*)/
const VALUE_TYPE_RE = /^type\s+([A-Za-z_$][\w$]*)\s+is\b/

// Words that open a statement, a header continuation or another declaration, so a line starting with one is no state variable.
const NOT_A_VARIABLE_TYPE = new Set([
  'public', 'private', 'internal', 'external', 'view', 'pure', 'payable', 'virtual', 'override', 'returns', 'return', 'is', 'using', 'emit',
  'revert', 'require', 'assert', 'if', 'for', 'while', 'do', 'else', 'delete', 'new', 'assembly', 'unchecked', 'try', 'catch', 'let', 'type',
  'event', 'error', 'struct', 'enum', 'modifier', 'constructor', 'fallback', 'receive', 'function', 'contract', 'interface', 'library',
  'abstract', 'import', 'pragma', 'constant', 'immutable', 'transient',
])
const VARIABLE_MODIFIERS = new Set(['public', 'private', 'internal', 'constant', 'immutable', 'transient'])
const BUILTIN_TYPE_START_RE = /^(?:mapping\b|u?int\d*\b|bool\b|address\b|string\b|bytes\d*\b|byte\b|u?fixed\d*(?:x\d+)?\b)/
const WORD_RE = /[A-Za-z_$][\w$]*/y

/** The index after the group that opens at `at`, or -1 when it never closes. */
function skipGroup(text: string, at: number, open: string, close: string): number {
  let depth = 0
  for (let i = at; i < text.length; i++) {
    const ch = text[i]
    if (ch === open) depth++
    else if (ch === close && --depth === 0) return i + 1
  }
  return -1
}

function wordAt(text: string, at: number): string {
  WORD_RE.lastIndex = at
  return WORD_RE.exec(text)?.[0] ?? ''
}

function skipSpace(text: string, at: number): number {
  let i = at
  while (i < text.length && /\s/.test(text[i]!)) i++
  return i
}

/** The name in a state variable header (`TYPE [public|constant|...] NAME [= value]`, wrapped or not), or null. Linear. */
function stateVariableName(header: string): string | null {
  let at = skipSpace(header, 0)
  const typeWord = wordAt(header, at)
  if (typeWord === '') return null
  at += typeWord.length
  if (typeWord === 'mapping') {
    at = skipSpace(header, at)
    if (header[at] !== '(') return null
    at = skipGroup(header, at, '(', ')')
    if (at < 0) return null
  } else {
    while (header[at] === '.') {
      const part = wordAt(header, at + 1)
      if (part === '') return null
      at += 1 + part.length
    }
    if (typeWord === 'address') {
      const next = skipSpace(header, at)
      if (wordAt(header, next) === 'payable') at = next + 'payable'.length
    }
  }
  for (;;) {
    at = skipSpace(header, at)
    if (header[at] !== '[') break
    at = skipGroup(header, at, '[', ']')
    if (at < 0) return null
  }
  for (;;) {
    at = skipSpace(header, at)
    const word = wordAt(header, at)
    if (word === '') return null
    at += word.length
    if (VARIABLE_MODIFIERS.has(word)) continue
    if (word === 'override') {
      const next = skipSpace(header, at)
      if (header[next] === '(') {
        at = skipGroup(header, next, '(', ')')
        if (at < 0) return null
      }
      continue
    }
    at = skipSpace(header, at)
    return at >= header.length || (header[at] === '=' && header[at + 1] !== '=') ? word : null
  }
}

/** A state variable of a contract body. A line that has neither `;` nor `=` yet must open with a built-in type, so a wrapped function header's modifier line is never read as one. */
function matchStateVariable(code: string, ctx: DeclContext): Decl | null {
  if (ctx.scope !== 'container') return null
  const first = wordAt(code, 0)
  if (first === '' || NOT_A_VARIABLE_TYPE.has(first)) return null
  if (!code.includes(';') && !code.includes('=') && !BUILTIN_TYPE_START_RE.test(code)) return null
  const name = stateVariableName(ctx.header())
  return name === null ? null : { name, kind: 'variable', end: 'brace' }
}

function matchSolidity(code: string, ctx: DeclContext): Decl | null {
  if (ctx.scope === 'top') {
    const c = CONTRACT_RE.exec(code)
    if (c !== null) return { name: c[2]!, kind: c[1]!, container: true, end: 'brace' }
  }
  if (ctx.scope !== 'top' && ctx.scope !== 'container') return null
  const f = FUNCTION_RE.exec(code)
  if (f !== null) return { name: f[1]!, kind: 'function', end: 'brace' }
  const sp = SPECIAL_FUNCTION_RE.exec(code)
  if (sp !== null) return { name: sp[1]!, kind: sp[1] === 'constructor' ? 'constructor' : 'function', end: 'brace' }
  const m = MODIFIER_RE.exec(code)
  if (m !== null) return { name: m[1]!, kind: 'modifier', end: 'brace' }
  const t = TYPE_RE.exec(code)
  if (t !== null) return { name: t[2]!, kind: t[1]!, end: 'brace' }
  const l = LINE_RE.exec(code)
  if (l !== null) return { name: l[2]!, kind: l[1]!, end: 'brace' }
  const v = VALUE_TYPE_RE.exec(code)
  if (v !== null) return { name: v[1]!, kind: 'type', end: 'brace' }
  return matchStateVariable(code, ctx)
}

const SOLIDITY: BraceLanguage = {
  lex: { lineComments: ['//'], blockComment: ['/*', '*/'], quotes: '"\'' },
  match: matchSolidity,
  importOf: (code, raw) => (/^import\b|^\}\s*from\b/.test(code) ? quotedTarget(raw) : null),
  docComments: true,
}

export function extractSolidity(content: string, filePath: string): BraceAdapterResult {
  return scanBraceLanguage(content, filePath, SOLIDITY)
}
