import { readdirSync, readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

// A bridge that reads a user's file as UTF-8 and then writes that path, by any sink, edits the decoded text: a Windows-1252 byte becomes U+FFFD and is written back wrong. Matched by the call shape: a UTF-8 readFileSync and a write call (raw, or a shared helper that writes the path) whose path argument is the same expression, ignoring a leading `object.` qualifier. The fix is to read the file through util_config.ts (userConfigText, readUserConfigFile), or, for a file token-goat generates, to compare bytes; the shared writers then keep the file's own encoding.
const BRIDGES = fileURLToPath(new URL('../../src/bridges/', import.meta.url))

const PATH_ARG = String.raw`([^,()]+(?:\([^()]*\))?[^,()]*)`
const READ_UTF8 = new RegExp(String.raw`readFileSync\(\s*${PATH_ARG}\s*,\s*(?:'utf-?8'|"utf-?8"|\{\s*encoding:\s*'utf-?8'\s*\})\s*\)`, 'g')
const WRITE_SINK = String.raw`\b(?:writeFileSync|appendFileSync|atomicWriteText|atomicWriteBytes|writeConfigText|writeJsonSettings|writeSettingsKeepingComments|writeIfDifferent|upsertDelimitedBlock|stripDelimitedBlock)\(\s*${PATH_ARG}\s*,`
const WRITE = new RegExp(WRITE_SINK, 'g')

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/^\s*\/\/.*$/gm, '')
}

function normalizePath(arg: string): string {
  return arg.replace(/\s+/g, '').replace(/^(?:[A-Za-z_$][\w$]*\.)+/, '')
}

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split('\n').length
}

/** One finding per UTF-8 read whose path is also a raw write target in the same file: `{ line, path }` of the read. */
function scanSource(raw: string): Array<{ line: number; path: string }> {
  const src = stripComments(raw)
  const writes = new Set<string>()
  for (const m of src.matchAll(WRITE)) writes.add(normalizePath(m[1] ?? ''))
  const findings: Array<{ line: number; path: string }> = []
  for (const m of src.matchAll(READ_UTF8)) {
    const p = normalizePath(m[1] ?? '')
    if (writes.has(p)) findings.push({ line: lineOf(src, m.index ?? 0), path: p })
  }
  return findings
}

// Floor below the 50 live bridge files, so ordinary churn does not fire it; a collapsed scan fails here instead of passing empty.
function bridgeFiles(): string[] {
  const items = readdirSync(BRIDGES).filter((f) => f.endsWith('.ts')).sort().map((f) => `src/bridges/${f}`)
  return [
    ...pinnedPopulation({
      what: 'src/bridges .ts files the user-file scan reads',
      items,
      floor: 40,
      mustInclude: ['src/bridges/aider_install.ts', 'src/bridges/vscode_install.ts', 'src/bridges/neovim_install.ts'],
    }),
  ]
}

function bridgeFindings(): string[] {
  const out: string[] = []
  for (const rel of bridgeFiles()) {
    for (const f of scanSource(readFileSync(path.join(BRIDGES, path.basename(rel)), 'utf8'))) out.push(`${rel}:${f.line} reads ${f.path} as UTF-8 and writes it back`)
  }
  return out
}

describe('the scanner that guards src/bridges', () => {
  // HAND-DERIVED: synthetic installer bodies written by hand to exercise each call shape the scanner must classify.
  it('flags a UTF-8 read whose path is written back with a raw sink', () => {
    const planted = "export function w(p: string) {\n  const raw = fs.readFileSync(p, 'utf8')\n  atomicWriteText(p, raw + 'x')\n}\n"
    expect(scanSource(planted)).toEqual([{ line: 2, path: 'p' }])
  })

  it('flags a UTF-8 read whose path is written back through a shared helper', () => {
    const planted = "const raw = fs.readFileSync(p, 'utf8')\nwriteJsonSettings(p, JSON.parse(raw))\n"
    expect(scanSource(planted)).toEqual([{ line: 1, path: 'p' }])
  })

  it('flags the object form of the encoding option and a qualified write path', () => {
    const planted = "const raw = fs.readFileSync(paths.configPath, { encoding: 'utf-8' })\nfs.writeFileSync(paths.configPath, raw)\n"
    expect(scanSource(planted)).toEqual([{ line: 1, path: 'configPath' }])
  })

  it('ignores a read as bytes, a read of a different path, and a write through the shared reader', () => {
    expect(scanSource("const b = fs.readFileSync(p)\natomicWriteText(p, 'x')\n")).toEqual([])
    expect(scanSource("const raw = fs.readFileSync(a, 'utf8')\natomicWriteText(b, raw)\n")).toEqual([])
    expect(scanSource("const user = readUserText(p)\natomicWriteBytes(p, user.encode('x'))\n")).toEqual([])
  })

  it('ignores a call that is named only in a comment', () => {
    expect(scanSource("// const raw = fs.readFileSync(p, 'utf8')\n/* atomicWriteText(p, x) */\n")).toEqual([])
  })
})

// Files token-goat itself generates or keeps as state: each site reads bytes token-goat wrote, never a user's text. One site per entry.
const GENERATED_SITES: ReadonlyMap<string, string> = new Map([
  ['antigravity_install.ts:127','the hook shim token-goat writes at shimPath() with atomicWriteText, read to compare its own content'],
  ['created_configs.ts:42', 'the created-configs ledger, token-goat state in its data directory'],
  ['created_configs.ts:53', 'the same ledger, read strictly to report a damaged file'],
  ['created_configs.ts:98', 'the same ledger, read to add an entry, left as it is when the read fails'],
  ['openclaw_install.ts:152', 'the OpenClaw plugin script token-goat writes, compared exactly against OPENCLAW_PLUGIN_SCRIPT'],
])

/** The `file:line` key of a finding string, the form GENERATED_SITES is keyed by. */
const siteOf = (finding: string): string => finding.replace(/^src\/bridges\//, '').split(' ')[0] ?? finding

describe('src/bridges writes every user file it reads through the shared reader', () => {
  it('finds no user-file bridge that reads a file as UTF-8 and writes the same path back', () => {
    expect(bridgeFindings().filter((f) => !GENERATED_SITES.has(siteOf(f)))).toEqual([])
  })

  it('every generated-file entry still matches a finding, so the table cannot outlive its site', () => {
    const live = new Set(bridgeFindings().map(siteOf))
    expect([...GENERATED_SITES.keys()].filter((k) => !live.has(k))).toEqual([])
  })
})
