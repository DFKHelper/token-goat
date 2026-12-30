/** Elixir symbol extractor — regex-based (no tree-sitter grammar needed). Extracts: modules (defmodule), protocols (defprotocol), protocol implementations (defimpl), functions (def/defp/defdelegate), macros (defmacro/defmacrop), guards (defguard/defguardp), and structs (defstruct/defexception). Private and macro forms are extracted with a 'function' kind (no separate private variant). */

import { MAX_SYMBOLS_PER_FILE } from '../constants.js'
import type { SymbolEntry } from '../parser_types.js'
import {
  stripLineComment,
  stripMultilineStringSpan,
  type AdapterImport,
  type MultilineStringState,
  makeLineSymbol,
} from './common.js'

interface ModuleFrame {
  name: string
  endKeywordNeeded: boolean
  // true for a non-def/defmodule block frame (quote/case/cond/try/receive/if/unless/with, or any other `do ... end` construct) pushed only to keep the stack balanced against its own `end` -- it must never be reported as a parent, so parent lookup walks past these to the nearest real def/defmodule frame. Mirrors lua.ts's isBlock/nearestFunctionName fix.
  isBlock: boolean
  // Index in `symbols` of the def/defmodule this frame opened, so its one-line placeholder span can be widened to the real body when the matching `end` pops the frame. Undefined for block frames, which own no symbol.
  symbolIndex?: number
}

// A def head still waiting for the line that opens its `do ... end` block.
interface PendingDefHead {
  name: string
  symbolIndex: number
  // Net unclosed `(`/`[`/`{` across the head lines so far.
  depth: number
  // The last head line ends in a binary operator, `when` or a comma, so the next line continues it.
  dangling: boolean
}

// Net bracket count of one line with string literals blanked, so a `")"` inside a string does not close the head.
function bracketDelta(line: string): number {
  const code = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '')
  return (code.match(/[([{]/g)?.length ?? 0) - (code.match(/[)\]}]/g)?.length ?? 0)
}

// A head line that ends in `when`, a comma or a binary operator cannot be the last line of the head.
const DANGLING_RE = /(?:,|\bwhen|\band|\bor|\bin|&&|\|\||[+\-*/<>=!|&])\s*$/

// The keyword-list form `do: expr` of a one-line def body.
const DO_KEYWORD_RE = /(?:^|[\s,)])do:/

// A line whose last token is `do:`, so the keyword body continues on the following, more-indented lines (the shape `mix format` emits for a one-liner too long for one line).
const DO_KEYWORD_AT_EOL_RE = /(?:^|[\s,)])do:$/

// A `do:` keyword body still being read: its continuation lines are those indented deeper than the def head's own line.
interface KeywordBody {
  symbolIndex: number
  headIndent: number
  // Net unclosed brackets of the body so far: while positive, the lines up to the closer belong to it.
  depth: number
  // The do: ended its line, so the body also runs over the more-indented lines that follow.
  byIndent: boolean
}

/** Leading whitespace width of a line. */
function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

/** Nearest enclosing real def/defmodule name, skipping past non-def block frames. */
function nearestDefName(stack: readonly ModuleFrame[]): string | undefined {
  for (let i = stack.length - 1; i >= 0; i--) {
    const frame = stack[i]!
    if (!frame.isBlock) return frame.name
  }
  return undefined
}

// `defmodule Foo` or `defmodule Foo.Bar` (qualified module names are common)
const MODULE_RE = /^defmodule\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)/

// `defprotocol Sizeable do` / `defprotocol My.Nested.Proto do` -- a protocol is a named, module-like container (a `do ... end` body of `def` signatures). It was absent here, so the protocol name was dropped AND its body pushed only an anonymous *block* frame: every `def` inside it was orphaned to the top level (parent lost) instead of attributed to the protocol. `defprotocol` never false-matches FUNC_RE/PRIVATE_FUNC_RE (`def(?:macro)?`/`defp` both require whitespace immediately after the keyword, which the `protocol`/`rotocol` tail denies).
const PROTOCOL_RE = /^defprotocol\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)/

// `def name(...)`, `def name do`, `defmacro name(...)`, operator functions like `def +(...)` (Elixir allows operator overloads). This also matches `defmacro` -- there is no separate macro regex, since `def(?:macro)?` already covers both and both are indexed as 'function'. The Kernel module defines four more named-callable forms with the same `keyword name(...)` head (Elixir Kernel docs: defmacrop/2, defguard/1, defguardp/1, defdelegate/2); none matched before, because `def(?:macro)?\s+` needs whitespace right after `defmacro`, so a private macro, every guard, and every delegated function was absent from the index.
const FUNC_RE = /^def(?:macrop?|guardp?|delegate)?\s+([A-Za-z_][A-Za-z0-9_!?]*|[+\-*/%=!<>&|^~]+)/

// `defimpl Size, for: Map do` (Elixir Kernel docs: defimpl/3) defines the module `Size.Map`, so that is the name it is indexed under; with no `for:` the implementation is for the enclosing module. It used to push only an anonymous block frame, so each `def` in the body was reported with no parent and read as a stray top-level function.
const IMPL_RE = /^defimpl\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)(?:\s*,\s*for:\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*))?/

// `defp name(...)` — private function (same pattern as def but with defp keyword)
const PRIVATE_FUNC_RE = /^defp\s+([A-Za-z_][A-Za-z0-9_!?]*|[+\-*/%=!<>&|^~]+)/

// `defstruct field1: type, field2: type` — struct definition; `defexception` defines the module's struct as well (Elixir Kernel docs: defexception/1), so it is indexed the same way.
const STRUCT_RE = /^def(?:struct|exception)\b/

// The `fn` keyword, not the atom `:fn`, a keyword key `fn:` or a field `.fn`.
const FN_KEYWORD_RE = /(?<![\w:.?])fn\b(?!:)/

// A line that ends a wait for the arrow of a wrapped `fn`: any `def` form, `defmodule`, or `end`.
const FN_WAIT_ENDS_RE = /^(?:def\w*\b|end\b)/

// The character literal `?#` (a `?` that is not the tail of an identifier such as `valid?`), which must not start a comment.
const CHAR_HASH_RE = /(?<![A-Za-z0-9_])\?#/g

export function extractElixir(
  content: string,
  filePath: string,
): { symbols: SymbolEntry[]; imports: AdapterImport[] } {
  const symbols: SymbolEntry[] = []
  const imports: AdapterImport[] = []
  const lines = content.split(/\r?\n/)

  const moduleStack: ModuleFrame[] = []
  let mlState: MultilineStringState | null = null
  let pending: PendingDefHead | undefined
  let keywordBody: KeywordBody | undefined
  let pendingFn = false

  // Widen a def's recorded span so it ends on `lineEnd`, re-slicing the stored body to match.
  const extendDefSpan = (symbolIndex: number, lineEnd: number): void => {
    const open = symbols[symbolIndex]
    if (open !== undefined && lineEnd > open.lineStart) {
      symbols[symbolIndex] = { ...open, lineEnd, body: lines.slice(open.lineStart - 1, lineEnd).join('\n') }
    }
  }

  // A `do:` that ends its line leaves the body on the next lines: track it so they extend the def's span.
  const trackKeywordBody = (symbolIndex: number, stripped: string): void => {
    const open = symbols[symbolIndex]
    if (open === undefined) return
    const byIndent = DO_KEYWORD_AT_EOL_RE.test(stripped)
    const at = stripped.search(DO_KEYWORD_RE)
    const depth = at < 0 ? 0 : Math.max(0, bracketDelta(stripped.slice(at)))
    if (byIndent || depth > 0) keywordBody = { symbolIndex, headIndent: indentOf(lines[open.lineStart - 1] ?? ''), depth, byIndent }
  }

  // Open the def's block frame when its own line ends in `do`, keep it pending when the head is unfinished, and leave a `, do: expr` one-liner frameless.
  const settleDefHead = (name: string, stripped: string): void => {
    const symbolIndex = symbols.length - 1
    if (/\bdo\s*$/.test(stripped)) {
      moduleStack.push({ name, endKeywordNeeded: true, isBlock: false, symbolIndex })
    } else if (!DO_KEYWORD_RE.test(stripped)) {
      pending = { name, symbolIndex, depth: bracketDelta(stripped), dangling: DANGLING_RE.test(stripped) }
    } else {
      trackKeywordBody(symbolIndex, stripped)
    }
  }

  for (let i = 0; i < lines.length; i++) {
    if (symbols.length >= MAX_SYMBOLS_PER_FILE) break
    const rawLine = lines[i] ?? ''
    const lineNum = i + 1

    // Mask heredoc spans (`"""` / `'''`, state carried across lines) before anything reads the line. `@doc`/`@moduledoc` bodies are heredocs and routinely hold example code, so without this a `def` in a doc example was indexed as a real function AND stole the parent of the next real one, while a bare `end` in an `iex>` example popped the enclosing module frame and orphaned every symbol declared after it.
    const { code: masked, state: nextMlState } = stripMultilineStringSpan(rawLine, mlState, 'elixir')
    mlState = nextMlState

    // Strip a trailing `#` line comment (Elixir uses `#` for line comments).
    const line = stripLineComment(masked.replace(CHAR_HASH_RE, '?_'), ['#']).trimEnd()
    const stripped = line.trim()

    // A `do:` keyword body ends at a blank line or the first line that is not indented deeper than its def; deeper lines belong to the body, so they extend the def's span and are never read as new constructs.
    if (keywordBody !== undefined) {
      if (keywordBody.depth > 0 && (!stripped || indentOf(masked) > keywordBody.headIndent)) {
        if (stripped) {
          extendDefSpan(keywordBody.symbolIndex, lineNum)
          keywordBody.depth += bracketDelta(stripped)
          if (keywordBody.depth <= 0 && !keywordBody.byIndent) keywordBody = undefined
        }
        continue
      }
      if (keywordBody.depth > 0) keywordBody.depth = 0
      if (!keywordBody.byIndent) {
        keywordBody = undefined
      } else if (rawLine.trim() === '') {
        keywordBody = undefined
      } else if (stripped && indentOf(masked) <= keywordBody.headIndent) {
        keywordBody = undefined
      } else {
        if (stripped) extendDefSpan(keywordBody.symbolIndex, lineNum)
        continue
      }
    }

    if (!stripped) {
      continue
    }

    // An `fn` head wrapped over several lines opens its block on the line that carries the `->`.
    if (pendingFn && FN_WAIT_ENDS_RE.test(stripped)) pendingFn = false
    if (pendingFn) {
      if (stripped.includes('->')) {
        moduleStack.push({ name: '', endKeywordNeeded: true, isBlock: true })
        pendingFn = false
      }
      continue
    }

    // A def head that has not reached its `do` yet (multi-line params, a `when` guard on the next line, `),` then `do: expr`) stays pending: its continuation lines belong to the head, so they must not be read as new constructs, and the `do` line is the one that opens the block the matching `end` closes.
    if (pending !== undefined) {
      const startsContinuation = /^(?:when\b|do\b|,|\|)/.test(stripped)
      if (pending.depth <= 0 && !pending.dangling && !startsContinuation) {
        pending = undefined
      } else if (pending.depth <= 0 && DO_KEYWORD_RE.test(stripped) && !/\bdo\s*$/.test(stripped)) {
        // The do: line of a wrapped head: its value may open brackets that close lines later, and those lines belong to the def.
        extendDefSpan(pending.symbolIndex, lineNum)
        trackKeywordBody(pending.symbolIndex, stripped)
        pending = undefined
        continue
      } else {
        pending.depth += bracketDelta(stripped)
        pending.dangling = DANGLING_RE.test(stripped)
        if (pending.depth <= 0 && /\bdo\s*$/.test(stripped)) {
          moduleStack.push({ name: pending.name, endKeywordNeeded: true, isBlock: false, symbolIndex: pending.symbolIndex })
          pending = undefined
        } else if (pending.depth <= 0 && DO_KEYWORD_RE.test(stripped)) {
          // `def f(x),` then `do: expr` on its own line: the one-liner ends on the line that carries `do:`, unless the `do:` ends the line and its body follows.
          extendDefSpan(pending.symbolIndex, lineNum)
          trackKeywordBody(pending.symbolIndex, stripped)
          pending = undefined
        }
        continue
      }
    }

    // Whether this line's construct opens a `do ... end` block that will need a matching `end` to close (the standard multi-line `def foo(x) do` form). A one-liner like `def foo(x), do: expr` does NOT open a block -- it has no matching `end` -- so it must NOT push a frame, or the next real `end` in the file would incorrectly pop it instead of the enclosing module/function frame it actually belongs to.
    const opensDoBlock = /\bdo\s*$/.test(stripped)

    // Whether this line opens a `fn ... end` block -- Elixir's anonymous-function keyword closes with a bare `end`, never with `do`, so a do-less multi-clause fn stored to a variable (`handler = fn`) or passed inline (`Enum.map(list, fn x ->`) was invisible to opensDoBlock above: no frame was pushed for it, so its closing `end` fell through to the final pop-check below and prematurely popped the enclosing function/module's real frame instead, corrupting parent attribution for every symbol declared after it. A `fn ... end` that is fully self-contained on one line (already balanced) must NOT push a frame, hence the `!/\bend\b/` guard.
    const opensFnBlock = FN_KEYWORD_RE.test(stripped) && !/\bend\b/.test(stripped) && /(?:fn|->)\s*$/.test(stripped)

    // defmodule Foo / defmodule Foo.Bar
    const modM = MODULE_RE.exec(stripped)
    if (modM) {
      const modName = modM[1] ?? ''
      symbols.push(makeLineSymbol(filePath, modName, 'class', lineNum, stripped.slice(0, 200), undefined, lines, 'hash'))
      // A `, do:` one-liner has no `end` of its own, so it stays frameless like a def's `do:` form.
      if (DO_KEYWORD_RE.test(stripped)) trackKeywordBody(symbols.length - 1, stripped)
      else moduleStack.push({ name: modName, endKeywordNeeded: true, isBlock: false, symbolIndex: symbols.length - 1 })
      continue
    }

    // defprotocol Sizeable -- index as a named 'protocol' type and push a real (non-block) frame so the `def` signatures in its body are parented to it, mirroring defmodule.
    const protoM = PROTOCOL_RE.exec(stripped)
    if (protoM) {
      const protoName = protoM[1] ?? ''
      symbols.push(makeLineSymbol(filePath, protoName, 'protocol', lineNum, stripped.slice(0, 200), undefined, lines, 'hash'))
      moduleStack.push({ name: protoName, endKeywordNeeded: true, isBlock: false, symbolIndex: symbols.length - 1 })
      continue
    }

    // defimpl Proto, for: Type -- indexed as the module it compiles to, with a real frame so its defs are parented to it. A list target (`for: [A, B]`) names no single module, so the protocol name alone is used.
    const implM = IMPL_RE.exec(stripped)
    if (implM) {
      const protoName = implM[1] ?? ''
      const target = implM[2] ?? (/\bfor:/.test(stripped) ? undefined : nearestDefName(moduleStack))
      const implName = target !== undefined ? `${protoName}.${target}` : protoName
      symbols.push(makeLineSymbol(filePath, implName, 'impl', lineNum, stripped.slice(0, 200), undefined, lines, 'hash'))
      if (opensDoBlock) {
        moduleStack.push({ name: implName, endKeywordNeeded: true, isBlock: false, symbolIndex: symbols.length - 1 })
      }
      continue
    }

    // def/defp/defmacro inside a module. Each pushes its own frame when it opens a `do` block, so its own `end` pops itself rather than prematurely popping the enclosing module frame (the bug this fix addresses: previously only defmodule pushed a frame, so the FIRST function's `end` popped the module, and every function after it in the same module lost its parent attribution).
    const fm = FUNC_RE.exec(stripped)
    if (fm) {
      const fname = fm[1] ?? ''
      const parent = nearestDefName(moduleStack)
      if (parent !== undefined) {
        symbols.push(makeLineSymbol(filePath, fname, 'function', lineNum, stripped.slice(0, 200), parent, lines, 'hash'))
      } else {
        // Top-level function (not inside a module) — still index it
        symbols.push(makeLineSymbol(filePath, fname, 'function', lineNum, stripped.slice(0, 200), undefined, lines, 'hash'))
      }
      settleDefHead(fname, stripped)
      continue
    }

    // defp (private function) — index the same way as def
    const pfm = PRIVATE_FUNC_RE.exec(stripped)
    if (pfm) {
      const fname = pfm[1] ?? ''
      const parent = nearestDefName(moduleStack)
      if (parent !== undefined) {
        symbols.push(makeLineSymbol(filePath, fname, 'function', lineNum, stripped.slice(0, 200), parent, lines, 'hash'))
      } else {
        symbols.push(makeLineSymbol(filePath, fname, 'function', lineNum, stripped.slice(0, 200), undefined, lines, 'hash'))
      }
      settleDefHead(fname, stripped)
      continue
    }

    // defstruct — index as a special symbol
    if (STRUCT_RE.test(stripped)) {
      const parent = nearestDefName(moduleStack)
      if (parent !== undefined) {
        symbols.push(makeLineSymbol(filePath, '__struct__', 'var', lineNum, stripped.slice(0, 200), parent, lines, 'hash'))
      }
      continue
    }

    // Any other `do ... end` construct (quote/case/cond/try/receive/if/unless/with, etc.), or a do-less `fn ... end` block -- push a placeholder block frame so its `end` doesn't prematurely pop a real def/module frame and corrupt parent attribution for whatever comes after it.
    if (opensDoBlock || opensFnBlock) {
      moduleStack.push({ name: '', endKeywordNeeded: true, isBlock: true })
      continue
    }
    if (FN_KEYWORD_RE.test(stripped) && !/\bend\b/.test(stripped) && !/\bfn\b.*->/.test(stripped)) {
      pendingFn = true
      continue
    }

    // Pop finished frames when we see `end` keyword. `\b` after `end` (not just a following space or end-of-string) also matches the very common `end)`/`end,`/`end}` closers that appear when an anonymous fn or a nested block is itself the last argument of a call, e.g. `Enum.map(list, fn x -> x end)`: without the boundary check, that line matched none of the old three checks, so the fn block's frame was never popped and the NEXT real `end` in the file (the enclosing def's own) was consumed to close it instead, ballooning that def's span into everything after it and misattributing every following sibling's parent. Widen the popped def/defmodule's placeholder span to its real body (its `end` line) so `read "mod.ex::fn"` returns the whole function, not just its signature line. Block frames carry no symbolIndex and are skipped. Guarded on lineNum so a malformed source cannot produce an inverted span.
    if (/^end\b(?!:)/.test(stripped)) {
      if (moduleStack.length > 0) {
        const popped = moduleStack.pop()
        if (popped !== undefined && popped.symbolIndex !== undefined) {
          const open = symbols[popped.symbolIndex]
          if (open !== undefined && lineNum > open.lineStart) {
            symbols[popped.symbolIndex] = { ...open, lineEnd: lineNum, body: lines.slice(open.lineStart - 1, lineNum).join('\n') }
          }
        }
      }
    }
  }

  return { symbols, imports }
}
