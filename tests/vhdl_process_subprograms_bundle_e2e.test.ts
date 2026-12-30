/** Built-bundle check for a VHDL subprogram declared first in a process: the shipped dist/token-goat.mjs, not source, indexes it and answers `read "file::name"`. HAND-DERIVED fixture: a small file written for this test from IEEE Std 1076-2008, clause 11.3 (process declarative part). */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { bundleTg, makeBundleProject } from './helpers/bundle.js'

let root: string
let project: string
let env: NodeJS.ProcessEnv

function tg(args: string[]): { status: number | null; stdout: string; stderr: string } {
  return bundleTg(project, env, args)
}

beforeAll(() => {
  ;({ root, project, env } = makeBundleProject('tg-vhdl-proc-'))
  fs.writeFileSync(
    path.join(project, 'flip.vhd'),
    [
      'architecture rtl of flip is',
      'begin',
      '  p1 : process (clk) is',
      '    procedure toggle(signal s : inout bit) is',
      '    begin',
      '      s <= not s;',
      '    end procedure toggle;',
      '  begin',
      '    toggle(q);',
      '  end process p1;',
      'end architecture rtl;',
      '',
    ].join('\n'),
  )
  const idx = tg(['index', '.', '--walk'])
  expect(idx.status, idx.stderr).toBe(0)
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('the built bundle indexes a VHDL subprogram declared in a process', () => {
  it('reads the procedure and the architecture whole', () => {
    const read = tg(['read', 'flip.vhd::toggle'])
    expect(read.status, read.stderr).toBe(0)
    expect(read.stdout).toContain('procedure toggle(signal s : inout bit) is')
    const arch = tg(['read', 'flip.vhd::rtl'])
    expect(arch.status, arch.stderr).toBe(0)
    expect(arch.stdout).toContain('end architecture rtl;')
  })
})
