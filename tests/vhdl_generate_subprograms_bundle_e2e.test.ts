/** Built-bundle check for a VHDL subprogram declared first in a generate statement: the shipped dist/token-goat.mjs, not source, indexes it and answers `read "file::name"`. HAND-DERIVED fixture: a small file written for this test from IEEE Std 1076-2008, clause 11.8 (generate statement with a declarative part). */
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
  ;({ root, project, env } = makeBundleProject('tg-vhdl-gen-'))
  fs.writeFileSync(
    path.join(project, 'lanes.vhd'),
    [
      'architecture rtl of lanes is',
      'begin',
      '  g1 : for i in 0 to 3 generate',
      '    function twice(x : integer) return integer is',
      '    begin',
      '      return x * 2;',
      '    end function twice;',
      '  begin',
      '    q(i) <= d(i);',
      '  end generate g1;',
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

describe('the built bundle indexes a VHDL subprogram declared in a generate statement', () => {
  it('reads the function and the architecture whole', () => {
    const read = tg(['read', 'lanes.vhd::twice'])
    expect(read.status, read.stderr).toBe(0)
    expect(read.stdout).toContain('function twice(x : integer) return integer is')
    const arch = tg(['read', 'lanes.vhd::rtl'])
    expect(arch.status, arch.stderr).toBe(0)
    expect(arch.stdout).toContain('end architecture rtl;')
  })
})
