import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { dataDir } from '../src/constants.js'
import { runCli } from './helpers/bundle.js'

// PROVENANCE: HAND-DERIVED. open(2) gives a new file 0666 less the umask; the bundle child inherits this process's umask, so the wanted mode is computed here from the same value. The file-mode bits are POSIX only, so every row skips on Windows.
const posix = process.platform !== 'win32'
const roots: string[] = []
const scratch = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-newmode-'))
  roots.push(root)
  return root
}
const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')
const mode = (file: string): number => fs.statSync(file).mode & 0o7777
const wanted = (): number => {
  const mask = process.umask(0)
  process.umask(mask)
  return 0o666 & ~mask
}

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!posix)('the mode of a file write-file and replace write', () => {
  it('gives a new project file the mode any editor would, not 0600', () => {
    const dest = path.join(scratch(), 'fresh.txt')
    const r = runCli(['write-file', dest, '--b64', b64('hello\n')])
    expect(r.status).toBe(0)
    expect(mode(dest)).toBe(wanted())
  })

  it('keeps the mode of an existing file, group bits and exec bit included', () => {
    const root = scratch()
    const plain = path.join(root, 'plain.txt')
    const script = path.join(root, 'run.sh')
    fs.writeFileSync(plain, 'a\n')
    fs.chmodSync(plain, 0o640)
    fs.writeFileSync(script, '#!/bin/sh\n')
    fs.chmodSync(script, 0o750)
    expect(runCli(['write-file', plain, '--b64', b64('b\n')]).status).toBe(0)
    expect(runCli(['write-file', script, '--b64', b64('#!/bin/sh\necho\n')]).status).toBe(0)
    expect(mode(plain)).toBe(0o640)
    expect(mode(script)).toBe(0o750)
  })

  it('keeps a file in the data folder at 0600', () => {
    fs.mkdirSync(dataDir(), { recursive: true })
    const dest = path.join(dataDir(), `newmode-${process.pid}.txt`)
    roots.push(dest)
    const r = runCli(['write-file', dest, '--b64', b64('x\n')])
    expect(r.status).toBe(0)
    expect(mode(dest)).toBe(0o600)
  })
})
