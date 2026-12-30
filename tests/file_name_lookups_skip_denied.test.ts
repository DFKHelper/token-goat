/** The file-name lookups of `search` and `answer` name no file the host's Read rules deny. Provenance: HAND-DERIVED. A project written for the rule (one folder under a `Read(secrets/**)` deny, one open folder, both holding a file called checkout), each file indexed through the production indexFileSync, with the Read rule written after the index holds the rows. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveSubject } from '../src/answer_router.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { clearModuleCaches } from '../src/reset.js'
import { runParallelSearch } from '../src/search/search_cli.js'

const CHANNELS = ['symbol', 'text'] as const

let root: string
let savedProjectDir: string | undefined

function build(files: Record<string, string>, deny: string[]): void {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    indexFileSync(normalizePath(p))
  }
  fs.mkdirSync(path.join(root, '.claude'))
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny } }))
  resetReadDenyCache()
}

beforeEach(() => {
  clearModuleCaches()
  resetReadDenyCache()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-filename-denied-')))
  savedProjectDir = process.env['CLAUDE_PROJECT_DIR']
  process.env['CLAUDE_PROJECT_DIR'] = root
})

afterEach(() => {
  vi.restoreAllMocks()
  if (savedProjectDir === undefined) delete process.env['CLAUDE_PROJECT_DIR']
  else process.env['CLAUDE_PROJECT_DIR'] = savedProjectDir
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  clearModuleCaches()
  resetReadDenyCache()
})

const open = (): string => normalizePath(path.join(root, 'open/checkout.ts'))

describe('search names no file the Read rules deny', () => {
  it('lists the allowed file and not the denied one, in text and in --json', async () => {
    build({ 'secrets/checkout.ts': 'export function hidden(): number {\n  return 1\n}\n', 'open/checkout.ts': 'export function shown(): number {\n  return 2\n}\n' }, ['Read(secrets/**)'])
    const text = (await runParallelSearch({ query: 'checkout', channels: CHANNELS, projectRoot: root })).text
    expect(text.split('\n')[0]).toContain(open())
    expect(text).not.toContain('secrets')
    const json = JSON.parse((await runParallelSearch({ query: 'checkout', channels: CHANNELS, projectRoot: root, json: true })).text) as { fileNames?: string[] }
    expect(json.fileNames).toEqual([open()])
  })

  it('prints no file-name line at all when every file of that name is denied', async () => {
    build({ 'secrets/checkout.ts': 'export function hidden(): number {\n  return 1\n}\n', 'secrets/sub/checkout.ts': 'export function hidden2(): number {\n  return 2\n}\n' }, ['Read(secrets/**)'])
    const { text } = await runParallelSearch({ query: 'checkout', channels: CHANNELS, projectRoot: root })
    expect(text).not.toContain('files named')
    expect(text).not.toContain('secrets')
    const json = JSON.parse((await runParallelSearch({ query: 'checkout', channels: CHANNELS, projectRoot: root, json: true })).text) as Record<string, unknown>
    expect('fileNames' in json).toBe(false)
  })

  it('does not let a denied file use up one of the three places', async () => {
    const files: Record<string, string> = { 'a0secrets/checkout.ts': 'export const a1 = 1\n', 'b/checkout.ts': 'export const b1 = 1\n', 'c/checkout.ts': 'export const c1 = 1\n', 'd/checkout.ts': 'export const d1 = 1\n' }
    build(files, ['Read(a0secrets/**)'])
    const json = JSON.parse((await runParallelSearch({ query: 'checkout', channels: CHANNELS, projectRoot: root, json: true })).text) as { fileNames?: string[] }
    expect(json.fileNames).toEqual(['b', 'c', 'd'].map((d) => normalizePath(path.join(root, d, 'checkout.ts'))))
  })
})

describe('answer names no file the Read rules deny', () => {
  it('resolves a stem held by one allowed and one denied file to the allowed file', () => {
    build({ 'secrets/checkout.ts': 'export function hidden(): number {\n  return 1\n}\n', 'open/checkout.ts': 'export function shown(): number {\n  return 2\n}\n' }, ['Read(secrets/**)'])
    vi.spyOn(process, 'cwd').mockReturnValue(root)
    expect(resolveSubject('checkout', 'file-only')).toEqual({ kind: 'file', path: open() })
  })

  it('resolves a stem held only by denied files to nothing', () => {
    build({ 'secrets/checkout.ts': 'export function hidden(): number {\n  return 1\n}\n', 'secrets/sub/checkout.ts': 'export function hidden2(): number {\n  return 2\n}\n' }, ['Read(secrets/**)'])
    vi.spyOn(process, 'cwd').mockReturnValue(root)
    expect(resolveSubject('checkout', 'file-only')).toBeNull()
  })
})
