/** A hint must not send the reader to a command whose output the same filter cuts again. Provenance: HAND-DERIVED, long listings and asset lists generated here, run through the filter registry exactly as the hook runs them. */
import { describe, expect, it } from 'vitest'

import { detectFromCommand } from '../src/tool_filters/dispatch.js'
import { pythonFilter } from '../src/tool_filters/languages.js'
import { filterByName } from '../src/tool_filters/index.js'

const depListFilter = filterByName('dep-list')!

function run(command: string, stdout: string): string {
  const hit = detectFromCommand(command)
  if (!hit) throw new Error(`no filter for ${command}`)
  return hit.filter.apply(stdout, '', 0, hit.argv).text
}

const pkgs = (n: number): string => Array.from({ length: n }, (_, i) => `pkg${i}==1.0`).join('\n')

describe('hints that name the command just run', () => {
  it('dependency listing: rerunning the named command is cut again, so the trailer names no command', () => {
    expect(detectFromCommand('cargo tree')?.filter.name).toBe('dep-list')
    const first = run('cargo tree', pkgs(50))
    expect(first).toContain('20 more packages')
    expect(first).not.toContain('use `cargo tree`')
    expect(first).not.toContain('to see full output')
    const viaDepList = depListFilter.apply(pkgs(50), '', 0, ['pip', 'freeze']).text
    expect(viaDepList).toContain('20 more packages')
    expect(viaDepList).not.toContain('pip freeze')
  })

  it('conda list: rerunning the named command is cut again, so the trailer names no command', () => {
    const rows = ['# packages in environment', ...Array.from({ length: 60 }, (_, i) => `pkg${i}  1.${i}  py_0  conda-forge`)].join('\n')
    const first = run('conda list', rows)
    expect(run('conda list', rows)).toContain('more packages elided')
    expect(first).not.toContain('run conda list for full output')
  })

  it('bun build: rerunning the named command is cut again, so the trailer names no command', () => {
    const assets = Array.from({ length: 30 }, (_, i) => `  chunk-${i}.js  ${i + 1}.0 KB`).join('\n')
    const first = run('bun build src/index.ts --outdir dist', assets)
    expect(first).toContain('20 more asset/chunk lines elided')
    expect(first).not.toContain("run 'bun build' for full output")
  })

  it('python warnings: the switch that shows everything is TOKEN_GOAT_BASH_COMPRESS=0, not its absence', () => {
    const warns = Array.from({ length: 6 }, (_, i) => `app.py:${i}: UserWarning: same message`).join('\n')
    const text = pythonFilter.apply(warns, '', 0, ['python', 'app.py']).text
    expect(text).toContain('repeated warning')
    expect(text).not.toContain('run without TOKEN_GOAT_BASH_COMPRESS')
    expect(text).toContain('TOKEN_GOAT_BASH_COMPRESS=0')
  })
})
