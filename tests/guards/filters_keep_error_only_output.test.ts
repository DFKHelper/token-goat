/** Every registered filter keeps the stderr error line a failing command writes, with or without stdout. */
import { describe, expect, it } from 'vitest'

import { TOOL_FILTERS, filterByName } from '../../src/tool_filters/index.js'
import type { ToolFilter } from '../../src/tool_filters/index.js'

// Provenance: HAND-DERIVED. The probe line is invented, so finding it in the output proves stderr survived.
const ERROR_LINE = 'guard-probe: fatal: cannot open the state file (E_GUARD_2A)'
const STDERR = [...Array.from({ length: 12 }, (_, i) => `warning: routine notice ${i} from a step`), ERROR_LINE].join('\n')
const NORMAL_STDOUT = Array.from({ length: 40 }, (_, i) => `result line ${i}`).join('\n')

// Subcommands tried after the filter's own, so a filter that claims `<bin> <sub>` is reached without a table row.
const SUBCOMMANDS = ['run', 'test', 'build', 'log', 'status', 'list', 'diff', 'logs']

// Command lines the walk cannot build (flags a filter needs); each row must be claimed by its own filter.
const COMMAND_LINES: Record<string, string[]> = {
  'gh-copilot': ['gh', 'copilot', 'explain'],
  'gh-run-log': ['gh', 'run', 'view', '--log'],
  'generic-ci': ['act', 'logs'],
  node: ['node', '-e', 'console.log(1)'],
  'node-test': ['node', '--test'],
  rg: ['rg', '-n', '-C2', 'pattern'],
  uv: ['uv', 'sync'],
}

// Content filters that matches() never selects; they are applied by name, so only filterByName reaches them.
const APPLIED_BY_NAME = new Set<string>(['severity_log', 'tail-trunc'])

// Asks each filter's own matches(), not dispatch order, so a filter shadowed in selectFilter is still checked.
function commandLineFor(filter: ToolFilter): string[] | undefined {
  const bins = [...filter.binaries]
  for (const bin of bins) if (filter.matches([bin])) return [bin]
  for (const bin of bins) {
    for (const sub of [...filter.subcommands, ...SUBCOMMANDS]) if (filter.matches([bin, sub])) return [bin, sub]
  }
  return undefined
}

const ROWS = TOOL_FILTERS.map((filter) => {
  if (APPLIED_BY_NAME.has(filter.name)) return { filter, argv: [] as string[] | undefined, byName: true }
  return { filter, argv: commandLineFor(filter) ?? COMMAND_LINES[filter.name], byName: false }
})

describe('filters keep the stderr error line', () => {
  it('reaches every registered filter by a command line or by name', () => {
    const unreached = ROWS.filter((r) => !r.byName && r.argv === undefined).map((r) => r.filter.name)
    expect(unreached, 'add a COMMAND_LINES row for each of these filters').toEqual([])
    for (const r of ROWS.filter((row) => row.byName)) expect(filterByName(r.filter.name)).toBe(r.filter)
    for (const [name, argv] of Object.entries(COMMAND_LINES)) {
      expect(filterByName(name)?.matches(argv), `COMMAND_LINES row for ${name} is not claimed by it`).toBe(true)
    }
  })

  for (const { filter, argv } of ROWS) {
    if (argv === undefined) continue
    it(`${filter.name} keeps the stderr error line when stdout is empty`, () => {
      expect(filter.apply('', STDERR, 1, argv).text).toContain(ERROR_LINE)
    })
    it(`${filter.name} keeps the stderr error line after normal stdout`, () => {
      expect(filter.apply(NORMAL_STDOUT, STDERR, 1, argv).text).toContain(ERROR_LINE)
    })
  }
})
