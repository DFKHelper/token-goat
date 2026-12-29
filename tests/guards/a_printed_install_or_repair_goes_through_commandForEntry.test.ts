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
const COMMENT_IN_SHIM = 'a comment inside the generated script that says which command wrote it; it is not advice and nothing runs it'
const SHIM_NO_ENTRY = 'the script text is a module constant the generator writes without ever learning which build runs it, so it cannot pick a form'

/** The unrouted literals each file may hold: the count and why. */
const ALLOWED: Record<string, { count: number; reason: string }> = {
  'src/cli.ts': { count: 2, reason: THE_ROUTER },
  'src/install_entry.ts': { count: 3, reason: THE_ROUTER },
  'src/cli_doctor_native.ts': { count: 8, reason: ROUTED_AT_USE },
  'src/cli_cmd_integrations.ts': { count: 1, reason: 'help text describing what install writes' },
  'src/bridges/codex.ts': { count: 1, reason: COMMENT_IN_SHIM },
  'src/bridges/copilot_cli.ts': { count: 1, reason: COMMENT_IN_SHIM },
  'src/bridges/grok.ts': { count: 1, reason: COMMENT_IN_SHIM },
  'src/bridges/kimi.ts': { count: 1, reason: COMMENT_IN_SHIM },
  'src/bridges/pi.ts': { count: 1, reason: 'a comment in the generated plugin that names a moved token-goat install; not a command to run' },
  'src/bridges/hermes.ts': { count: 1, reason: SHIM_NO_ENTRY },
  'src/bridges/visualstudio_install.ts': { count: 1, reason: 'the note is routed where buildVisualStudioGuidanceBlock writes it (commandsForEntry), pinned in tests/printed_commands_remaining_texts.test.ts' },
  'src/cli_doctor_build.ts': { count: 1, reason: 'the plain fix is the text for the PATH build, which commandForEntry rewrites with that build as its entry where it is printed' },
  'src/cli_doctor_index.ts': { count: 1, reason: 'the storage group command is data that doctor index routes through commandsForEntry where it is printed' },
  'src/cli_doctor_platforms.ts': { count: 3, reason: 'the VS Code notes are exported constants that cli_install prints through commandsForEntry (tests/printed_commands_remaining_texts.test.ts)' },
  'src/cli_upgrade.ts': { count: 13, reason: 'install_entry imports this file, so routing here would make an import cycle that the architecture check refuses; the texts stay plain until commandForEntry moves out of the cycle' },
  'src/command_error.ts': { count: 1, reason: 'every hook loads this file, and importing install_entry pulls cli_upgrade in and takes the hook eager set past MAX_HOOK_EAGER_BYTES' },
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
