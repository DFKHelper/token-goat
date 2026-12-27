/** The real pre-read handler tells a text file named .db from a database by its first bytes; a real database, an empty file and an unreadable one keep the database answer. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { normalizePath } from '../src/paths.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function put(name: string, bytes: Buffer): string {
  const d = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-read-textdb-')))
  dirs.push(d)
  const p = path.join(d, name)
  fs.writeFileSync(p, bytes)
  return p
}

function read(file: string): string {
  const sid = `s-textdb-${process.pid}-${Math.random().toString(36).slice(2)}`
  const raw = { cwd: path.dirname(file), tool_name: 'Read', tool_input: { file_path: file } }
  const event: HookEvent = { eventName: 'pre_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: sid, agentId: undefined, raw }
  return JSON.stringify(preReadHandler(event))
}

// FORMAT-DERIVED: the SQLite file format header is the 16 bytes "SQLite format 3" plus a NUL (https://www.sqlite.org/fileformat2.html#the_database_header); the text body is typed here.
const HEADER = Buffer.concat([Buffer.from('SQLite format 3', 'latin1'), Buffer.from([0]), Buffer.alloc(84)])
const TEXT = Buffer.from('key=value\n'.repeat(10))
const REFUSED = /SQLite database/

describe('preReadHandler on .db and .db3 files', () => {
  it('reads a text file named notes.db', () => {
    expect(read(put('notes.db', TEXT))).not.toMatch(REFUSED)
  })

  it('refuses a real database, an empty .db3 and a missing file', () => {
    expect(read(put('real.db', HEADER))).toMatch(REFUSED)
    expect(read(put('zero.db3', Buffer.alloc(0)))).toMatch(REFUSED)
    expect(read(path.join(os.tmpdir(), 'tg-read-textdb-missing', 'gone.db'))).toMatch(REFUSED)
  })

  it('refuses a text-looking file named .sqlite', () => {
    expect(read(put('data.sqlite', TEXT))).toMatch(REFUSED)
  })
})
