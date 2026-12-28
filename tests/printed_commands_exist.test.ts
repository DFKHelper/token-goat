/** A command a refusal prints has to run as printed: a flag the command lacks, or a command that exits 1 for the file type, costs the model a turn. Fixture provenance: HAND-DERIVED. The inputs are a generated SVG past the 8 KB block threshold and bare file names; the expected commands are read off the command table (`buildProgram`), not off the strings under test. */
import { describe, expect, it } from 'vitest'

import { buildProgram } from '../src/cli.js'
import { handleSvg } from '../src/hints/file_type_handler.js'
import { rangeLockMessage } from '../src/read_range_evasion.js'

/** Every `token-goat <command> ...` printed in `text`, with the long options it carries. */
function printedCommands(text: string): Array<{ command: string; options: string[] }> {
  const found: Array<{ command: string; options: string[] }> = []
  for (const m of text.matchAll(/token-goat ([a-z][a-z-]*)([^`\n]*)/g)) {
    found.push({ command: m[1] as string, options: [...(m[2] as string).matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)].map((o) => o[1] as string) })
  }
  return found
}

/** The printed commands that the command table cannot run: an unknown command or an option it does not declare. */
function unrunnable(text: string): string[] {
  const program = buildProgram()
  const bad: string[] = []
  for (const { command, options } of printedCommands(text)) {
    const cmd = program.commands.find((c) => c.name() === command || c.aliases().includes(command))
    if (cmd === undefined) {
      bad.push(`unknown command ${command}`)
      continue
    }
    const declared = new Set(cmd.options.map((o) => o.long))
    for (const opt of options) if (!declared.has(opt)) bad.push(`${command} has no option ${opt}`)
  }
  return bad
}

describe('printed commands exist in the command table', () => {
  it('the SVG block message names only options the commands have', () => {
    const svg = '<svg>' + '<g id="layer"/>'.repeat(900) + '</svg>'
    const result = handleSvg('art/logo.svg', svg)
    expect(result.shouldBlock).toBe(true)
    expect(printedCommands(result.message).some((c) => c.command === 'grep')).toBe(true)
    expect(unrunnable(result.message)).toEqual([])
  })

  it.each(['notes/a.txt', 'data/b.csv', 'data/c.tsv', 'logs/d.log'])('the range lock for %s names no structure command that exits 1', (file) => {
    for (const count of [1, 2, 3]) {
      const message = rangeLockMessage(file, [10, 20], count)
      expect(message, `count ${count}`).not.toContain('token-goat skeleton')
      expect(message, `count ${count}`).toContain('token-goat read ')
      expect(unrunnable(message)).toEqual([])
    }
  })

  it('the range lock still names skeleton for a file type it maps', () => {
    for (const count of [1, 2, 3]) expect(rangeLockMessage('src/big.py', [10, 20], count)).toContain('`token-goat skeleton "src/big.py"`')
  })
})
