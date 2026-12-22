// Provenance: HAND-DERIVED. Each item and needle is written here to hit one boundary case (a longer name that contains the needle), independently of population.ts's matcher.
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

function spec(items: string[], mustInclude: string[]) {
  return { what: 'hand-derived fixture', items, floor: 1, mustInclude }
}

describe('pinnedPopulation mustInclude matches whole names', () => {
  it('rejects a file tail found only inside a longer file name', () => {
    expect(() => pinnedPopulation(spec(['src/mcp_cli.ts'], ['cli.ts']))).toThrow('no longer contains "cli.ts"')
  })

  it('rejects an identifier found only as the start of a longer one', () => {
    expect(() => pinnedPopulation(spec(['src/bridge.ts::installVscodeScoped::backupFile'], ['installVscode']))).toThrow('no longer contains "installVscode"')
  })

  it('accepts a path tail that starts after a slash', () => {
    expect(pinnedPopulation(spec(['tests/helpers/shell_argv.ts'], ['helpers/shell_argv.ts']))).toEqual(['tests/helpers/shell_argv.ts'])
  })

  it('accepts a whole file name and an identifier between :: separators', () => {
    expect(() => pinnedPopulation(spec(['src/cli.ts', 'src/a.ts::reconcileProjectWith::call'], ['cli.ts', 'reconcileProjectWith']))).not.toThrow()
  })

  it('accepts an identifier followed by its call arguments', () => {
    expect(() => pinnedPopulation(spec(['src/a.ts::backupFile(mcpPath)'], ['backupFile']))).not.toThrow()
  })

  it('accepts a needle whose first occurrence is inside a longer name and whose later occurrence is whole', () => {
    expect(() => pinnedPopulation(spec(['src/mcp_cli.ts (cli.ts)'], ['cli.ts']))).not.toThrow()
  })

  it('fails closed on an empty needle rather than matching every item', () => {
    expect(() => pinnedPopulation(spec(['src/a.ts'], ['']))).toThrow('no longer contains ""')
  })
})
