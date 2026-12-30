/** `bash-output --file` over the capture limit: --tail and --head read only that end of the file, anything else keeps the refusal. Fixture provenance: HAND-DERIVED. The files are sparse (zero bytes) apart from numbered lines the test writes at one end, so the expected lines follow from the writer below and not from the reader's own windowing. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdBashOutput } from '../src/cli_cached_output.js'
import { MAX_CAPTURE_BYTES, dataDirForHome, _resetDataDirCacheForTesting } from '../src/constants.js'
import { clearModuleCaches } from '../src/reset.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let stdout: string[]
let stderr: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy
let home: string
const saved: Record<string, string | undefined> = {}
const VARS = ['TOKEN_GOAT_HOME', 'LOCALAPPDATA', 'XDG_DATA_HOME']

beforeEach(() => {
  for (const v of VARS) saved[v] = process.env[v]
  home = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-recall-ends-'))
  const dataRoot = dataDirForHome(home)
  const envRoot = process.platform === 'win32' ? path.dirname(path.dirname(dataRoot)) : path.dirname(dataRoot)
  process.env['TOKEN_GOAT_HOME'] = home
  process.env['LOCALAPPDATA'] = envRoot
  process.env['XDG_DATA_HOME'] = envRoot
  _resetDataDirCacheForTesting()
  clearModuleCaches()
  stdout = []
  stderr = []
  outSpy = spyOnWrite(process.stdout, stdout)
  errSpy = spyOnWrite(process.stderr, stderr)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v]
    else process.env[v] = saved[v] as string
  }
  _resetDataDirCacheForTesting()
  fs.rmSync(home, { recursive: true, force: true })
})

const numbered = (n: number, prefix = 'line'): string => Array.from({ length: n }, (_, i) => `${prefix} ${String(i + 1).padStart(3, '0')}\n`).join('')

/** A file one MiB over the limit: zero bytes, then (tail) a newline and the lines at its end, or (head) the lines at its start. */
function overLimitFile(name: string, lines: string, where: 'start' | 'end'): string {
  const file = path.join(home, name)
  const size = MAX_CAPTURE_BYTES + 1024 * 1024
  const fd = fs.openSync(file, 'w')
  try {
    fs.ftruncateSync(fd, size)
    const body = Buffer.from(where === 'end' ? '\n' + lines : lines)
    fs.writeSync(fd, body, 0, body.length, where === 'end' ? size - body.length : 0)
  } finally {
    fs.closeSync(fd)
  }
  return file
}

describe('bash-output --file over the capture limit', () => {
  it('--tail 50 prints the last 50 lines of the file', () => {
    const file = overLimitFile('big.log', numbered(100), 'end')
    cmdBashOutput(undefined, { file, tail: '50' })
    const shown = stdout.join('')
    expect(shown).toContain('line 100')
    expect(shown).toContain('line 051')
    expect(shown).not.toContain('line 050')
  })

  it('--tail drops the cut first line of its window instead of showing it as whole', () => {
    const file = overLimitFile('cut.log', numbered(10), 'end')
    cmdBashOutput(undefined, { file, tail: '500' })
    expect(stdout.join('')).not.toContain('\0')
    expect(stdout.join('')).toContain('line 010')
  })

  it('--head 5 prints the first 5 lines of the file', () => {
    const file = overLimitFile('big-head.log', numbered(100), 'start')
    cmdBashOutput(undefined, { file, head: '5' })
    const shown = stdout.join('')
    expect(shown).toContain('line 001')
    expect(shown).toContain('line 005')
    expect(shown).not.toContain('line 006')
    expect(shown).not.toContain('\0')
  })

  it('redacts a dotenv file it prints the end of', () => {
    const file = overLimitFile('.env', 'PLAIN=one\nAPI_TOKEN=hunter2-hunter2-hunter2\n', 'end')
    cmdBashOutput(undefined, { file, tail: '5' })
    expect(stdout.join('')).not.toContain('hunter2-hunter2-hunter2')
  })

  it.each([
    ['--grep', { grep: 'line' }],
    ['--lines', { lines: '1-5' }],
    ['--section', { section: 'x' }],
    ['no flag', {}],
    ['--head with --tail', { head: '5', tail: '5' }],
  ])('%s keeps the refusal', (_name, opts) => {
    const file = overLimitFile('refused.log', numbered(10), 'end')
    expect(() => cmdBashOutput(undefined, { file, ...opts })).toThrow(/capture limit/)
    expect(stdout.join('')).toBe('')
  })
})

// Fixture provenance: HAND-DERIVED. UTF-16 marks are FF FE (little endian) and FE FF (big endian) per the Unicode standard section 3.10 (BOM); the made-up password and the byte offsets are computed here, not by the reader.
/** A file one MiB over the limit holding `head` at its start and `tail` at its end, zero bytes between, plus optional bytes at an offset from the file's end. */
function overLimitBytes(name: string, head: Buffer, tail: Buffer, extra?: { fromEnd: number; bytes: Buffer }): string {
  const file = path.join(home, name)
  const size = MAX_CAPTURE_BYTES + 1024 * 1024
  const fd = fs.openSync(file, 'w')
  try {
    fs.ftruncateSync(fd, size)
    fs.writeSync(fd, head, 0, head.length, 0)
    fs.writeSync(fd, tail, 0, tail.length, size - tail.length)
    if (extra !== undefined) fs.writeSync(fd, extra.bytes, 0, extra.bytes.length, size - extra.fromEnd)
  } finally {
    fs.closeSync(fd)
  }
  return file
}

describe('bash-output --file over the capture limit, by encoding', () => {
  const secret = 'API_TOKEN=hunter2-hunter2-hunter2'
  const tail = Buffer.from(`\nnote one\n${secret}\n`, 'utf16le')

  it.each([
    ['little endian', Buffer.from([0xff, 0xfe]), tail],
    ['big endian', Buffer.from([0xfe, 0xff]), Buffer.from(tail).swap16()],
  ])('refuses --tail on a UTF-16 file (%s) and prints nothing of it', (_n, mark, body) => {
    const file = overLimitBytes('wide.txt', mark, body)
    expect(() => cmdBashOutput(undefined, { file, tail: '5' })).toThrow(/capture limit/)
    expect(stdout.join('')).toBe('')
  })

  it('refuses --head on a UTF-16 file too', () => {
    const file = overLimitBytes('wide-head.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('first\n', 'utf16le')]), tail)
    expect(() => cmdBashOutput(undefined, { file, head: '1' })).toThrow(/capture limit/)
  })

  it.each([
    ['without a mark', Buffer.alloc(0)],
    ['with a mark', Buffer.from([0xef, 0xbb, 0xbf])],
  ])('a UTF-8 file %s still shows its end', (_n, mark) => {
    const file = overLimitBytes('utf8.txt', mark, Buffer.from('\nplain one\nlast line\n'))
    cmdBashOutput(undefined, { file, tail: '2' })
    expect(stdout.join('')).toContain('last line')
  })

  it('a window that starts inside a multi-byte character still shows whole lines', () => {
    // The window is the last 4 MiB, so its first byte is the second byte of the two-byte character written to end at that offset.
    const file = overLimitBytes('split.txt', Buffer.alloc(0), Buffer.from('\nkept one\nkept two\n'), { fromEnd: 4 * 1024 * 1024 + 1, bytes: Buffer.from('\u00e9') })
    cmdBashOutput(undefined, { file, tail: '2' })
    const shown = stdout.join('')
    expect(shown).toContain('kept two')
    expect(shown).not.toContain('\ufffd')
  })
})
