/** Guard against the "harness normalized in hooks_cli.ts but never selected in relay.ts" class. normalizePayload dispatches on `harness === '<id>'` branches, and relay.ts harnessForNormalization() is the only place that picks the harness a live hook call is normalized as. A harness with a normalizePayload branch and no `return '<id>'` in harnessForNormalization() is dead: its tool names reach dispatch unrenamed and every tool-scoped handler silently drops the call (the Hermes relay branch was missing for one commit and a find from the filesystem root was not refused). This test scans both function bodies by shape, not a hand list, and also fails when a Harness union member is handled by neither function. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'
import { ROOT } from '../helpers/bundle.js'

const HOOKS_CLI_SRC = fs.readFileSync(path.join(ROOT, 'src', 'hooks_cli.ts'), 'utf8')
const RELAY_SRC = fs.readFileSync(path.join(ROOT, 'src', 'relay.ts'), 'utf8')

/** The default harness: normalizePayload falls through to the generic path and harnessForNormalization ends with `return 'claude'`, so it needs no branch of its own. */
const DEFAULT_HARNESS = 'claude'

/** The ids in `export type Harness = 'a' | 'b' | ...`. Fails closed when the union line is absent. */
function harnessTypeIds(src: string): string[] {
  const union = /^export type Harness = (.+)$/m.exec(src)?.[1]
  if (union === undefined) throw new Error('no `export type Harness = ...` line in src/hooks_cli.ts; the union was renamed or moved')
  return [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1] ?? '')
}

/** The text of `function <name>(` up to its closing brace at column 0. Fails closed when the function is not found, so a rename cannot pass by scanning nothing. */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`)
  if (start === -1) throw new Error(`no \`function ${name}(\` in its source file; the function was renamed or moved`)
  const end = src.indexOf('\n}\n', start)
  if (end === -1) throw new Error(`no closing brace at column 0 after \`function ${name}(\``)
  return src.slice(start, end)
}

/** Every distinct id a pattern captures (group 1) out of a function body. */
function branchIds(body: string, pattern: RegExp): string[] {
  return [...new Set([...body.matchAll(pattern)].map((m) => m[1] ?? ''))]
}

const NORMALIZED = branchIds(functionBody(HOOKS_CLI_SRC, 'normalizePayload'), /harness\s*===\s*'([a-z_]+)'/g)
const RETURNED = branchIds(functionBody(RELAY_SRC, 'harnessForNormalization'), /return\s+'([a-z_]+)'/g)
const UNION = harnessTypeIds(HOOKS_CLI_SRC)

describe('harness ids agree between normalizePayload and harnessForNormalization', () => {
  it('finds the Harness union, the normalizePayload branches and the harnessForNormalization returns, so the checks below cannot pass by scanning nothing', () => {
    expect(UNION, 'the Harness union parsed to an empty list').not.toHaveLength(0)
    expect(NORMALIZED, 'normalizePayload has no `harness === \'<id>\'` branch; the dispatch shape changed').not.toHaveLength(0)
    expect(RETURNED, 'harnessForNormalization has no `return \'<id>\'` branch; the selection shape changed').not.toHaveLength(0)
    expect(UNION).toEqual(expect.arrayContaining(['codex', 'hermes']))
  })

  it('every harness normalizePayload dispatches on is returned by harnessForNormalization', () => {
    const missing = NORMALIZED.filter((id) => !RETURNED.includes(id))
    expect(
      missing,
      'harness id(s) with a normalizePayload branch but no `return \'<id>\'` in relay.ts harnessForNormalization: the harness is never selected on a live hook call, so its tool names reach dispatch unrenamed',
    ).toEqual([])
  })

  it('every Harness union member other than the default is handled by normalizePayload or harnessForNormalization', () => {
    const handled = new Set([...NORMALIZED, ...RETURNED])
    const unhandled = UNION.filter((id) => id !== DEFAULT_HARNESS && !handled.has(id))
    expect(
      unhandled,
      'Harness union member(s) that neither normalizePayload nor harnessForNormalization handles: the id is accepted by the type and then silently falls through to the default path',
    ).toEqual([])
  })
})
