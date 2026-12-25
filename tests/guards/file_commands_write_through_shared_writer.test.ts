/** Guard: the file-editing commands write only through the shared atomic writer, so a new command cannot bring its own write. A raw rename or write in cli_file_ops.ts replaces a symlink with a plain file and leaves its target old, which is what write-file, replace and insert-section did. The scan skips comment lines, and a negative control proves it still sees a raw write. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ROOT } from '../helpers/bundle.js'

const RAW_WRITE_RE = /\b(writeFileSync|renameSync|copyFileSync|appendFileSync|openSync)\s*\(/

function rawWriteLines(source: string): string[] {
  return source
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line) && RAW_WRITE_RE.test(line))
    .map((line) => line.trim())
}

describe('file commands write through the shared atomic writer', () => {
  it('cli_file_ops.ts has no raw write primitive outside comments', () => {
    const source = readFileSync(join(ROOT, 'src', 'cli_file_ops.ts'), 'utf8')
    expect(rawWriteLines(source)).toEqual([])
  })

  it('negative control: the scan flags a raw rename written as code', () => {
    const planted = ['    // a comment naming renameSync is not a write', '    fs.renameSync(tmp, dest)'].join('\n')
    expect(rawWriteLines(planted)).toEqual(['fs.renameSync(tmp, dest)'])
  })
})
