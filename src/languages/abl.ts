/** Progress OpenEdge ABL adapter: internal PROCEDUREs and FUNCTIONs, CLASS, INTERFACE and ENUM types with their METHODs, CONSTRUCTORs and DESTRUCTORs as children, and DEFINE TEMP-TABLE outside a routine. A statement ends at a period, and a block header at a colon, followed by whitespace; every other colon-ended header (DO:, FOR EACH x:, CASE x:, CATCH, ON ... DO:) is tracked only so each END closes the right block. `/* ... *\/` comments (which nest), `//` comments, quoted strings (with `~` escapes), `{...}` include references and `&` preprocessor lines never produce symbols. Keywords are case-insensitive. Imports are `{file.i}` include references and USING types. */

import type { AdapterImport } from './common.js'
import { MAX_CONDITIONAL_NESTING } from './brace_engine.js'
import { SpanCollector, wordBeforeParen, type StatementAdapterResult } from './span_collector.js'

interface Statement {
  /** Statement text with comments and include references removed and string contents blanked. */
  readonly text: string
  readonly line: number
  readonly endLine: number
  /** `:` for a block header, `.` for a statement. */
  readonly terminator: string
}

/** An `&IF`, `&ELSEIF`/`&ELSE` or `&ENDIF` line and the index of the statement that follows it. */
interface ConditionalLine {
  readonly at: number
  readonly arm: 'if' | 'else' | 'endif'
}

interface Scan {
  readonly statements: Statement[]
  readonly includes: AdapterImport[]
  readonly arms: ConditionalLine[]
}

/** The arm an `&` preprocessor line starts, or null for `&GLOBAL-DEFINE` and the rest. */
function conditionalArmOfAbl(line: string): ConditionalLine['arm'] | null {
  const m = /^&(IF|ELSEIF|ELSE|ENDIF)(?![\w-])/i.exec(line.trimStart())
  if (m === null) return null
  const word = m[1]!.toUpperCase()
  return word === 'IF' ? 'if' : word === 'ENDIF' ? 'endif' : 'else'
}

function isSpace(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f'
}

function ablStatements(rawLines: readonly string[]): Scan {
  const statements: Statement[] = []
  const includes: AdapterImport[] = []
  const arms: ConditionalLine[] = []
  let text = ''
  let start = 0
  let quote = ''
  let comment = 0
  let brace = 0
  let braceText = ''
  let braceLine = 0
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!
    if (comment === 0 && quote === '' && brace === 0 && text.trim() === '' && line.trimStart().startsWith('&')) {
      const arm = conditionalArmOfAbl(line)
      if (arm !== null) arms.push({ at: statements.length, arm })
      continue
    }
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!
      if (comment > 0) {
        if (ch === '/' && line[j + 1] === '*') {
          comment++
          j++
        } else if (ch === '*' && line[j + 1] === '/') {
          comment--
          j++
        }
        continue
      }
      if (brace > 0) {
        if (ch === '{') brace++
        else if (ch === '}') brace--
        if (brace === 0) {
          const target = braceText.trim().split(/\s+/)[0] ?? ''
          // `{&name}` is a preprocessor name and `{1}` an include argument; only a file reference is an import.
          if (target !== '' && !/^[&\d*]/.test(target)) includes.push({ kind: 'include', target, line: braceLine })
          text += ' '
        } else braceText += ch
        continue
      }
      if (quote !== '') {
        if (ch === '~') {
          text += '  '
          j++
        } else if (ch === quote) {
          quote = ''
          text += ch
        } else text += ' '
        continue
      }
      if (ch === '/' && line[j + 1] === '*') {
        comment = 1
        j++
        continue
      }
      if (ch === '/' && line[j + 1] === '/') break
      if (ch === '{') {
        brace = 1
        braceText = ''
        braceLine = i + 1
        continue
      }
      if ((ch === '.' || ch === ':') && isSpace(line[j + 1])) {
        const t = text.trim()
        if (t !== '') statements.push({ text: t, line: start, endLine: i + 1, terminator: ch })
        text = ''
        start = 0
        continue
      }
      if (ch === '"' || ch === "'") quote = ch
      if (start === 0 && !isSpace(ch)) start = i + 1
      text += ch
    }
    text += ' '
  }
  return { statements, includes, arms }
}

const isWordChar = (ch: string): boolean => /[\w#$%&-]/.test(ch)

/** True when `word` is `full` or an abbreviation of it at least `min` characters long. */
function keyword(word: string, full: string, min: number): boolean {
  return word.length >= min && full.startsWith(word)
}

// Single words that open a block by themselves; any other lone word before a colon is a block label.
const LONE_BLOCK_WORDS: ReadonlySet<string> = new Set(['DO', 'REPEAT', 'FINALLY', 'GET', 'SET'])
const TYPE_KINDS: ReadonlyMap<string, string> = new Map([
  ['CLASS', 'class'],
  ['INTERFACE', 'interface'],
  ['ENUM', 'enum'],
])
const MEMBER_KINDS: ReadonlyMap<string, string> = new Map([
  ['METHOD', 'method'],
  ['CONSTRUCTOR', 'constructor'],
  ['DESTRUCTOR', 'destructor'],
])
const DEFINE_MODIFIERS: ReadonlySet<string> = new Set(['NEW', 'GLOBAL', 'SHARED', 'PRIVATE', 'PROTECTED', 'PACKAGE-PRIVATE', 'PACKAGE-PROTECTED', 'PUBLIC', 'STATIC', 'SERIALIZABLE', 'NON-SERIALIZABLE'])

interface Open {
  readonly index: number | undefined
  /** What a header in a later `&IF` arm must repeat to be taken for this block: its role, kind and name. */
  readonly key: string
  /** `type` for a class, interface or enum; `routine` for a procedure, function, method, constructor or destructor. */
  readonly role: 'type' | 'routine' | 'block'
}

/** The last dotted segment of a type name: `acme.inventory.Item` is looked up as `Item`. */
function typeName(word: string): string {
  const dot = word.lastIndexOf('.')
  return dot >= 0 ? word.slice(dot + 1) : word
}

export function extractAbl(content: string, filePath: string): StatementAdapterResult {
  const spans = new SpanCollector(filePath)
  if (content.includes('\0')) return { symbols: [], imports: [] }
  const rawLines = content.split(/\r?\n/)
  const { statements, includes, arms } = ablStatements(rawLines)
  const imports: AdapterImport[] = [...includes]
  const stack: Open[] = []
  // Per open `&IF`: the stack height at it and the blocks its earlier arms left open. A header in a later arm that repeats one of them is the same routine, so it takes that block over instead of opening a second.
  const conditionals: ({ height: number; held: Open[]; byKey: Map<string, Open[]>; live: Set<Open> } | null)[] = []
  let previous = 0

  // The open types, innermost last, and how many routines are open: kept beside the stack so each statement asks a question in one step and not by walking every open block.
  const openTypes: Open[] = []
  let openRoutines = 0
  const push = (o: Open): void => {
    stack.push(o)
    if (o.role === 'type') openTypes.push(o)
    else if (o.role === 'routine') openRoutines++
  }
  const pop = (): Open | undefined => {
    const o = stack.pop()
    if (o?.role === 'type') openTypes.pop()
    else if (o?.role === 'routine') openRoutines--
    return o
  }
  // A header repeated in a later arm takes over the block an earlier arm left open, found by key in constant time.
  const opened = (name: string, kind: string, line: number, role: 'type' | 'routine', parent?: string): Open => {
    const key = `${role}|${kind}|${name}`
    const top = conditionals[conditionals.length - 1]
    const again = top?.byKey.get(key)?.pop()
    if (again !== undefined) {
      top!.live.delete(again)
      return again
    }
    return { index: spans.open(name, kind, line, parent), role, key }
  }
  const owner = (): string => (openTypes.length === 0 ? '' : spans.name(openTypes[openTypes.length - 1]!.index))
  const inRoutine = (): boolean => openRoutines > 0

  let nextArm = 0
  const applyArms = (before: number): void => {
    while (nextArm < arms.length && arms[nextArm]!.at <= before) {
      const { arm } = arms[nextArm++]!
      const top = conditionals[conditionals.length - 1]
      if (arm === 'if') {
        conditionals.push(conditionals.length < MAX_CONDITIONAL_NESTING ? { height: stack.length, held: [], byKey: new Map(), live: new Set() } : null)
      } else if (arm === 'else') {
        if (top) {
          // Each popped block is held once, by a loop, so a very long arm is neither spread into a call nor searched twice.
          while (stack.length > top.height) {
            const o = pop()!
            top.held.push(o)
            top.live.add(o)
            const same = top.byKey.get(o.key)
            if (same === undefined) top.byKey.set(o.key, [o])
            else same.push(o)
          }
        }
      } else {
        conditionals.pop()
        // Blocks no later arm took over belong to the arm read first: they stay open, as they were without an `&ELSE`.
        if (top) for (let k = top.held.length - 1; k >= 0; k--) if (top.live.delete(top.held[k]!)) push(top.held[k]!)
      }
    }
  }

  for (const [at, st] of statements.entries()) {
    applyArms(at)
    const words = st.text.split(/\s+/)
    const upper = words.map((w) => w.toUpperCase())
    const w0 = upper[0]!
    if (st.terminator === ':') {
      if (words.length === 1 && !LONE_BLOCK_WORDS.has(w0.replace(/\(.*$/, ''))) continue
      if (keyword(w0, 'PROCEDURE', 5)) {
        push(opened(words[1] ?? '', 'procedure', st.line, 'routine'))
      } else if (w0 === 'FUNCTION') {
        push(opened(wordBeforeParen(words[1] ?? '', isWordChar) || (words[1] ?? ''), 'function', st.line, 'routine'))
      } else if (TYPE_KINDS.has(w0)) {
        push(opened(typeName(words[1] ?? ''), TYPE_KINDS.get(w0)!, st.line, 'type'))
      } else if (MEMBER_KINDS.has(w0)) {
        push(opened(wordBeforeParen(st.text, isWordChar), MEMBER_KINDS.get(w0)!, st.line, 'routine', owner()))
      } else {
        const top = conditionals[conditionals.length - 1]
        const again = top?.byKey.get('block')?.pop()
        if (again !== undefined) {
          top!.live.delete(again)
          push(again)
        } else push({ index: undefined, role: 'block', key: 'block' })
      }
    } else if (w0 === 'END') {
      const o = pop()
      if (o) spans.close(o.index, st.endLine)
    } else if (MEMBER_KINDS.has(w0) && owner() !== '' && !inRoutine()) {
      // An abstract or interface method: one statement, no body, so its span ends where the statement does.
      spans.close(spans.open(wordBeforeParen(st.text, isWordChar), MEMBER_KINDS.get(w0)!, st.line, owner()), st.endLine)
    } else if (keyword(w0, 'DEFINE', 3) && !inRoutine()) {
      let k = 1
      while (k < upper.length && DEFINE_MODIFIERS.has(upper[k]!)) k++
      if (upper[k] === 'TEMP-TABLE' && words[k + 1] !== undefined) spans.close(spans.open(words[k + 1]!, 'temp_table', st.line, owner()), st.endLine)
    } else if (w0 === 'USING' && words[1] !== undefined) {
      imports.push({ kind: 'import', target: words[1], line: st.line })
    }
    previous = st.endLine
  }
  applyArms(statements.length)
  for (const o of stack) spans.close(o.index, previous)
  return { symbols: spans.finish(rawLines), imports }
}

// The ABL sniff lives in sniff.ts so language detection on the hook path does not load this adapter.
export { ABL_SNIFF_CHARS, isAblSource } from './sniff.js'
