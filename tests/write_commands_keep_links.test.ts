// Regression: write-file, replace and insert-section renamed a temp file over a symlink, so the link became a plain file.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdInsertSection, cmdReplace, cmdWriteFile } from '../src/cli_file_ops.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// Provenance: HAND-DERIVED (a real symlink to a real target file, written through each command's public entry point).
let dir: string
let spy: WriteSpy
let target: string
let link: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-link-'))
  spy = spyOnWrite(process.stdout, [])
  target = path.join(dir, 'real.md')
  link = path.join(dir, 'linked.md')
  fs.writeFileSync(target, '# Intro\n\nold body\n')
  fs.symlinkSync(target, link)
})

afterEach(() => {
  spy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

function b64(text: string): string {
  return Buffer.from(text).toString('base64')
}

function expectLinkKept(): void {
  expect(fs.lstatSync(link).isSymbolicLink(), 'the link was replaced by a plain file').toBe(true)
  expect(fs.readFileSync(target, 'utf8')).not.toBe('# Intro\n\nold body\n')
}

describe('write commands write through a symlink', () => {
  it('write-file keeps the link and updates the target it names', async () => {
    await cmdWriteFile(link, { b64: b64('new content\n') })
    expectLinkKept()
    expect(fs.readFileSync(target, 'utf8')).toBe('new content\n')
  })

  it('replace keeps the link and updates the target it names', () => {
    cmdReplace(link, { oldB64: b64('old body'), newB64: b64('new body') })
    expectLinkKept()
    expect(fs.readFileSync(target, 'utf8')).toBe('# Intro\n\nnew body\n')
  })

  it('insert-section keeps the link and updates the target it names', () => {
    cmdInsertSection(link, { after: 'Intro', contentB64: b64('added line\n') })
    expectLinkKept()
    expect(fs.readFileSync(target, 'utf8')).toContain('added line')
  })
})
