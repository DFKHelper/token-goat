/** Built-bundle check for the F# and OCaml listings: the shipped dist/token-goat.mjs indexes a scratch project and answers `read "file::name"` for a quoted F# test name, a member under an F# module, and an OCaml `and` function. The sources are HAND-DERIVED from the F# and OCaml language references, written for this test. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { bundleTg, makeBundleProject } from './helpers/bundle.js'

const FSHARP = [
  'module Checks',
  '',
  '[<Fact>] let ``adds two numbers`` () =',
  '    let total = 1 + 2',
  '    total |> ignore',
  '',
  'module Ops =',
  '    let add a b =',
  '        let helper = a + b',
  '        helper',
  '    let sub a b = a - b',
  '',
].join('\n')

const OCAML = ['let rec even n = if n = 0 then true else odd (n - 1)', 'and odd n =', '  if n = 0 then false else even (n - 1)', 'let after = 1', ''].join('\n')

let root: string
let project: string
let env: NodeJS.ProcessEnv

function tg(args: string[]): { status: number | null; stdout: string; stderr: string } {
  return bundleTg(project, env, args)
}

beforeAll(() => {
  ;({ root, project, env } = makeBundleProject('tg-fsharp-ocaml-listing-'))
  fs.writeFileSync(path.join(project, 'Checks.fs'), FSHARP)
  fs.writeFileSync(path.join(project, 'parity.ml'), OCAML)
  const idx = tg(['index', '.', '--walk'])
  expect(idx.status, idx.stderr).toBe(0)
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('the built bundle lists the F# and OCaml definitions the extractors used to drop', () => {
  it('reads an F# function named between double backticks, with its attribute on the same line', () => {
    const r = tg(['read', 'Checks.fs::adds two numbers'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('let total = 1 + 2')
    expect(r.stdout).not.toContain('module Ops')
  })

  it('reads an F# member of a module, and lists no nested let inside it', () => {
    const r = tg(['read', 'Checks.fs::add'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('let helper = a + b')
    expect(r.stdout).not.toContain('let sub')
    const outline = tg(['outline', 'Checks.fs'])
    expect(outline.stdout).toContain('sub')
    expect(outline.stdout).not.toContain('helper')
  })

  it('reads an OCaml function that follows `and`, with its whole body', () => {
    const r = tg(['read', 'parity.ml::odd'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('if n = 0 then false else even (n - 1)')
    expect(r.stdout).not.toContain('let after')
  })
})
