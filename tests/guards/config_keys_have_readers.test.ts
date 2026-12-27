/** A setting nothing reads is a switch wired to nothing: `config set` accepts it, the docs describe it, and flipping it changes no behaviour. Fourteen of them (eleven under skill_preservation, session_brief.enabled, hints.json_sidecar, hints.prompt_triggers) shipped that way. Every `section.key` of `defaultConfig()` must be read by a source file outside the four config modules, or be named in `NO_READER_YET` with the reason; an exception whose key gains a reader or leaves the schema fails, so the list cannot go stale. A reader is a `.key` property access, or the quoted dotted name, in a file that also names the section. */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { defaultConfig } from '../../src/config.js'
import { pinnedPopulation } from './population.js'

const SRC = path.resolve(__dirname, '..', '..', 'src')
const CONFIG_MODULES = new Set(['config.ts', 'config_defaults.ts', 'config_types.ts', 'config_commands.ts'])

/** Keys read without a plain `.key` access in src (reached through a list, a loop over the section, or a table), each with how it is read. */
const NO_READER_YET: Readonly<Record<string, string>> = {}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (entry.name.endsWith('.ts') && !(dir === SRC && CONFIG_MODULES.has(entry.name))) out.push(full)
  }
  return out
}

function everyConfigKey(): string[] {
  const out: string[] = []
  for (const [section, value] of Object.entries(defaultConfig() as unknown as Record<string, object>)) {
    for (const key of Object.keys(value)) out.push(`${section}.${key}`)
  }
  return out.sort()
}

function hasReader(texts: readonly string[], dotted: string): boolean {
  const [section, key] = dotted.split('.') as [string, string]
  const access = new RegExp(`\\.${key}\\b`)
  const quoted = `'${dotted}'`
  return texts.some((t) => t.includes(quoted) || (access.test(t) && new RegExp(`\\b${section}\\b`).test(t)))
}

describe('every default-config key has a reader outside the config modules', () => {
  const files = pinnedPopulation({
    what: 'src files scanned for config readers',
    items: sourceFiles(SRC).map((f) => path.relative(SRC, f).replaceAll(path.sep, '/')),
    floor: 50,
    mustInclude: ['hooks_skill.ts'],
  })
  const texts = files.map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'))
  const keys = everyConfigKey()

  it('reads a populated source tree and schema, so the checks below cannot pass vacuously', () => {
    expect(texts.length).toBeGreaterThan(50)
    expect(keys.length).toBeGreaterThan(100)
  })

  it('names no key that nothing reads, apart from the listed exceptions', () => {
    const dead = keys.filter((k) => !(k in NO_READER_YET) && !hasReader(texts, k))
    expect(dead, 'these settings have no reader: wire the switch, or retire the key in RETIRED_CONFIG_KEYS').toEqual([])
  })

  it('has no exception that now has a reader or no longer exists', () => {
    const stale = Object.keys(NO_READER_YET).filter((k) => !keys.includes(k) || hasReader(texts, k))
    expect(stale, 'these exceptions no longer apply: delete them from NO_READER_YET').toEqual([])
  })
})
