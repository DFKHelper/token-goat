/** JSONC (JSON with line and block comments and trailing commas) support shared by the MCP bridge writers and the JSON read commands. tsconfig.json, jsconfig.json, VS Code settings and devcontainer.json are JSONC in practice: `tsc --init` writes comments and a trailing comma into every tsconfig it creates. */
import { createRequire } from 'node:module'
import type { ParseError } from 'jsonc-parser'
import type * as JsoncParser from 'jsonc-parser'

// Loaded on first use, not at module scope: cli.ts statically imports the bridge modules, so a top-level require here would run on every invocation of the binary, including every hook and every `--version`.
let jsoncParser: typeof JsoncParser | undefined
export function jsonc(): typeof JsoncParser {
  jsoncParser ??= createRequire(import.meta.url)('jsonc-parser') as typeof JsoncParser
  return jsoncParser
}

// jsonc-parser's SyntaxKind is a `const enum`, which verbatimModuleSyntax cannot read through a type-only import; these are its published values.
const CLOSE_BRACE = 2
const CLOSE_BRACKET = 4
const COMMA = 5
const LINE_COMMENT = 12
const BLOCK_COMMENT = 13
const LINE_BREAK = 14
const WHITESPACE = 15
const EOF = 17

/** Rewrites valid JSONC as strict JSON by dropping comments and trailing commas. Tokens are copied as raw source slices, never through the scanner's decoded token value, so string literals and their escapes survive byte-for-byte. */
function jsoncToJson(text: string): string {
  const scanner = jsonc().createScanner(text, false)
  const out: string[] = []
  let heldComma = false
  let heldTrivia: string[] = []
  for (let kind = scanner.scan(); kind !== EOF; kind = scanner.scan()) {
    if (kind === LINE_COMMENT || kind === BLOCK_COMMENT) continue
    const raw = text.slice(scanner.getTokenOffset(), scanner.getTokenOffset() + scanner.getTokenLength())
    if (heldComma) {
      if (kind === LINE_BREAK || kind === WHITESPACE) {
        heldTrivia.push(raw)
        continue
      }
      if (kind !== CLOSE_BRACE && kind !== CLOSE_BRACKET) out.push(',')
      out.push(...heldTrivia)
      heldComma = false
      heldTrivia = []
    }
    if (kind === COMMA) heldComma = true
    else out.push(raw)
  }
  if (heldComma) out.push(',', ...heldTrivia)
  return out.join('')
}

/** Drops one leading U+FEFF. Windows editors (Notepad, PowerShell 5 `Set-Content -Encoding UTF8`, Visual Studio's "UTF-8 with signature") save JSON with a byte-order mark that `JSON.parse` and jsonc-parser both reject, while the hosts that own these files read them fine. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** Recognizes tool output overflow/preview preambles (e.g. Copilot CLI "Output too large to read at once... Preview (first 500 chars):"). */
const TOOL_PREAMBLE_RE = /(?:output too large|preview \(first|\bpreview:|\bcontent preview:)/i

/** Extracts embedded JSON/JSONC when tool outputs wrap content in text preambles (e.g. Copilot CLI "Output too large to read at once... Preview (first 500 chars):"). */
function extractEmbeddedJson(text: string): string | null {
  const firstBrace = text.indexOf('{')
  const firstBracket = text.indexOf('[')
  let startIdx = -1
  if (firstBrace !== -1 && firstBracket !== -1) {
    startIdx = Math.min(firstBrace, firstBracket)
  } else if (firstBrace !== -1) {
    startIdx = firstBrace
  } else if (firstBracket !== -1) {
    startIdx = firstBracket
  }
  if (startIdx <= 0) return null

  // Ensure the preamble looks like tool output or preview text, not arbitrary broken source or commented files
  const preamble = text.slice(0, startIdx)
  if (!TOOL_PREAMBLE_RE.test(preamble) && !preamble.includes('---') && !preamble.includes('===')) {
    return null
  }

  const candidate = text.slice(startIdx).trim()
  if ((candidate.startsWith('{') && candidate.endsWith('}')) || (candidate.startsWith('[') && candidate.endsWith(']'))) {
    return candidate
  }
  return null
}

interface RawJsonHost {
  rawJSON(text: string): unknown
}

// Whether the engine has JSON.rawJSON (V8 11.4, Node 21+; the Node 22.16 floor has it). Without it no integer is kept.
const RAW_JSON_SUPPORTED = typeof (JSON as unknown as RawJsonHost).rawJSON === 'function'

/** A whole number too big to hold exactly as a JavaScript number, kept with the digits the file wrote. Only the printing parse makes one: it prints as those digits and reads as its number everywhere else. */
export class LargeInteger {
  readonly #text: string
  readonly #numeric: number

  constructor(text: string) {
    this.#text = text
    this.#numeric = Number(text)
  }

  /** The number a filter, comparison or range reads, which is what JavaScript holds for the digits. */
  get numeric(): number {
    return this.#numeric
  }

  /** The digits the file wrote: what a text match and an exact comparison read, since `String()` rounds them to a double. */
  get digits(): string {
    return this.#text
  }

  // JSON.stringify emits the digits the file wrote, unquoted, wherever this value sits in the tree.
  toJSON(): unknown {
    // A written form JSON has no literal for (0644, 0o644) goes out as a string, since JSON refuses it as a number.
    return JSON_NUMBER.test(this.#text) ? (JSON as unknown as RawJsonHost).rawJSON(this.#text) : this.#text
  }

  toString(): string {
    return String(this.#numeric)
  }

  valueOf(): number {
    return this.#numeric
  }
}

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/

export const DECIMAL_INTEGER = /^-?(0|[1-9]\d*)$/

/** A number the file wrote in a form its value does not print as (0644, 1e3, 1.10); null when the text is the value's own form or is not a number. */
export function writtenNumberFor(text: string): LargeInteger | null {
  if (!RAW_JSON_SUPPORTED || text === '' || text.trim() !== text || text === String(Number(text))) return null
  return Number.isNaN(Number(text)) ? null : new LargeInteger(text)
}

/** The kept form of a decimal integer a JavaScript number cannot hold exactly; null for any other text. */
export function largeIntegerFor(text: string): LargeInteger | null {
  if (!RAW_JSON_SUPPORTED || !DECIMAL_INTEGER.test(text) || Number.isSafeInteger(Number(text))) return null
  return new LargeInteger(text)
}

// A large integer always has at least 16 digits in a row, so the reviver runs only on text that has such a run.
const SIXTEEN_DIGITS = /\d{16}/

function parseJsonText(text: string, keepLargeIntegers: boolean): unknown {
  if (!keepLargeIntegers || !RAW_JSON_SUPPORTED || !SIXTEEN_DIGITS.test(text)) return JSON.parse(text)
  // `context.source` is the text the file wrote; it is absent on an engine without source access, which keeps the plain value.
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    const source = context?.source
    if (typeof value === 'number' && source !== undefined) return largeIntegerFor(source) ?? value
    return value
  })
}

/** Parses JSON for a command that prints values, keeping each whole number too big for a JavaScript number as its digits. */
export function parseJsonKeepingLargeIntegers(text: string): unknown {
  return parseJsonText(text, true)
}

/** Parses strict JSON with `JSON.parse`, falling back to JSONC only when the strict parse fails and the text is otherwise well-formed JSONC. The fallback still ends in `JSON.parse`, so a `__proto__` key stays an own property and a duplicate key keeps its last value, exactly as for strict JSON. Text that is not valid JSONC rethrows the strict parser's error, so a broken file reports the same message it always did. Pass `allowTrailingComma: false` for a consumer that strips comments but still parses with strict `JSON.parse` (Gemini CLI, Qwen Code), so a trailing comma is refused just as that consumer refuses it. */
export function parseJsonOrJsonc(
  raw: string,
  opts: { allowTrailingComma?: boolean; keepLargeIntegers?: boolean } = {},
): unknown {
  const text = stripBom(raw)
  const keep = opts.keepLargeIntegers === true
  try {
    return parseJsonText(text, keep) as unknown
  } catch (strictError) {
    // 1. Try full JSONC parse on text first, so leading block comments with braces/brackets don't fool embedded extraction.
    const fullErrors: ParseError[] = []
    jsonc().parse(text, fullErrors, { allowTrailingComma: opts.allowTrailingComma !== false, disallowComments: false, allowEmptyContent: false })
    if (fullErrors.length === 0) {
      try {
        return parseJsonText(jsoncToJson(text), keep) as unknown
      } catch {
        // Fall through to embedded extraction if full JSONC parse failed during JSON conversion
      }
    }

    // 2. Fall back to embedded JSON/JSONC extraction for tool previews with preambles
    const embedded = extractEmbeddedJson(text)
    if (embedded !== null) {
      try {
        return parseJsonText(embedded, keep) as unknown
      } catch {
        const embeddedErrors: ParseError[] = []
        jsonc().parse(embedded, embeddedErrors, { allowTrailingComma: opts.allowTrailingComma !== false, disallowComments: false, allowEmptyContent: false })
        if (embeddedErrors.length === 0) {
          try {
            return parseJsonText(jsoncToJson(embedded), keep) as unknown
          } catch {
            // Fall through to throwing strictError
          }
        }
      }
    }

    throw strictError
  }
}

/** True for text whose braces balance and that holds an unquoted object key; quoted strings and comments are skipped, so a quoted key or a word in a comment does not count. */
export function looksLikeUnquotedKeyJson5(raw: string): boolean {
  let depth = 0
  let sawUnquotedKey = false
  let i = 0
  // The last significant character, so a bare word counts as a key only after an opening brace or a comma.
  let prev = ''
  while (i < raw.length) {
    const ch = raw.charAt(i)
    const next = raw.charAt(i + 1)
    if (ch === '"' || ch === "'") {
      i++
      while (i < raw.length && raw.charAt(i) !== ch) i += raw.charAt(i) === '\\' ? 2 : 1
      i++
      prev = ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw.charAt(i) !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      const end = raw.indexOf('*/', i + 2)
      i = end === -1 ? raw.length : end + 2
      continue
    }
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
    if (depth < 0) return false
    if ((prev === '{' || prev === ',') && /[A-Za-z_$]/.test(ch)) {
      let k = i
      while (k < raw.length && /[\w$]/.test(raw.charAt(k))) k++
      while (k < raw.length && /\s/.test(raw.charAt(k))) k++
      if (raw.charAt(k) === ':') sawUnquotedKey = true
      i = k
      prev = 'w'
      continue
    }
    if (!/\s/.test(ch)) prev = ch
    i++
  }
  return depth === 0 && sawUnquotedKey
}
