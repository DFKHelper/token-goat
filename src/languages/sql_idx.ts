/** SQL DDL extractor — CREATE TABLE/VIEW/FUNCTION/PROCEDURE/INDEX/TRIGGER names. Pure-regex, case-insensitive. Handles multiple SQL dialects (PostgreSQL, MySQL, SQLite, SQL Server, Oracle) via permissive CREATE DDL patterns. */

import type { SymbolEntry } from '../parser_types.js'
import type { MiniSection } from './common.js'
import {
  assignFlatEndLines,
  buildLineIndex,
  makeSymbolEmitter,
  offsetToLine,
  propagateEndLinesToSymbols,
} from './common.js'
import { countContentLines } from '../util.js'

const MAX_SYMBOLS = 10_000 // raised from 500: see makeSymbolEmitter's own comment in common.ts for the measurement
const MAX_HEADING_LEN = 128

// SQL identifier: bare, double-quoted, backtick-quoted, or bracket-quoted. Qualified names are captured as a single token, up to the four parts SQL Server permits (server.database.schema.object); BigQuery/Snowflake/SQL Server three-part names (project.dataset.table, db.schema.table) are common, and capturing only two segments would name the symbol after its schema and silently drop the real object name.
const LETTER = 'A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u167F\u1681-\u1FFF'
const BARE = `[${LETTER}_][${LETTER}0-9_$]*`
// Every one of the three delimited-identifier forms escapes its own closing delimiter by doubling it: `""` in a SQL:2016 delimited identifier, ` `` ` in a MySQL backtick-quoted identifier, `]]` in a T-SQL bracketed identifier. Without the doubled alternative the match stops at the first half of the escape, so `"a.""b".c` was captured as `"a."` and indexed under the name `a.`, which is a name the file never declares. The two branches of each alternation are disjoint on their first character, so the repetition cannot backtrack ambiguously.
const QUOTED = '"(?:[^"]|""){1,128}"|`(?:[^`]|``){1,128}`|\\[(?:[^\\]]|\\]\\]){1,128}\\]'
const NAME_PAT = `(?:${QUOTED}|${BARE})(?:\\.(?:${QUOTED}|${BARE})){0,3}`

function makeCreateRe(objectKw: string, optPrefix = ''): RegExp {
  return new RegExp(
    `(?<!\\w)CREATE\\s+${optPrefix}${objectKw}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${NAME_PAT})`,
    'gi',
  )
}

// `OR REPLACE` (PostgreSQL, Oracle, MySQL views) and T-SQL's `OR ALTER` (SQL Server 2016 SP1, CREATE PROCEDURE/FUNCTION/VIEW/TRIGGER) are the same slot; only the first was accepted, so every `CREATE OR ALTER` object in a SQL Server file was missing.
const OR_REPLACE = '(?:OR\\s+(?:REPLACE|ALTER)\\s+)?'
// PostgreSQL CREATE TABLE and CREATE SEQUENCE: `CREATE [ [ GLOBAL | LOCAL ] { TEMPORARY | TEMP } | UNLOGGED ] TABLE`; only a bare TEMP/TEMPORARY was accepted, so UNLOGGED and GLOBAL/LOCAL TEMPORARY tables were missing.
const PERSISTENCE = '(?:(?:(?:GLOBAL|LOCAL)\\s+)?TEMP(?:ORARY)?\\s+|UNLOGGED\\s+)?'
const TABLE_RE = makeCreateRe('TABLE', `(?:OR\\s+REPLACE\\s+)?${PERSISTENCE}`)
const VIEW_RE = makeCreateRe('VIEW', `${OR_REPLACE}(?:TEMP(?:ORARY)?\\s+)?`)
const MATERIALIZED_VIEW_RE = makeCreateRe('MATERIALIZED\\s+VIEW', '(?:OR\\s+REPLACE\\s+)?(?:TEMP(?:ORARY)?\\s+)?')
// Oracle's editioning keyword sits between `OR REPLACE` and the object keyword on a PL/SQL unit: `CREATE [OR REPLACE] [EDITIONABLE | NONEDITIONABLE] PACKAGE` (https://docs.oracle.com/en/database/oracle/oracle-database/23/lnpls/CREATE-PACKAGE-statement.html).
const EDITIONING = '(?:(?:EDITIONABLE|NONEDITIONABLE)\\s+)?'
const FUNCTION_RE = makeCreateRe('FUNCTION', `${OR_REPLACE}${EDITIONING}`)
// T-SQL accepts `PROC` as the short spelling of `PROCEDURE` (SQL Server docs, CREATE PROCEDURE: `CREATE [ OR ALTER ] { PROC | PROCEDURE }`) and it is the common one in real T-SQL.
const PROCEDURE_RE = makeCreateRe('PROC(?:EDURE)?', `${OR_REPLACE}${EDITIONING}`)
const SEQUENCE_RE = makeCreateRe('SEQUENCE', PERSISTENCE)
const INDEX_RE = new RegExp(
  `(?<!\\w)CREATE\\s+(?:UNIQUE\\s+)?INDEX(?:\\s+CONCURRENTLY)?\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?!ON\\b)(${NAME_PAT})`,
  'gi',
)
const TRIGGER_RE = makeCreateRe('TRIGGER', `${OR_REPLACE}${EDITIONING}(?:CONSTRAINT\\s+)?`)
// `TYPE BODY` is its own object; without the lookahead `CREATE TYPE BODY t` was indexed as a type named `BODY`.
const TYPE_RE = makeCreateRe('TYPE(?!\\s+BODY\\b)', `(?:OR\\s+REPLACE\\s+)?${EDITIONING}`)
const TYPE_BODY_RE = makeCreateRe('TYPE\\s+BODY', `(?:OR\\s+REPLACE\\s+)?${EDITIONING}`)
// PL/SQL package spec and body (https://docs.oracle.com/en/database/oracle/oracle-database/23/lnpls/CREATE-PACKAGE-BODY-statement.html).
const PACKAGE_RE = makeCreateRe('PACKAGE(?!\\s+BODY\\b)', `(?:OR\\s+REPLACE\\s+)?${EDITIONING}`)
const PACKAGE_BODY_RE = makeCreateRe('PACKAGE\\s+BODY', `(?:OR\\s+REPLACE\\s+)?${EDITIONING}`)
const SCHEMA_RE = makeCreateRe('SCHEMA')
const MACRO_RE = makeCreateRe('MACRO', `${OR_REPLACE}(?:TEMP(?:ORARY)?\\s+)?`)
const SECRET_RE = makeCreateRe('SECRET', `${OR_REPLACE}(?:PERSISTENT\\s+)?`)
const EXTENSION_RE = makeCreateRe('EXTENSION')
const DOMAIN_RE = makeCreateRe('DOMAIN')
const AGGREGATE_RE = makeCreateRe('AGGREGATE', OR_REPLACE)
const POLICY_RE = makeCreateRe('POLICY')
const RULE_RE = makeCreateRe('RULE', OR_REPLACE)
const OPERATOR_RE = makeCreateRe('OPERATOR(?!\\s+(?:CLASS|FAMILY)\\b)', OR_REPLACE)
const SYNONYM_RE = makeCreateRe('SYNONYM', `${OR_REPLACE}(?:PUBLIC\\s+)?`)
const DATABASE_LINK_RE = makeCreateRe('DATABASE\\s+LINK', '(?:PUBLIC\\s+)?')
const CLUSTER_RE = makeCreateRe('CLUSTER')
const CONTEXT_RE = makeCreateRe('CONTEXT', `${OR_REPLACE}`)

const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [TABLE_RE, 'sql_table'],
  [VIEW_RE, 'sql_view'],
  [MATERIALIZED_VIEW_RE, 'sql_view'],
  [FUNCTION_RE, 'sql_function'],
  [PROCEDURE_RE, 'sql_procedure'],
  [INDEX_RE, 'sql_index'],
  [TRIGGER_RE, 'sql_trigger'],
  [TYPE_RE, 'sql_type'],
  [TYPE_BODY_RE, 'sql_type_body'],
  [PACKAGE_RE, 'sql_package'],
  [PACKAGE_BODY_RE, 'sql_package_body'],
  [SCHEMA_RE, 'sql_schema'],
  [SEQUENCE_RE, 'sql_sequence'],
  [MACRO_RE, 'sql_macro'],
  [SECRET_RE, 'sql_secret'],
  [EXTENSION_RE, 'sql_extension'],
  [DOMAIN_RE, 'sql_domain'],
  [AGGREGATE_RE, 'sql_aggregate'],
  [POLICY_RE, 'sql_policy'],
  [RULE_RE, 'sql_rule'],
  [OPERATOR_RE, 'sql_operator'],
  [SYNONYM_RE, 'sql_synonym'],
  [DATABASE_LINK_RE, 'sql_database_link'],
  [CLUSTER_RE, 'sql_cluster'],
  [CONTEXT_RE, 'sql_context'],
]

// PL/SQL units that close with `END name;`, and the ones among them whose subprograms are indexed as children.
const PLSQL_UNIT_KINDS: ReadonlySet<string> = new Set(['sql_package', 'sql_package_body', 'sql_type_body', 'sql_procedure', 'sql_function', 'sql_trigger'])
const PLSQL_CONTAINER_KINDS: ReadonlySet<string> = new Set(['sql_package', 'sql_package_body', 'sql_type_body'])
// A subprogram declared or defined inside a package or type body, with the member modifiers an object type body allows.
const MEMBER_RE = new RegExp(`^[ \\t]*(?:(?:MAP|ORDER|MEMBER|STATIC|CONSTRUCTOR|FINAL|INSTANTIABLE|OVERRIDING|NOT)\\s+)*(PROCEDURE|FUNCTION)\\s+(${QUOTED}|${BARE})`, 'gim')

/** Blank the contents of SQL single-quoted string literals, `--` line comments, and `/* *\/` block comments in a single linear scan, replacing interior characters with spaces (keeping the quote delimiters and any newlines) so DDL keywords that merely appear inside a string value (e.g. dynamic SQL passed to `EXECUTE '...'`) are never matched by the `CREATE ...` patterns below, and neither comment marker ever gets treated as real syntax while inside an open string literal. Double-quoted spans are left untouched since double quotes delimit SQL identifiers (e.g. `CREATE TABLE "user"`), not string literals - blanking them would destroy legitimate delimited names. Length- and offset-preserving, like the other `strip*` helpers in `common.ts`, so `match.index` positions stay valid for line lookup. SQL's standard escape for a literal quote inside a string is a doubled quote (`''` inside a `'...'` string, `""` inside a `"..."` string) rather than a backslash - `common.ts`'s `isInsideStringLiteral`/`stripStringLiterals` assume backslash escaping, so they don't fit SQL's rule and this file needs its own quote-aware scanner. `--` and `/* *\/` comment handling used to live in separate pre-passes (`stripSqlLineComments`/`common.ts`'s `stripCstyleComments`) that ran before string-literal stripping. Both reset their quote-tracking at every newline, with no awareness that the current line started mid-way through an already-open multi-line string literal from a prior line - so a `--` or a `/*`-looking sequence inside a multi-line string got treated as real comment syntax, corrupting the rest of the file two ways: blanking a closing quote and flipping string-parity tracking for everything after (under-stripping: real string content eaten), or - worse - opening a phantom block comment that never finds a real `*\/` closer anywhere later in the file (since the file's actual `*\/`-shaped text, if any, is itself inside the same open string), silently dropping every real DDL statement after it to EOF (over-stripping: real code swallowed as comment). Folding both comment forms into this single stateful scan - which already tracks whether a string is open across line boundaries - fixes both directions: `--` and `/*` are only ever treated as comment starts when the scanner is not currently inside an open string. */
/** The index of the `'` closing the literal opened at `openIdx`, or -1 when nothing in the rest of the file closes it. Split out so that deciding "this really is a string" and blanking it afterwards walk one rule and cannot drift apart. Only the doubled-quote escape is honored: backslash escaping is MySQL's default and Postgres `E'...'`, while standard-conforming Postgres treats a backslash as an ordinary character, so honoring it unconditionally corrupts one dialect and ignoring it corrupts the other. */
function sqlSingleQuoteClose(text: string, openIdx: number): number {
  let i = openIdx + 1
  while (i < text.length) {
    if (text[i] === "'") {
      // Doubled quote: an escaped literal quote inside the string, not the terminator.
      if (text[i + 1] === "'") {
        i += 2
        continue
      }
      return i
    }
    i++
  }
  return -1
}

const DOLLAR_TAG_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y
const DELIMITER_RE = /DELIMITER[ \t]+(\S+)/iy
const ARRAY_KEYWORD_RE = /\bARRAY\s*$/i

/** True when the `[` at `i` opens or nests inside a PostgreSQL array literal (`ARRAY[...]`, `[[1,2],[3,4]]`) rather than a T-SQL bracketed name. */
function opensArrayLiteral(text: string, i: number, depth: number): boolean {
  return depth > 0 || text[i + 1] === '[' || ARRAY_KEYWORD_RE.test(text.slice(Math.max(0, i - 16), i))
}
// T-SQL local and global temporary table names (`#t`, `##t`) after a keyword that takes a table, which is no MySQL `#` comment.
const TSQL_TEMP_RE = /#{1,2}[A-Za-z_]/y
const TSQL_TEMP_AFTER_RE = /\b(?:TABLE|INTO|FROM|JOIN|UPDATE|DELETE|MERGE|USING|EXEC|EXECUTE|PROC|PROCEDURE)\s+$/i

// True when only blanks sit between the previous newline (or the start) and `i`; looks back at most 64 characters.
function atLineStart(text: string, i: number): boolean {
  for (let j = i - 1; j >= 0 && i - j <= 64; j--) {
    const c = text[j]
    if (c === '\n') return true
    if (c !== ' ' && c !== '\t') return false
  }
  return i <= 64
}

function stripSqlStringLiterals(text: string): string {
  let out = ''
  // A MySQL client `DELIMITER $$` (or other dollar-based token) is a statement terminator, not a PostgreSQL dollar quote, until `DELIMITER ;` resets it.
  let mysqlDelimiter: string | null = null
  const missingTags = new Set<string>()
  let failedScan = 0
  let arrayDepth = 0
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '$') {
      // PostgreSQL dollar-quoted string constant (`$$...$$` or `$tag$...$tag$`), legal anywhere a string literal is, not just a function body -- e.g. `DEFAULT $$It's a great day$$` is a common way to embed a value containing an apostrophe without doubling it. Without this branch that un-doubled apostrophe fell through to the `'` branch below as a phantom string opener with no matching close anywhere else in the file, blanking every DDL statement after it through EOF, exactly the failure mode the double-quote/backtick/bracket branches already guard against for their own delimiters. The tag (identifier chars only, may be empty) must be bounded by a `$` on each side to avoid misreading a bare `$` inside an ordinary `$`-bearing bare identifier (Oracle/legacy dialects permit `$` in unquoted names) as an opener.
      if (mysqlDelimiter !== null && text.startsWith(mysqlDelimiter, i)) {
        out += mysqlDelimiter
        i += mysqlDelimiter.length
        continue
      }
      DOLLAR_TAG_RE.lastIndex = i
      const tagMatch = i > 0 && /[A-Za-z0-9_$]/.test(text[i - 1]!) ? null : DOLLAR_TAG_RE.exec(text)
      if (tagMatch && !missingTags.has(tagMatch[0]) && failedScan <= 4 * text.length) {
        const delim = tagMatch[0]
        out += delim
        i += delim.length
        const closeIdx = text.indexOf(delim, i)
        if (closeIdx === -1) {
          // limit: one failed scan per distinct tag, all together capped at 4x the file; revisit-when: a real script has more than that many distinct unclosed tags
          missingTags.add(delim)
          failedScan += text.length - i
          continue
        }
        const end = closeIdx
        while (i < end) {
          out += text[i] === '\n' ? '\n' : ' '
          i++
        }
        if (closeIdx !== -1) {
          out += delim
          i += delim.length
        }
        continue
      }
    }
    if ((ch === 'D' || ch === 'd') && atLineStart(text, i)) {
      DELIMITER_RE.lastIndex = i
      const dm = DELIMITER_RE.exec(text)
      if (dm) {
        mysqlDelimiter = dm[1]!.includes('$') ? dm[1]! : null
        out += dm[0]
        i += dm[0].length
        continue
      }
    }
    if (ch === "'") {
      // Double quotes delimit SQL identifiers (e.g. `CREATE TABLE "user"`), not string literals - blanking them would destroy legitimate delimited names. Dynamic-SQL DDL keywords that need masking (e.g. `EXECUTE 'CREATE TABLE ...'`) are always inside a single-quoted string literal, never a double-quoted identifier. An opener nothing closes is evidence this masker misread the dialect, not evidence of a string running to EOF. The usual cause is a backslash-escaped apostrophe (`'it\'s fine'`): the backslash ends the span early here, and the real closing quote then opens a phantom string that blanks every later CREATE through EOF. Refusing to blank an unclosable span costs at most one stray extra symbol, which is the safer direction, and it needs no guess about which dialect the file is written in.
      const closeIdx = sqlSingleQuoteClose(text, i)
      if (closeIdx === -1) {
        out += ch
        i++
        continue
      }
      out += ch
      i++
      while (i < closeIdx) {
        out += text[i] === '\n' ? '\n' : ' '
        i++
      }
      out += "'"
      i++
      continue
    }
    if (ch === '"') {
      // A `"..."` delimited identifier's *contents* must pass through unblanked (unlike a single-quoted literal's contents, which are masked) - the whole point of this branch is preserving legitimate delimited names for downstream regex matching. But the span still needs to be consumed as one opaque unit here: standard SQL permits ANY character inside a delimited identifier, including `'`, `--`, and `/*`. Without this branch those characters fell through to the generic `out += ch` path below one at a time, so a `'` inside a quoted identifier (e.g. `"user's_data"`, a common possessive/label-style column or table name) opened a phantom single-quoted string on the *next* scan iteration that never found a real closing `'`, blanking every DDL statement after it through EOF. `""` is honored as the doubled-quote escape for a literal `"` inside the identifier, symmetric to `''` above.
      out += ch
      i++
      while (i < text.length) {
        const c = text[i]
        if (c === '"') {
          if (text[i + 1] === '"') {
            out += '""'
            i += 2
            continue
          }
          out += c
          i++
          break
        }
        out += c
        i++
      }
      continue
    }
    if (ch === '`') {
      // MySQL backtick-delimited identifier - same opaque-span rationale and phantom-string risk as the `"..."` branch above (an apostrophe inside `` `user's_data` `` would otherwise open an unterminated single-quoted string and blank the rest of the file). `` `` `` is the doubled-backtick escape for a literal backtick inside the identifier.
      out += ch
      i++
      while (i < text.length) {
        const c = text[i]
        if (c === '`') {
          if (text[i + 1] === '`') {
            out += '``'
            i += 2
            continue
          }
          out += c
          i++
          break
        }
        out += c
        i++
      }
      continue
    }
    if (ch === ';') arrayDepth = 0
    if (ch === ']' && arrayDepth > 0) {
      arrayDepth--
      out += ch
      i++
      continue
    }
    if (ch === '[' && opensArrayLiteral(text, i, arrayDepth)) {
      // A PostgreSQL array literal (`ARRAY[[1,2],[3,4]]`) is no quoted name: its `]]` is two closers, not the escape of one, so reading it as a bracketed name swallowed the text after it, comments included. A `;` ends the statement, so an unbalanced `[[` costs one statement.
      arrayDepth++
      out += ch
      i++
      continue
    }
    if (ch === '[') {
      // SQL Server bracket-delimited identifier - same rationale as the `"..."` and `` `...` `` branches above (an apostrophe inside `[user's_data]` would otherwise open an unterminated single-quoted string). `]]` is the doubled-bracket escape for a literal `]` inside the identifier. Unlike the other two forms the open/close delimiters differ, so there is no risk of misreading a bare `[` elsewhere in the file as a closer.
      out += ch
      i++
      while (i < text.length) {
        const c = text[i]
        if (c === ']') {
          if (text[i + 1] === ']') {
            out += ']]'
            i += 2
            continue
          }
          out += c
          i++
          break
        }
        out += c
        i++
      }
      continue
    }
    if (ch === '-' && text[i + 1] === '-') {
      // `--` line comment: only recognized outside a string literal (guaranteed here, since the branch above consumes any open `'...'` span in full before returning to this point). Blank to end of line, preserving the newline itself.
      while (i < text.length && text[i] !== '\n') {
        out += ' '
        i++
      }
      continue
    }
    if (ch === '#') {
      TSQL_TEMP_RE.lastIndex = i
      const tm = TSQL_TEMP_RE.exec(text)
      if (tm && TSQL_TEMP_AFTER_RE.test(out.slice(-24))) {
        out += tm[0]
        i += tm[0].length
        continue
      }
    }
    if (ch === '#' && text[i + 1] !== '>' && text[i + 1] !== '-') {
      // `#` line comment: MySQL/MariaDB's third comment form, alongside `--` and `/* */`. Same string-literal guarantee as `--` above. Without this branch, a `CREATE TABLE ...` sitting inside a `#` comment (leading or trailing) survives masking and gets matched by the DDL patterns below as a live symbol.
      //
      // Excluded when immediately followed by '>' or '-': PostgreSQL's own `#>`, `#>>`, and `#-` jsonb path-extraction operators start with a bare '#' too, and this masking pass is dialect-agnostic (this file's own doc comment claims Postgres support) -- treating those as a MySQL comment opener silently blanked the rest of the physical line, dropping any further DDL statement on that same line with no error.
      while (i < text.length && text[i] !== '\n') {
        out += ' '
        i++
      }
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      // `/* ... */` block comment: only recognized outside a string literal, same guarantee as `--` above. Blanks through to the closing `*/` (preserving newlines so line/offset positions downstream stay valid), or to EOF if unterminated.
      out += '  '
      i += 2
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  '
          i += 2
          break
        }
        out += text[i] === '\n' ? '\n' : ' '
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

function unquoteSegment(segment: string): string {
  const open = segment[0]
  if (open !== '"' && open !== '`' && open !== '[') return segment
  const close = open === '[' ? ']' : open
  if (segment.length < 2 || segment[segment.length - 1] !== close) return segment
  // A doubled closing delimiter inside the identifier is one character of the name, not a close followed by a reopen, so it collapses on the way out: `"a.""b"` names the column `a."b`.
  return segment.slice(1, -1).split(close + close).join(close)
}

// NAME_PAT captures a schema-qualified name (e.g. "public"."users") as a single token, so a naive unquote() that only strips one outer quote pair off the whole string leaves a schema-qualified quoted name corrupted: "public"."users" only has its outermost quotes stripped, yielding the garbage literal public"."users. Splitting on the dot that separates the two independently-quoted segments (while staying inside quote/bracket delimiters, since a quoted segment could itself legally contain a literal dot) and unquoting each segment separately avoids that.
function splitQualifiedSegments(name: string): string[] {
  const segments: string[] = []
  let start = 0
  let quote: string | null = null
  for (let i = 0; i < name.length; i++) {
    const ch = name[i]
    if (quote) {
      const close = quote === '[' ? ']' : quote
      if (ch === close) {
        // A doubled closing delimiter is the escape for that delimiter, so skip both halves and stay inside. For `"` and `` ` `` a naive close-then-reopen happens to land on the same parity, but for a bracketed identifier it does not: the second `]` of `[a]].b]` is not an opener, so the walk fell outside the identifier and split its literal dot into a second segment.
        if (name[i + 1] === close) { i++; continue }
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      quote = ch
      continue
    }
    if (ch === '.') {
      segments.push(name.slice(start, i))
      start = i + 1
    }
  }
  segments.push(name.slice(start))
  return segments
}

function unquote(name: string): string {
  return splitQualifiedSegments(name).map(unquoteSegment).join('.')
}

/** Find the next top-level `;` in `noStrings` starting at `fromIndex`, skipping over any "..."/`...`/[...] delimited-identifier span so a `;` embedded in a quoted identifier's name (e.g. `CREATE TABLE "a;b" (...)`) is never mistaken for the statement's real terminator. stripSqlStringLiterals preserves those spans verbatim (needed so NAME_PAT can still extract the identifier text) while single-quoted string literals are already blanked to spaces, so only these three delimiter forms need to be skipped here. */
function findStatementTerminator(noStrings: string, fromIndex: number): number {
  let i = fromIndex
  let arrayDepth = 0
  while (i < noStrings.length) {
    const c = noStrings[i]
    if (c === ';') return i
    if (c === ']' && arrayDepth > 0) {
      arrayDepth--
      i++
      continue
    }
    if (c === '[' && opensArrayLiteral(noStrings, i, arrayDepth)) {
      arrayDepth++
      i++
      continue
    }
    if (c === '"' || c === '`') {
      const close = c
      i++
      while (i < noStrings.length) {
        if (noStrings[i] === close) {
          if (noStrings[i + 1] === close) {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    if (c === '[') {
      i++
      while (i < noStrings.length) {
        if (noStrings[i] === ']') {
          if (noStrings[i + 1] === ']') {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    i++
  }
  return -1
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** `END name;` for a unit or subprogram named `name` (last segment of a qualified name), bare or double-quoted. */
function endNameRe(name: string): RegExp {
  const segments = name.split('.')
  const simple = escapeRegExp(segments[segments.length - 1] ?? name)
  return new RegExp(`(?<![\\w$])END\\s+(?:"${simple}"|${simple})\\s*;`, 'i')
}

const BARE_END_RE = /(?<![\w$])END(?:\s*;|(?=\s+GO\b)|\s*$)/gi

interface PlsqlUnit {
  readonly name: string
  readonly kind: string
  readonly index: number
  readonly matchEnd: number
  readonly line: number
}

const DELIMITER_LINE_RE = /^[ \t]*DELIMITER[ \t]+(\S+)/gim
// A T-SQL `GO [count]` batch line or an Oracle lone `/` line ends the statement before it.
const BATCH_LINE_RE = /^[ \t]*(?:GO(?:[ \t]+\d+)?|\/)[ \t]*\r?$/im

/** The index of the first element of `sorted` greater than `value`, or `sorted.length`. */
function firstAfter(sorted: readonly number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]! > value) hi = mid
    else lo = mid + 1
  }
  return lo
}

/** The client delimiter in force at `at` (the last `DELIMITER x` line before it), or null for the default `;`. */
function delimiterAt(delimiters: ReadonlyArray<{ index: number; token: string }>, at: number): string | null {
  let found: string | null = null
  let lo = 0
  let hi = delimiters.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (delimiters[mid]!.index < at) lo = mid + 1
    else hi = mid
  }
  if (lo > 0) found = delimiters[lo - 1]!.token
  return found === ';' ? null : found
}

/** The offset in `region` of the first active client delimiter, GO line or lone slash line, or -1. */
function routineBoundary(region: string, delimiter: string | null): number {
  const line = BATCH_LINE_RE.exec(region)?.index ?? -1
  const custom = delimiter === null ? -1 : region.indexOf(delimiter)
  if (line === -1) return custom
  return custom === -1 ? line : Math.min(line, custom)
}

/** PL/SQL spans and children: a named unit ends at its `END name;` when one appears before the next CREATE statement, and each PROCEDURE/FUNCTION inside a package spec, package body or type body becomes a child symbol. A declaration in a spec ends at its `;`; a definition in a body ends at its own `END name;`, or else just before the next sibling. Returns the unit end lines keyed like `singleLineEndLines`, and the children. */
function plsqlStructure(
  noStrings: string,
  lineIndex: number[],
  units: readonly PlsqlUnit[],
  createStarts: readonly number[],
  bodyStarts: ReadonlySet<number>,
  filePath: string,
  room: number,
): { ends: Map<string, number>; children: SymbolEntry[] } {
  const ends = new Map<string, number>()
  const children: SymbolEntry[] = []
  const delimiters = [...noStrings.matchAll(DELIMITER_LINE_RE)].map((d) => ({ index: d.index ?? 0, token: d[1]! }))
  // The start of the first create at each position that is no temporary table or index, which a routine body may hold.
  const topStart: number[] = new Array<number>(createStarts.length + 1)
  topStart[createStarts.length] = noStrings.length
  for (let k = createStarts.length - 1; k >= 0; k--) topStart[k] = bodyStarts.has(createStarts[k]!) ? topStart[k + 1]! : createStarts[k]!
  for (const u of units) {
    const after = firstAfter(createStarts, u.index)
    const nextCreate = createStarts[after] ?? noStrings.length
    const nextTop = topStart[after]!
    const delimiter = delimiterAt(delimiters, u.index)
    // A routine runs to its own terminator, so a temporary table or index created inside it is no next statement: look for the terminator up to the next create that is neither.
    let tail = noStrings.slice(u.matchEnd, nextTop)
    const boundary = routineBoundary(tail, delimiter)
    if (boundary === -1 && nextTop !== nextCreate) tail = tail.slice(0, nextCreate - u.matchEnd)
    const named = endNameRe(u.name).exec(tail)
    // The name after END is optional in PL/SQL, so without `END name;` the unit ends at the last bare `END;` before the next CREATE.
    const bareAll = named === null ? [...tail.matchAll(BARE_END_RE)] : []
    let endIndex = named?.index ?? bareAll[bareAll.length - 1]?.index
    if (named === null && boundary !== -1) {
      // Code after the last bare END before the terminator means that END closed an inner block.
      const lastBefore = bareAll.filter((e) => (e.index ?? 0) < boundary).pop()
      if (lastBefore === undefined || /\S/.test(tail.slice((lastBefore.index ?? 0) + lastBefore[0].length, boundary))) {
        endIndex = Math.max(0, tail.slice(0, boundary).trimEnd().length - 1)
      } else {
        // A later bare END belongs to a loose block after the terminator.
        endIndex = lastBefore.index
      }
    }
    if (endIndex === undefined) continue
    const endOffset = u.matchEnd + endIndex
    const endLine = offsetToLine(lineIndex, endOffset)
    ends.set(`${u.name}\0${u.kind}\0${u.line}`, endLine)
    if (!PLSQL_CONTAINER_KINDS.has(u.kind)) continue

    const parent = u.name.split('.').pop() ?? u.name
    const found: Array<{ name: string; kind: string; line: number; end: number | undefined }> = []
    MEMBER_RE.lastIndex = 0
    const region = noStrings.slice(u.matchEnd, endOffset)
    for (const m of region.matchAll(MEMBER_RE)) {
      const start = u.matchEnd + (m.index ?? 0)
      const line = offsetToLine(lineIndex, start + m[0].length - (m[2]?.length ?? 0))
      if (line === u.line) continue
      const name = unquote(m[2] ?? '').trim()
      if (name === '') continue
      const afterName = start + m[0].length
      const semi = findStatementTerminator(noStrings, afterName)
      const stop = semi === -1 || semi > endOffset ? endOffset : semi
      const isDefinition = /\b(?:IS|AS)\b/i.test(noStrings.slice(afterName, stop)) || semi === -1 || semi > endOffset
      let end: number | undefined
      if (!isDefinition) {
        end = offsetToLine(lineIndex, semi)
      } else {
        const own = endNameRe(name).exec(noStrings.slice(afterName, endOffset))
        if (own !== null) end = offsetToLine(lineIndex, afterName + own.index)
      }
      found.push({ name, kind: m[1]?.toUpperCase() === 'PROCEDURE' ? 'sql_procedure' : 'sql_function', line, end })
    }
    for (let k = 0; k < found.length && children.length < room; k++) {
      const f = found[k]!
      const next = found[k + 1]
      const fallback = next !== undefined ? next.line - 1 : endLine - 1
      const lineEnd = Math.max(f.line, f.end ?? fallback)
      children.push({ filePath, name: f.name, kind: f.kind, lineStart: f.line, lineEnd, body: '', docstring: '', parent })
    }
  }
  return { ends, children }
}

// Statement kinds whose body can hold a `;` before the real end (BEGIN...END, $$ bodies, PL/SQL units), so the first top-level `;` is not their terminator. Every other kind is a single statement and ends at that `;`.
const BODY_KINDS: ReadonlySet<string> = new Set([
  'sql_function', 'sql_procedure', 'sql_trigger', 'sql_type', 'sql_type_body', 'sql_package', 'sql_package_body', 'sql_rule',
])

// A function header with no body opener before its first `;` is one statement (DuckDB `CREATE FUNCTION f(a) AS a + 2;`, SQL-standard `RETURN a + 1;`, a C `AS 'obj'`). BEGIN, DECLARE and a dollar quote open a body, and so does a PL/SQL `RETURN type [modifiers] IS|AS` header, whose first `;` ends a declaration. The PL/SQL form allows only bare words and parenthesised groups between the type and IS|AS, at most 16 of them (the longest real modifier run, RESULT_CACHE RELIES_ON (...) AUTHID ... PIPELINED, is about a dozen, and the bound keeps a header full of RETURNs linear), and never an IS predicate (`IS NULL`, `IS NOT ...`), so an IS or CAST(... AS ...) inside an expression body opens nothing. Procedures stay unpinned: a T-SQL procedure body runs on past its first `;` without a BEGIN.
const BODY_OPENER_RE = /\b(?:BEGIN|DECLARE)\b|\$\w*\$|\bRETURN\s+[\w$#.%]+(?:\s+[\w$#.%=]+|\s*\([^()]*\)){0,16}?\s+(?:IS|AS)\b(?!\s+(?:NOT|NULL|TRUE|FALSE|DISTINCT|UNKNOWN)\b)/i
// A quoted identifier is a name whatever it spells, so `"begin"`, `` `declare` `` and `[is]` are blanked before the opener test.
const QUOTED_IDENTIFIER_RE = /"[^"]*"|`[^`]*`|\[[^\]]*\]/g
function isBodylessFunction(kind: string, header: string): boolean {
  return kind === 'sql_function' && !BODY_OPENER_RE.test(header.replace(QUOTED_IDENTIFIER_RE, ' '))
}

// Walk a span's end back over trailing lines that are blank once comments are stripped, bounded by the span's own first line.
function trimBlankTail(lines: readonly string[], start: number, end: number): number {
  let e = end
  // A trailing client `DELIMITER x` line belongs to no statement.
  while (e > start && /^\s*(?:DELIMITER\b.*)?$/i.test(lines[e - 1] ?? '')) e--
  return e
}

export function extractSql(content: string, filePath: string): SymbolEntry[] {
  const symbols: SymbolEntry[] = []
  const sections: MiniSection[] = []
  const seen = new Set<string>()
  const emit = makeSymbolEmitter(symbols, sections, seen, filePath, MAX_SYMBOLS, MAX_HEADING_LEN)

  const totalLines = countContentLines(content)
  const lineIndex = buildLineIndex(content)
  // Blanks string literals, `--` line comments, AND `/* */` block comments in one linear scan over the raw content, so neither comment marker is ever mistaken for real syntax while inside an open (possibly multi-line) string literal - see docstring below. Running this directly on `content` instead of a separate `stripCstyleComments` pre-pass is required for that: a `/* */` pre-pass with no string-literal awareness would itself misparse a `/*`- or `*/`-shaped sequence sitting inside a multi-line string.
  const noStrings = stripSqlStringLiterals(content)

  // name+line -> true lineEnd for a statement confirmed to terminate with `;` on its own start line. assignFlatEndLines/propagateEndLinesToSymbols only do flat "ends where the next section starts" propagation: when several complete statements share one physical line (e.g. `CREATE TABLE a (id INT); CREATE FUNCTION b() ...;`), the shared model has no way to tell which of them is genuinely the "last" one on that line, and its next-section-start heuristic extends whichever statement happens to sort last into that position all the way to the next *distinct* line (or EOF) -- silently absorbing unrelated statements that merely follow on later lines. A statement whose own terminating `;` is found on the same line as its `CREATE` keyword is unambiguous regardless of sort order, so it can be pinned to a single-line span directly instead of trusting the flat model's guess. Left untouched (flat-model behavior unchanged) whenever the terminator isn't on the start line -- e.g. a real multi-line function/procedure body -- unless it is a PL/SQL unit closed by `END name;` (plsqlStructure).
  const singleLineEndLines = new Map<string, number>()
  const units: PlsqlUnit[] = []
  const createStarts: number[] = []
  // Starts of the temporary tables and indexes, which a routine body can create without ending.
  const bodyStarts = new Set<number>()

  for (const [pattern, kind] of PATTERNS) {
    // Reset lastIndex since these are global regexes
    pattern.lastIndex = 0
    for (const m of noStrings.matchAll(pattern)) {
      const rawName = m[1]
      if (rawName) {
        const name = unquote(rawName).trim()
        if (name) {
          const line = offsetToLine(lineIndex, m.index ?? 0)
          createStarts.push(m.index ?? 0)
          if (kind === 'sql_index' || (kind === 'sql_table' && (name.startsWith('#') || /\bTEMP(?:ORARY)?\b/i.test(m[0].slice(0, m[0].length - rawName.length))))) bodyStarts.add(m.index ?? 0)
          const semiIdx = findStatementTerminator(noStrings, m.index ?? 0)
          if (semiIdx !== -1 && (offsetToLine(lineIndex, semiIdx) === line || !BODY_KINDS.has(kind) || isBodylessFunction(kind, noStrings.slice(m.index ?? 0, semiIdx)))) {
            // kind must be part of the key, same reasoning as makeSymbolEmitter's own `seen` key: a name can legitimately repeat across kinds on the same line (e.g. a same-line `CREATE TABLE foo (...); CREATE FUNCTION foo() ...`), and a name+line- only key would let one kind's single-line pin leak onto a different kind sharing that same name and line.
            singleLineEndLines.set(`${name}\0${kind}\0${line}`, offsetToLine(lineIndex, semiIdx))
          } else if (PLSQL_UNIT_KINDS.has(kind)) {
            units.push({ name, kind, index: m.index ?? 0, matchEnd: (m.index ?? 0) + m[0].length, line })
          }
          emit(name, kind, line)
        }
      }
    }
  }

  createStarts.sort((a, b) => a - b)
  const plsql = units.length > 0
    ? plsqlStructure(noStrings, lineIndex, units, createStarts, bodyStarts, filePath, MAX_SYMBOLS - symbols.length)
    : { ends: new Map<string, number>(), children: [] }

  sections.sort((a, b) => a.line - b.line)
  symbols.sort((a, b) => a.lineStart - b.lineStart)
  assignFlatEndLines(sections, totalLines)
  const noLines = noStrings.split('\n')
  const pinned = propagateEndLinesToSymbols(symbols, sections).map((sym) => {
    const key = `${sym.name}\0${sym.kind}\0${sym.lineStart}`
    const semiEnd = singleLineEndLines.get(key)
    // A `;` pin never runs past the flat end: under a client DELIMITER the first `;` can sit inside the next statement's body.
    const pinnedEndLine = semiEnd !== undefined ? Math.min(semiEnd, sym.lineEnd) : plsql.ends.get(key)
    const end = pinnedEndLine ?? trimBlankTail(noLines, sym.lineStart, sym.lineEnd)
    return end !== sym.lineEnd ? { ...sym, lineEnd: end } : sym
  })
  if (plsql.children.length === 0) return pinned
  return [...pinned, ...plsql.children].sort((a, b) => a.lineStart - b.lineStart)
}
