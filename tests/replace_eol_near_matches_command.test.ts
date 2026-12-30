/** `replace` refuses several near matches that differ only in line endings. When they all share one line ending, the refusal names a command that runs as printed. PROVENANCE: HAND-DERIVED. The files and their byte contents are built here; the flag names come from the registered `replace` options in src/cli_cmd_formats.ts. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdReplace } from '../src/cli_file_ops.js'
import { runCliExitCode } from './helpers/run-cli.js'

function refusal(file: string, oldFile: string, newFile: string): string {
  try {
    cmdReplace(file, { oldFrom: oldFile, newFrom: newFile })
  } catch (e) {
    return (e as Error).message
  }
  throw new Error('cmdReplace did not refuse')
}

describe('replace names --normalize-newlines for line-ending near matches', () => {
  let dir = ''
  let oldFile = ''
  let newFile = ''
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-replace-eol-'))
    oldFile = path.join(dir, 'old.txt')
    newFile = path.join(dir, 'new.txt')
    fs.writeFileSync(oldFile, 'alpha\nbeta\n')
    fs.writeFileSync(newFile, 'ALPHA\nBETA\n')
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('prints a command that runs as printed when every near match is CRLF', async () => {
    const file = path.join(dir, 'crlf.txt')
    fs.writeFileSync(file, 'alpha\r\nbeta\r\nmid\r\nalpha\r\nbeta\r\n')
    const message = refusal(file, oldFile, newFile)
    const printed = /token-goat replace [^\n`]*--normalize-newlines[^\n`]*/.exec(message)
    expect(printed).not.toBeNull()
    const args = printed![0].split(' ').slice(1).map((t) => t.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1'))
    expect(args).toContain('--normalize-newlines')
    expect(args[1]).toBe(file)
    expect(await runCliExitCode(args)).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe('ALPHA\r\nBETA\r\nmid\r\nALPHA\r\nBETA\r\n')
  })

  it('does not name the flag when the near matches use different line endings', () => {
    const file = path.join(dir, 'mixed.txt')
    fs.writeFileSync(file, 'alpha\r\nbeta\r\nmid\nalpha\nbeta\r\nend\n')
    const message = refusal(file, oldFile, newFile)
    expect(message).toContain('differ only by line endings')
    expect(message).not.toContain('--normalize-newlines')
  })
})
