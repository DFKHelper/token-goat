import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../../src/config.js'
import { globalDbPath } from '../../src/constants.js'
import { getDb } from '../../src/db.js'
import { preReadHandler } from '../../src/hooks_read.js'
import { postReadHandler } from '../../src/hooks_read_post.js'
import { loadTreeSitterFold } from '../../src/tree_sitter_fold.js'
import type { HookEvent } from '../../src/hook_registry.js'
import { indexFileSync } from '../../src/parser.js'
import { normalizePath } from '../../src/paths.js'
import { clearModuleCaches } from '../../src/reset.js'
import { runBundle, runBundleAsync } from '../helpers/bundle.js'
import { makeHookEvent } from '../helpers/hook-event.js'
import { POSIX_SH, shRunAll } from '../helpers/shell_argv.js'
import { mapBounded, SPAWN_CONCURRENCY } from '../helpers/spawn_async.js'

// Guarded action: a read hook (or deny, refusal or hint builder) prints text holding a token-goat command for the model to run. Producers found with `token-goat refs ... --callers` and `search`: preReadHandler (every pre-read hint and deny: hooks_read.ts, hooks_read_policy.ts first-read policy, hooks_read_slice.ts truncatedReadDenyMessage and editAnywayHint, hint_target.ts and hint_suggestion_guard.ts builders) and postReadHandler (hooks_read_post.ts structural-navigation hint). Each is driven through its real handler below, never through a builder alone, so a branch that prints a command is reached the way the host reaches it. Provenance of the fixture inputs: HAND-DERIVED. Every file body below is synthetic text generated in this test from the loop that writes it, independent of the hint code, and sized to sit past the 50,000-byte first-read threshold (or under it where the name says small). Provenance of the exit-0 contract: FORMAT-DERIVED from src/cli.ts and the read_*.ts runners, where a command that resolves its target returns 0 with its slice on stdout and one that finds nothing returns 1 with a notice (read_inspect.ts runListSections returns 1 on a document with no sections).

interface Fixture {
  readonly name: string
  readonly file: string
  readonly body: string
  readonly indexed: boolean
}

type Step = 'first-read' | 'first-read-policy-deny' | 'reread' | 'slice-then-whole' | 'truncated-then-reread'

interface Printed {
  readonly step: Step
  readonly text: string
}

const PLACEHOLDER_RE = /<[^<>\s'"]+>|::name\b|::Heading|::SectionHeading|SymbolName|KEY_NAME|table_name|\.\.\.|token-goat [a-z-]+\/[a-z]/

// The subcommand names a bare (unfenced) sentence can start a command with, HAND-DERIVED from `token-goat --help`; prose such as "token-goat has this file indexed" names no subcommand and is not scanned as a command.
const VERBS = 'read|section|symbol|outline|skeleton|semantic|search|brief|answer|refs|grep|json-query|json-outline|yaml-query|yaml-outline|xml-query|xml-outline|bash-output|web-output|mcp-output|replace|write-file|config-get|tokens|map|callers|changed'
const BARE_RE = new RegExp(`(?:^|[\\s(])(token-goat (?:${VERBS})(?:/[a-z/]+|\\s+["'-][^\\n]*))`, 'g')

/** The `token-goat ...` commands a hook text holds: every backtick-fenced span that starts with one, plus a bare one that runs to the end of its line. */
function printedCommands(text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(/`(token-goat [^`\n]*)`/g)) found.push(m[1]!.trim())
  const unfenced = text.replace(/`[^`\n]*`/g, ' ')
  for (const m of unfenced.matchAll(BARE_RE)) found.push(m[1]!.trim().replace(/[.,;)]+$/, ''))
  return [...new Set(found)]
}

/** Every string value anywhere in a hook output, so the deny message, the context and a rewritten body are all scanned. */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(stringsOf)
  if (value !== null && typeof value === 'object') return Object.values(value as Record<string, unknown>).flatMap(stringsOf)
  return []
}

function numbered(body: string): string {
  return body
    .split('\n')
    .map((l, i) => `${String(i + 1).padStart(6, ' ')}\t${l}`)
    .join('\n')
}

function prose(lines: number): string {
  return Array.from({ length: lines }, (_, i) => `Plain sentence number ${i} says something ordinary about step ${i} and carries no heading marker at all.`).join('\n') + '\n'
}

const BIG = 1500

const FIXTURES: Fixture[] = [
  { name: 'small code file', file: 'small.ts', body: Array.from({ length: 30 }, (_, i) => `export function smallEntry${i}(value: number): number { return value + ${i} }`).join('\n') + '\n', indexed: true },
  { name: 'large code file', file: 'big.ts', body: Array.from({ length: BIG }, (_, i) => `export function alphaEntry${i}(value: number): number { return value + ${i} }`).join('\n') + '\n', indexed: true },
  { name: 'large unindexed code file', file: 'unindexed.ts', body: Array.from({ length: BIG }, (_, i) => `export function betaEntry${i}(value: number): number { return value + ${i} }`).join('\n') + '\n', indexed: false },
  { name: 'large python file', file: 'big.py', body: Array.from({ length: BIG }, (_, i) => `def gamma_entry_${i}(value):\n    return value + ${i}`).join('\n') + '\n', indexed: true },
  { name: 'large shell script', file: 'big.sh', body: Array.from({ length: BIG }, (_, i) => `delta_entry_${i}() { echo ${i}; }`).join('\n') + '\n', indexed: true },
  { name: 'markdown with headings', file: 'guide.md', body: '# Guide\n\n' + Array.from({ length: 900 }, (_, i) => `## Section ${i}\n\nThis section describes step ${i} of the procedure in enough words to fill a line, then says why it matters.\n`).join('\n'), indexed: true },
  { name: 'unindexed markdown with headings', file: 'unindexed-guide.md', body: '# Guide\n\n' + Array.from({ length: 900 }, (_, i) => `## Part ${i}\n\nThis part describes step ${i} of the procedure in enough words to fill a line, then says why it matters.\n`).join('\n'), indexed: false },
  { name: 'markdown with NO headings', file: 'noheadings.md', body: prose(1500), indexed: true },
  { name: 'unindexed markdown with NO headings', file: 'unindexed-noheadings.md', body: prose(1500), indexed: false },
  { name: 'plain text with NO headings', file: 'notes.txt', body: prose(1500), indexed: true },
  { name: 'JSON', file: 'data.json', body: JSON.stringify(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`key${i}`, { index: i, label: `entry number ${i}` }]))), indexed: true },
  { name: 'unindexed JSON', file: 'unindexed.json', body: JSON.stringify(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`item${i}`, { index: i, label: `entry number ${i}` }]))), indexed: false },
  { name: 'spill file content.json', file: 'content.json', body: JSON.stringify(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`spill${i}`, { index: i, label: `entry number ${i}` }]))), indexed: true },
  { name: 'YAML', file: 'config.yaml', body: Array.from({ length: 2000 }, (_, i) => `service${i}:\n  replicas: ${i}\n  image: registry.example/service${i}:latest\n`).join(''), indexed: true },
  { name: 'XML', file: 'data.xml', body: '<root>\n' + Array.from({ length: 2500 }, (_, i) => `  <node id="${i}">value ${i} with some padding text</node>`).join('\n') + '\n</root>\n', indexed: true },
  { name: 'HTML', file: 'page.html', body: '<html><body>\n' + Array.from({ length: 2000 }, (_, i) => `<section id="s${i}"><h2>Topic ${i}</h2><p>Paragraph ${i} with padding.</p></section>`).join('\n') + '\n</body></html>\n', indexed: true },
  { name: 'TOML', file: 'config.toml', body: Array.from({ length: 2500 }, (_, i) => `[table${i}]\nvalue = ${i}\nname = "entry ${i}"\n`).join('\n'), indexed: true },
  { name: 'CSS', file: 'style.css', body: Array.from({ length: 3000 }, (_, i) => `.rule${i} { color: red; margin: ${i}px; }`).join('\n') + '\n', indexed: true },
  { name: 'env file', file: '.env', body: Array.from({ length: 40 }, (_, i) => `SETTING_${i}=value${i}`).join('\n') + '\n', indexed: false },
  // HAND-DERIVED: an INI file of 2,500 bracketed sections, sized past the 50,000-byte threshold; each section name is written by the loop that builds it.
  { name: 'INI file', file: 'settings.ini', body: Array.from({ length: 2500 }, (_, i) => `[section${i}]\nvalue = ${i}\nname = "entry ${i}"\n`).join('\n'), indexed: true },
  // HAND-DERIVED: a SQL file of 2,000 CREATE TABLE statements, sized past the 50,000-byte threshold; each table name is written by the loop that builds it.
  { name: 'SQL file', file: 'schema.sql', body: Array.from({ length: 2000 }, (_, i) => `CREATE TABLE table${i} (\n  id INTEGER PRIMARY KEY,\n  label TEXT\n);\n`).join('\n'), indexed: true },
  // HAND-DERIVED: a PowerShell file of 1,200 functions, sized past the 50,000-byte threshold; each function name is written by the loop that builds it.
  { name: 'PowerShell file', file: 'big.ps1', body: Array.from({ length: 1200 }, (_, i) => `function Get-Entry${i} {\n    param($value)\n    return $value + ${i}\n}`).join('\n') + '\n', indexed: true },
]

let root = ''
const indexedPaths: string[] = []
const pathOf = new Map<string, string>()
const collected = new Map<string, Printed[]>()
const resolved = new Map<string, { commands: Array<{ command: string; step: Step; argv: string[] }>; strays: string[] }>()

function readEvent(file: string, sessionId: string, window?: { offset: number; limit: number }): HookEvent {
  return makeHookEvent({ toolName: 'Read', toolInput: { file_path: file, ...(window ?? {}) }, sessionId })
}

function postEvent(file: string, sessionId: string, body: string, extra: Record<string, unknown> = {}): HookEvent {
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId, raw: { tool_response: numbered(body), ...extra } })
}

/** Drive one fixture through every pre-read and post-read path that prints a command, and return every text the hooks produced. */
function drive(fx: Fixture): Printed[] {
  const file = pathOf.get(fx.name)!
  const out: Printed[] = []
  const record = (step: Step, hookOut: unknown): void => {
    for (const text of stringsOf(hookOut)) out.push({ step, text })
  }
  const session = (tag: string): string => `guard-${tag}-${process.pid}-${Math.random().toString(36).slice(2)}`
  try {
    clearModuleCaches()
    invalidateConfigCache()
    record('first-read', preReadHandler(readEvent(file, session('first'))))

    vi.stubEnv('TOKEN_GOAT_FIRST_READ_SYMBOL_POLICY', 'deny')
    invalidateConfigCache()
    record('first-read-policy-deny', preReadHandler(readEvent(file, session('policy'))))
    vi.unstubAllEnvs()
    invalidateConfigCache()

    vi.stubEnv('TOKEN_GOAT_PROTECT_RECENT_READS', '0')
    vi.stubEnv('TOKEN_GOAT_REREAD_DENY_MIN_BYTES', '0')
    invalidateConfigCache()
    const re = session('reread')
    record('reread', preReadHandler(readEvent(file, re)))
    record('reread', postReadHandler(postEvent(file, re, fx.body)))
    record('reread', preReadHandler(readEvent(file, re)))
    record('reread', postReadHandler(postEvent(file, re, fx.body)))
    record('reread', preReadHandler(readEvent(file, re)))

    const sl = session('slice')
    const window = { offset: 1, limit: 40 }
    record('slice-then-whole', preReadHandler(readEvent(file, sl, window)))
    record('slice-then-whole', postReadHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file, ...window }, sessionId: sl, raw: { tool_response: numbered(fx.body.split('\n').slice(0, 40).join('\n')) } })))
    record('slice-then-whole', preReadHandler(readEvent(file, sl)))

    vi.stubEnv('TOKEN_GOAT_TRUNCATED_READ_MIN_LINES', '0')
    invalidateConfigCache()
    const tr = session('trunc')
    record('truncated-then-reread', postReadHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: tr, raw: { tool_response: { type: 'text', file: { filePath: file, content: '     1\tcontent', numLines: 529, startLine: 1, totalLines: 1601, truncatedByTokenCap: true } } } })))
    record('truncated-then-reread', preReadHandler(readEvent(file, tr)))
  } finally {
    vi.unstubAllEnvs()
    invalidateConfigCache()
    clearModuleCaches()
  }
  return out
}

/** The distinct commands a fixture's hooks printed, each split into argv by the repo's shell oracle (never by spaces). */
function resolve(fx: Fixture): { commands: Array<{ command: string; step: Step; argv: string[] }>; strays: string[] } {
  const cached = resolved.get(fx.name)
  if (cached !== undefined) return cached
  if (POSIX_SH === null) throw new Error('no POSIX shell to split printed commands with')
  const printed = collected.get(fx.name) ?? drive(fx)
  collected.set(fx.name, printed)
  const seen = new Map<string, Step>()
  for (const p of printed) for (const c of printedCommands(p.text)) if (!seen.has(c)) seen.set(c, p.step)
  const commands = [...seen.keys()]
  const runs = commands.length === 0 ? [] : shRunAll(POSIX_SH, commands)
  const strays = runs.flatMap((r, i) => r.stray.map((s) => `${commands[i]!} printed ${s}`))
  const result = { commands: commands.map((command, i) => ({ command, step: seen.get(command)!, argv: runs[i]!.calls[0] ?? [] })), strays }
  resolved.set(fx.name, result)
  return result
}

beforeAll(async () => {
  await loadTreeSitterFold()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-read-hook-commands-'))
  for (const fx of FIXTURES) {
    const dir = path.join(root, fx.name.replace(/[^a-z0-9]+/gi, '-'))
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, fx.file)
    fs.writeFileSync(file, fx.body, 'utf8')
    pathOf.set(fx.name, file)
    if (fx.indexed) {
      indexFileSync(normalizePath(file), globalDbPath())
      indexedPaths.push(normalizePath(file))
    }
  }
})

afterAll(() => {
  if (indexedPaths.length > 0) {
    const db = getDb(globalDbPath())
    for (const p of indexedPaths.splice(0)) {
      db.prepare('DELETE FROM symbols WHERE file_path = ?').run(p)
      db.prepare('DELETE FROM files WHERE path = ?').run(p)
    }
  }
  if (root !== '') fs.rmSync(root, { recursive: true, force: true })
})

describe('the guard itself can fail', () => {
  it('flags every placeholder shape and passes a concrete command', () => {
    for (const bad of ['token-goat json-query "a.json" "<key>"', 'token-goat section "a.md::name"', 'token-goat section "a.md::Heading Name"', 'token-goat read "a.ts::SymbolName"', 'token-goat json-query "a.json" "KEY_NAME"', 'token-goat replace "a" --old-b64 <base64>']) {
      expect(PLACEHOLDER_RE.test(bad), bad).toBe(true)
    }
    expect(PLACEHOLDER_RE.test('token-goat read "a.ts::alphaEntry0"'), 'a concrete command must not be flagged').toBe(false)
  })

  it('extracts a fenced and a bare command from hook text', () => {
    expect(printedCommands('Run `token-goat outline "a.ts"` for structure.')).toEqual(['token-goat outline "a.ts"'])
    expect(printedCommands('Note: x. Try: token-goat section --list "a.md"')).toEqual(['token-goat section --list "a.md"'])
    expect(printedCommands('Use token-goat read/section/symbol to re-read surgically.'), 'the slash shorthand is a printed command').toEqual(['token-goat read/section/symbol'])
    expect(printedCommands('token-goat has this file indexed; token-goat section to read a part'), 'prose naming the product or a bare verb is not a command').toEqual([])
  })

  it('the runner sees a failing command as a failure', () => {
    const file = pathOf.get('large code file')!
    const res = runBundle(['read', `${file}::NoSuchSymbolZzQq`], { cwd: path.dirname(file), env: { ...process.env, TOKEN_GOAT_EMBEDDINGS_ENABLED: '0' }, timeout: 60000 })
    expect(res.status, 'a symbol that does not exist must not exit 0').not.toBe(0)
  })
})

describe('every token-goat command a read hook prints runs as printed (FU #154)', () => {
  for (const fx of FIXTURES) {
    describe(fx.name, () => {
      it('prints no placeholder token in any command', () => {
        const { commands } = resolve(fx)
        const bad = commands.filter((c) => PLACEHOLDER_RE.test(c.command)).map((c) => `[${c.step}] ${c.command}`)
        expect(bad, `placeholder commands printed for ${fx.name}`).toEqual([])
      })

      it('prints only commands that the shell parses into one token-goat call', () => {
        const { commands, strays } = resolve(fx)
        const unparsed = commands.filter((c) => c.argv.length === 0).map((c) => `[${c.step}] ${c.command}`)
        expect(unparsed, `commands that did not parse to a token-goat call for ${fx.name}`).toEqual([])
        expect(strays, `extra output smuggled by a printed command for ${fx.name}`).toEqual([])
      })

      it('exits 0 with non-empty output for every printed command against the built bundle', async () => {
        const { commands } = resolve(fx)
        const file = pathOf.get(fx.name)!
        const runnable = commands.filter((c) => c.argv.length !== 0 && !PLACEHOLDER_RE.test(c.command))
        const failures: string[] = []
        // Each command is its own process with its own exit status; SPAWN_CONCURRENCY caps the fan-out.
        const results = await mapBounded(runnable, SPAWN_CONCURRENCY, (c) => runBundleAsync(c.argv, { cwd: path.dirname(file), env: { ...process.env, TOKEN_GOAT_EMBEDDINGS_ENABLED: '0' }, timeout: 60000 }))
        runnable.forEach((c, j) => {
          const res = results[j]!
          if (res.status !== 0 || res.stdout.trim() === '') failures.push(`[${c.step}] ${c.command} -> exit ${String(res.status)}, stdout ${res.stdout.trim() === '' ? 'empty' : 'non-empty'}, stderr: ${res.stderr.trim().slice(0, 160)}`)
        })
        expect(failures, `printed commands that did not run for ${fx.name}`).toEqual([])
      })
    })
  }

  it('prints a -query command for the JSON, YAML and XML fixtures over their thresholds (presence, not only exit 0)', () => {
    for (const name of ['JSON', 'YAML', 'XML']) {
      const fx = FIXTURES.find((f) => f.name === name)!
      // Only the first-read step: a fixture over its threshold is answered there by the file-type dispatch handler, whereas the later steps are reached by other emitters that also print -query, which would keep this green with the dispatch wiring deleted.
      const queries = resolve(fx).commands.filter((c) => c.step === 'first-read' && /^token-goat (json|yaml|xml)-query /.test(c.command))
      expect(queries.map((c) => c.command), `the dispatch handler's first-read output prints a -query command for ${name}`).not.toEqual([])
    }
  })

  it('positive control: the fixtures between them print a command in every step', () => {
    const steps = new Set<Step>()
    let total = 0
    for (const fx of FIXTURES) {
      const { commands } = resolve(fx)
      total += commands.length
      for (const c of commands) steps.add(c.step)
    }
    expect(total, 'commands printed across all fixtures').toBeGreaterThan(20)
    expect([...steps].sort(), 'steps that printed at least one command').toEqual(['first-read', 'first-read-policy-deny', 'reread', 'slice-then-whole', 'truncated-then-reread'].sort())
  })
})
