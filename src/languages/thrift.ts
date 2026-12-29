/** Apache Thrift IDL symbol extractor: structs, unions, exceptions, enums and services, the functions inside each service, typedefs, and constants. Imports are `include "file.thrift"` targets. */

import { cFunctionHeader, maskSource, quotedTarget, scanBraceLanguage, trailingIdentifier, trimEndChars, type BraceAdapterResult, type BraceLanguage, type Decl, type DeclContext } from './brace_engine.js'

const DEFINITION_RE = /^(struct|union|exception|service|enum|senum)\s+([A-Za-z_][\w.]*)/

/** The name after the closing bracket of a container type that began on the first line of `header`, or undefined when the brackets never close in it. */
function wrappedTypedefName(header: string): string | undefined {
  let depth = 0
  for (let i = 0; i < header.length; i++) {
    const c = header[i]
    if (c === '<') depth++
    else if (c === '>' && --depth <= 0) return /^\s*([A-Za-z_]\w*)/.exec(header.slice(i + 1))?.[1]
  }
  return undefined
}

function matchThrift(code: string, ctx: DeclContext): Decl | null {
  if (ctx.scope === 'top') {
    const d = DEFINITION_RE.exec(code)
    if (d !== null) return { name: d[2]!, kind: d[1]!, container: true, end: 'brace' }
    if (/^typedef\s/.test(code)) {
      const wrapped = bracketDelta(code) > 0 && /^typedef\s+[A-Za-z_][\w.]*\s*</.test(code)
      const name = wrapped ? wrappedTypedefName(ctx.header()) : trailingIdentifier(trimEndChars(code, ';, \t'))?.name
      return name === undefined ? null : { name, kind: 'typedef', end: 'line' }
    }
    if (/^const\s/.test(code) && code.includes('=')) {
      const name = trailingIdentifier(code.slice(0, code.indexOf('=')).trimEnd())?.name
      return name === undefined ? null : { name, kind: 'const', end: 'line' }
    }
    return null
  }
  if (ctx.scope === 'container' && ctx.parentKind === 'service') {
    const fn = cFunctionHeader(code)
    if (fn !== null && fn.qualifier === '') return { name: fn.name, kind: 'method', end: 'line' }
  }
  return null
}

const THRIFT: BraceLanguage = {
  lex: { lineComments: ['//', '#'], blockComment: ['/*', '*/'], quotes: '"\'' },
  match: matchThrift,
  importOf: (code, raw) => (/^include\s/.test(code) ? quotedTarget(raw) : null),
  docComments: true,
}

/** Net bracket depth change of one blanked line. */
function bracketDelta(line: string): number {
  let d = 0
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '(' || c === '[' || c === '{' || c === '<') d++
    else if (c === ')' || c === ']' || c === '}' || c === '>') d--
  }
  return d
}

/** The last line (0-based) of a declaration starting at `from`: where its brackets are balanced at a line end, then, for a method, the lines of a following `throws (...)` list. -1 when they do not balance before `limit`. */
function declarationEnd(masked: readonly string[], from: number, limit: number, method: boolean): number {
  let depth = 0
  let end = -1
  for (let l = from; l <= limit; l++) {
    depth = Math.max(0, depth + bracketDelta(masked[l]!))
    if (depth === 0) {
      end = l
      break
    }
  }
  if (end < 0 || !method) return end
  let next = end + 1
  while (next <= limit && masked[next]!.trim() === '') next++
  if (next > limit || !/^throws\s*\(/.test(masked[next]!.trim())) return end
  depth = 0
  for (let l = next; l <= limit; l++) {
    depth = Math.max(0, depth + bracketDelta(masked[l]!))
    if (depth === 0) return l
  }
  return end
}

export function extractThrift(content: string, filePath: string): BraceAdapterResult {
  const result = scanBraceLanguage(content, filePath, THRIFT)
  const symbols = result.symbols
  if (!symbols.some((s) => s.kind === 'method' || s.kind === 'const' || s.kind === 'typedef')) return result
  const masked = maskSource(content, THRIFT.lex).split('\n')
  const rawLines = content.split(/\r?\n/)
  // Symbols come in line order, so the next later start and the enclosing service are found in one forward pass.
  const nextStart: number[] = new Array<number>(symbols.length).fill(masked.length + 1)
  for (let i = symbols.length - 2; i >= 0; i--) {
    nextStart[i] = symbols[i + 1]!.lineStart > symbols[i]!.lineStart ? symbols[i + 1]!.lineStart : nextStart[i + 1]!
  }
  let service: (typeof symbols)[number] | undefined
  const widened = symbols.map((s, i) => {
    if (s.kind === 'service') service = s
    if (s.kind !== 'method' && s.kind !== 'const' && s.kind !== 'typedef') return s
    // A wrapped declaration stops before the next symbol and before the closing line of its service.
    let limit = Math.min(masked.length - 1, nextStart[i]! - 2)
    if (s.kind === 'method' && service !== undefined && service.name === s.parent) limit = Math.min(limit, service.lineEnd - 2)
    const end = declarationEnd(masked, s.lineStart - 1, limit, s.kind === 'method')
    if (end + 1 <= s.lineEnd) return s
    return { ...s, lineEnd: end + 1, body: rawLines.slice(s.lineStart - 1, end + 1).join('\n') }
  })
  return { symbols: widened, imports: result.imports }
}
