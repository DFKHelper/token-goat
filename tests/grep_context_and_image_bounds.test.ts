/** grep -C cuts an over-long neighbour line the way it cuts the matched line, and image-meta refuses a file over the image byte limit instead of reading it whole. Fixture provenance: HAND-DERIVED. The files are written here, the limits are the constants the commands use. */
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync, ftruncateSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { IMAGE_MAX_INPUT_BYTES } from '../src/image_shrink.js'
import { normalizePath } from '../src/paths.js'
import { runGrep, runImageMeta } from '../src/read_commands.js'
import { GREP_MAX_LINE_CHARS } from '../src/tool_filters/helpers.js'

import { captureStdout } from './helpers/capture-stdout.js'

let dir: string

beforeEach(() => {
  dir = normalizePath(mkdtempSync(path.join(os.tmpdir(), 'tg-grep-ctx-')))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('grep with context', () => {
  const long = 'x'.repeat(GREP_MAX_LINE_CHARS * 5)

  it('cuts a long neighbour line in the text output', () => {
    const file = path.join(dir, 'a.txt')
    writeFileSync(file, `${long}\nNEEDLE here\nshort\n`, 'utf-8')
    const out = captureStdout(() => {
      expect(runGrep({ pattern: 'NEEDLE', path: file, context: 1 })).toBe(0)
    })
    expect(out).toContain('NEEDLE here')
    expect(out).toContain('chars elided')
    expect(out.length).toBeLessThan(GREP_MAX_LINE_CHARS * 2)
  })

  it('cuts a long neighbour line in the JSON output and keeps short ones whole', () => {
    const file = path.join(dir, 'b.txt')
    writeFileSync(file, `short\nNEEDLE here\n${long}\n`, 'utf-8')
    const out = captureStdout(() => {
      expect(runGrep({ pattern: 'NEEDLE', path: file, context: 1, json: true })).toBe(0)
    })
    const hit = (JSON.parse(out) as { items: Array<{ context: Array<{ line: number; text: string }> }> }).items[0]!
    expect(hit.context.find((c) => c.line === 1)!.text).toBe('short')
    const far = hit.context.find((c) => c.line === 3)!.text
    expect(far.length).toBeLessThan(GREP_MAX_LINE_CHARS + 60)
    expect(far).toContain('chars elided')
  })

  it('does not split a surrogate pair when it cuts', () => {
    const file = path.join(dir, 'c.txt')
    writeFileSync(file, `${'a'.repeat(GREP_MAX_LINE_CHARS - 1)}\u{1F600}${'b'.repeat(400)}\nNEEDLE\n`, 'utf-8')
    const out = captureStdout(() => {
      expect(runGrep({ pattern: 'NEEDLE', path: file, context: 1, json: true })).toBe(0)
    })
    expect(out).not.toContain('\\ud83d"')
    expect(out).not.toContain('\ufffd')
  })
})

describe('image-meta size bound', () => {
  it('refuses a file over the byte limit and names its size', async () => {
    const file = path.join(dir, 'huge.png')
    const fd = openSync(file, 'w')
    try {
      ftruncateSync(fd, IMAGE_MAX_INPUT_BYTES + 1)
    } finally {
      closeSync(fd)
    }
    await expect(runImageMeta(file)).rejects.toThrow(`is ${IMAGE_MAX_INPUT_BYTES + 1} bytes`)
  })
})
