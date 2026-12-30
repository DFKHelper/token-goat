/** Built-bundle check for a Zig generic container: the shipped dist/token-goat.mjs, not source, indexes a file whose methods sit inside `return struct {` and answers `read "file::method"` from it. HAND-DERIVED fixture: a small file written for this test from the Zig language reference, "Generic Data Structures". */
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
  ;({ root, project, env } = makeBundleProject('tg-zig-generic-'))
  fs.writeFileSync(
    path.join(project, 'list.zig'),
    [
      'pub fn List(comptime T: type) type {',
      '    return struct {',
      '        items: []T,',
      '        pub fn push(self: *@This(), x: T) void {',
      '            _ = self;',
      '            _ = x;',
      '        }',
      '    };',
      '}',
      'pub fn size() u32 {',
      '    return 1;',
      '}',
      '',
    ].join('\n'),
  )
  const idx = tg(['index', '.', '--walk'])
  expect(idx.status, idx.stderr).toBe(0)
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('the built bundle indexes a Zig generic container', () => {
  it('reads a method of the container a function returns', () => {
    const read = tg(['read', 'list.zig::push'])
    expect(read.status, read.stderr).toBe(0)
    expect(read.stdout).toContain('pub fn push(self: *@This(), x: T) void {')
  })

  it('still reads the plain function after it', () => {
    const read = tg(['read', 'list.zig::size'])
    expect(read.status, read.stderr).toBe(0)
    expect(read.stdout).toContain('pub fn size() u32 {')
  })
})
