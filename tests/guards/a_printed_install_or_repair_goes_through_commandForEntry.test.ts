/** Guard: a text under src/ that names `token-goat install`, `token-goat doctor --fix` or `token-goat doctor --repair` is built with commandForEntry, so a checkout prints the dev form its own refusal check accepts. A literal outside a commandForEntry call is counted per file against the table below: a new one, or a file not in the table, fails, and a count that fell must be lowered so the debt only shrinks. */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

const PRINTED = /token-goat (install|doctor --fix|doctor --repair)(?![\w-])/

// HAND-DERIVED: the grammar is the three commands the refusal check in src/install_entry.ts assertHookEntryAllowed gates; a literal is routed when it is the argument of a commandForEntry call.
function unroutedTexts(text: string, name = 'x.ts'): number[] {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const lines: number[] = []
  const visit = (n: ts.Node): void => {
    const literal = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)
    if (literal && PRINTED.test(n.text)) {
      const p = n.parent
      const routed = ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'commandForEntry'
      if (!routed) lines.push(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return lines
}

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sources(full, out)
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

const ROUTED_AT_USE = 'the command is data that commandForEntry rewrites where it is printed (nativeWirings, pinned in tests/checkout_printed_commands.test.ts)'
const THE_ROUTER = 'the text states what commandForEntry or the refusal check does: it names the dev form itself'
const DEV_ADVICE = 'the advice for a checkout, which already ends in the dev form'
const NOT_ROUTED = 'leftover: printed with the plain command and not yet routed'
const BRIDGE = 'leftover: bridge host text or a script baked into a generated file, not yet routed'

/** The unrouted literals each file may hold: the count and why. */
const ALLOWED: Record<string, { count: number; reason: string }> = {
  'src/cli.ts': { count: 2, reason: THE_ROUTER },
  'src/install_entry.ts': { count: 3, reason: THE_ROUTER },
  'src/cli_doctor_native.ts': { count: 8, reason: ROUTED_AT_USE },
  'src/cli_cmd_integrations.ts': { count: 1, reason: 'help text describing what install writes' },
  'src/bridges/codex.ts': { count: 1, reason: BRIDGE },
  'src/bridges/copilot_cli.ts': { count: 1, reason: BRIDGE },
  'src/bridges/grok.ts': { count: 1, reason: BRIDGE },
  'src/bridges/grok_install.ts': { count: 1, reason: BRIDGE },
  'src/bridges/hermes.ts': { count: 1, reason: BRIDGE },
  'src/bridges/kimi.ts': { count: 1, reason: BRIDGE },
  'src/bridges/kimi_install.ts': { count: 1, reason: BRIDGE },
  'src/bridges/pi.ts': { count: 1, reason: BRIDGE },
  'src/bridges/visualstudio_install.ts': { count: 1, reason: BRIDGE },
  'src/bridges/vscode_install.ts': { count: 2, reason: BRIDGE },
  'src/cli_doctor.ts': { count: 12, reason: NOT_ROUTED },
  'src/cli_doctor_build.ts': { count: 1, reason: NOT_ROUTED },
  'src/cli_doctor_guidance.ts': { count: 3, reason: NOT_ROUTED },
  'src/cli_doctor_index.ts': { count: 5, reason: NOT_ROUTED },
  'src/cli_doctor_platforms.ts': { count: 18, reason: NOT_ROUTED },
  'src/cli_doctor_repair.ts': { count: 1, reason: NOT_ROUTED },
  'src/cli_install.ts': { count: 2, reason: NOT_ROUTED },
  'src/cli_upgrade.ts': { count: 13, reason: `${DEV_ADVICE} or ${NOT_ROUTED}` },
  'src/command_error.ts': { count: 1, reason: NOT_ROUTED },
  'src/render/stats_renderer.ts': { count: 1, reason: NOT_ROUTED },
}

describe('a printed install or repair command goes through commandForEntry', () => {
  it('finds a plain text, and not one handed to commandForEntry', () => {
    // HAND-DERIVED: one plain template and one routed call, each on its own line.
    const planted = ["const a = `Run \\`token-goat doctor --repair\\``", "const b = commandForEntry('token-goat install')", "const c = 'token-goat install --dev'"].join('\n')
    expect(unroutedTexts(planted)).toEqual([1, 3])
  })

  it('holds no more unrouted texts per file than the table allows, and every entry still has one to excuse', () => {
    const found: Record<string, number> = {}
    const files = pinnedPopulation({
      what: 'source files under src/',
      items: sources(SRC).map((f) => path.relative(SRC, f).split(path.sep).join('/')),
      floor: 150,
      mustInclude: ['cli_upgrade.ts', 'native_hook.ts', 'cli_doctor_hooks.ts', 'install_entry.ts'],
    })
    for (const rel of files) {
      const file = path.join(SRC, rel)
      const n = unroutedTexts(readFileSync(file, 'utf8'), file).length
      if (n > 0) found['src/' + path.relative(SRC, file).split(path.sep).join('/')] = n
    }
    const counts = Object.fromEntries(Object.entries(ALLOWED).map(([f, a]) => [f, a.count]))
    expect(found).toEqual(counts)
    for (const [f, a] of Object.entries(ALLOWED)) expect(a.reason.length, f).toBeGreaterThan(10)
  })
})
