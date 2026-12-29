// A settings key named in README.md or docs/ is a current key or a retired one: a doc that sends a user to a key nothing reads is a defect that no other check sees.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import { defaultConfig } from '../../src/config.js'
import { RETIRED_CONFIG_KEYS } from '../../src/config_defaults.js'
import { pinnedPopulation } from './population.js'

const ROOT = path.join(__dirname, '..', '..')

function flatKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix === '' ? k : `${prefix}.${k}`
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) out.push(...flatKeys(v as Record<string, unknown>, full))
    else out.push(full)
  }
  return out
}

function docFiles(): string[] {
  const files = [path.join(ROOT, 'README.md')]
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(md|html)$/.test(e.name)) files.push(p)
    }
  }
  walk(path.join(ROOT, 'docs'))
  return files
}

const KEYS = new Set([...flatKeys(defaultConfig() as unknown as Record<string, unknown>), ...RETIRED_CONFIG_KEYS])
const SECTIONS = new Set([...KEYS].map((k) => k.split('.')[0]!))
const FILE_EXT = /\.(json|py|ts|tsx|js|mjs|cjs|md|toml|ya?ml|html|sh|txt|log|db|tsv|css|ps1|tgz|png)$/
const wordSet =(leaf: string): string => leaf.split('_').sort().join('_')
const LEAVES_BY_WORDS = new Map<string, string[]>()
for (const k of KEYS) {
  const leaf = k.split('.').slice(1).join('_')
  if (leaf.split('_').length < 2) continue
  const w = wordSet(leaf)
  LEAVES_BY_WORDS.set(w, [...(LEAVES_BY_WORDS.get(w) ?? []), k])
}

/** Findings for one document's text: a `section.key` in backticks that is no key, or a bare backticked name that is a real key's words in another order. */
export function badKeyMentions(text: string): string[] {
  const bad: string[] = []
  for (const m of text.matchAll(/`([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+)`/g)) {
    const tok = m[1]!
    const section = tok.split('.')[0]!
    if (FILE_EXT.test(tok)) continue
    if (SECTIONS.has(section) && !KEYS.has(tok)) bad.push(tok)
  }
  for (const m of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
    const tok = m[1]!
    const real = LEAVES_BY_WORDS.get(wordSet(tok))
    if (real !== undefined && !real.some((k) => k.split('.').slice(1).join('_') === tok)) bad.push(`${tok} (the key is ${real.join(' or ')})`)
  }
  return bad
}

describe('docs name real settings keys', () => {
  it('README.md and docs/ mention no key that does not exist', () => {
    const findings: string[] = []
    const files = pinnedPopulation({
      what: 'README.md and docs/ files scanned for settings keys',
      items: docFiles().map((f) => path.relative(ROOT, f).replaceAll(path.sep, '/')),
      floor: 10,
      mustInclude: ['README.md', 'docs/install.md'],
    })
    for (const f of files) {
      for (const key of badKeyMentions(fs.readFileSync(path.join(ROOT, f), 'utf8'))) findings.push(`${f}: ${key}`)
    }
    expect(findings).toEqual([])
  })

  // HAND-DERIVED: the wrong spelling the README once carried, and a dotted key with a live section but no such leaf.
  it('catches a reordered key name and a dotted key with no such setting', () => {
    expect(badKeyMentions('When `deny_reread` is on')).toEqual(['deny_reread (the key is hints.reread_deny)'])
    expect(badKeyMentions('set `hints.no_such_key` to 1')).toEqual(['hints.no_such_key'])
    expect(badKeyMentions('set `hints.reread_deny` and `src/foo_bar` and `some_function`')).toEqual([])
  })
})
