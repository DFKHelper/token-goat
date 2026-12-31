import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { configPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { preReadHandler } from './helpers/delivered_pre_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordRecentReadRange } from '../src/read_range_evasion.js'
import { recordFileEdit, recordFileLineRange, recordFileRead } from '../src/session.js'
import { foldPath } from '../src/util.js'
import { makeHookEvent } from './helpers/hook-event.js'

let dir: string
let target: string

function makeTarget(extension = '.ts'): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-paging-ratchet-'))
  target = path.join(dir, 'sample' + extension)
  fs.writeFileSync(target, Array.from({ length: 60 }, (_, i) => `line ${i + 1}: ${'x'.repeat(80)}`).join('\n') + '\n')
  return target
}

function event(
  eventName: 'pre_tool_use' | 'post_tool_use',
  options: { offset?: number; limit?: number; content?: string; cwd?: string } = {},
) {
  const toolInput: Record<string, unknown> = { file_path: target }
  if (options.offset !== undefined) toolInput['offset'] = options.offset
  if (options.limit !== undefined) toolInput['limit'] = options.limit
  return makeHookEvent({
    eventName,
    toolName: 'Read',
    toolInput,
    raw: { tool_response: { content: options.content ?? '' }, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) },
  })
}

function rendered(from: number, to: number): string {
  const lines = fs.readFileSync(target, 'utf8').split('\n')
  return Array.from({ length: to - from + 1 }, (_, index) => {
    const number = from + index
    return `${number}\t${lines[number - 1] ?? ''}`
  }).join('\n')
}

beforeEach(() => {
  clearModuleCaches()
  makeTarget()
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('read paging ratchets', () => {
  it('uses a real symbol in the overlapping-range deny when available', () => {
    fs.writeFileSync(target, Array.from({ length: 60 }, (_, i) => `function fn${i + 1}() {}`).join('\n') + '\n')
    indexFileSync(target)
    recordFileRead(normalizePath(target))
    recordRecentReadRange(foldPath(normalizePath(target)), [10, 19])
    recordRecentReadRange(foldPath(normalizePath(target)), [100, 109])
    recordRecentReadRange(foldPath(normalizePath(target)), [200, 209])

    const result = preReadHandler(event('pre_tool_use', { offset: 12, limit: 7 }))

    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') {
      expect(result.message).toContain('overlapping line-range paging detected')
      expect(result.message).not.toContain('::Symbol')
      expect(result.message).toContain('fn12')
    }
  })

  it('adds a diff hint to sequential paging guidance for a file edited this session', () => {
    const normalized = normalizePath(target)
    recordFileEdit(normalized)
    recordFileRead(normalized, false)
    recordFileLineRange(normalized, 1, 10)
    recordFileLineRange(normalized, 11, 20)

    const result = preReadHandler(event('pre_tool_use', { offset: 21, limit: 10, cwd: dir }))

    expect(result.hookType).toBe('context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('Recently edited')
      expect(result.context).toContain('git diff HEAD --')
      expect(result.context).toContain('token-goat changed --symbol')
    }
  })

  it('names the file\'s own folder to git and leaves out `changed` for a file outside the hook folder\'s project', () => {
    // Provenance: HAND-DERIVED. The hook folder is the repository under test; the file sits in a temp folder outside it.
    const normalized = normalizePath(target)
    recordFileEdit(normalized)
    recordFileRead(normalized, false)
    recordFileLineRange(normalized, 1, 10)
    recordFileLineRange(normalized, 11, 20)

    const result = preReadHandler(event('pre_tool_use', { offset: 21, limit: 10 }))

    expect(result.hookType).toBe('context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('Recently edited')
      expect(result.context).toContain('git -C ')
      expect(result.context).toContain(path.basename(dir))
      expect(result.context).not.toContain('token-goat changed --symbol')
    }
  })

  it('adds a diff hint to the hard sequential-paging denial for a file edited this session', () => {
    const normalized = normalizePath(target)
    recordFileEdit(normalized)
    recordFileRead(normalized, false)
    recordFileLineRange(normalized, 1, 10)
    recordFileLineRange(normalized, 11, 20)
    recordFileLineRange(normalized, 21, 30)

    const result = preReadHandler(event('pre_tool_use', { offset: 31, limit: 10, cwd: dir }))

    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') {
      expect(result.message).toContain('Sequential line-range paging detected')
      expect(result.message).toContain('Recently edited')
      expect(result.message).toContain('git diff HEAD --')
    }
  })

  it('uses the content-aware reread response instead of a count-only third-read denial', () => {
    fs.rmSync(dir, { recursive: true, force: true })
    makeTarget('.bin')
    expect(preReadHandler(event('pre_tool_use')).hookType).not.toBe('deny')
    expect(preReadHandler(event('pre_tool_use')).hookType).not.toBe('deny')

    const third = preReadHandler(event('pre_tool_use'))

    expect(third.hookType).toBe('context')
    if (third.hookType === 'context') {
      expect(third.context).toContain('already read this session')
    }
  })

  it('sends no refusal and no partial redaction notice after a range whose lines already arrived, when at least half were served', () => {
    postReadHandler(event('post_tool_use', { offset: 1, limit: 20, content: rendered(1, 20) }))

    const result = postReadHandler(event('post_tool_use', { offset: 1, limit: 40, content: rendered(1, 40) }))

    expect(result.hookType).not.toBe('deny')
    expect(JSON.stringify(result)).not.toContain('already served verbatim in this session; withheld here')
    expect(JSON.stringify(result)).not.toContain('partial line redaction')
  })

  describe('prose-fold savings floor on a whole-file Read', () => {
    // Provenance: HAND-DERIVED. One paragraph whose fold nets under the 512-byte default floor once its notice is counted; the floor-0 run of the same file is the control that shows the fold would otherwise happen.
    const SENTENCE = 'The opening sentence of this paragraph states its one point plainly for the reader.'
    const TAIL = ' It then restates that point at length, in more words than a scanning reader has any use for.'
    const doc = ['# Notes', '', '## Section', '', `Lead sentence here. ${SENTENCE}${TAIL.repeat(5)}`, '', 'Tail line.', ''].join('\n')
    const numbered = doc.split('\n').map((line, i) => `${i + 1}\t${line}`).join('\n')

    function setFloor(bytes: number): void {
      const cfg = defaultConfig()
      cfg.hints.min_session_hint_savings_bytes = bytes
      fs.mkdirSync(path.dirname(configPath()), { recursive: true })
      saveConfig(cfg)
      invalidateConfigCache()
    }

    afterEach(() => {
      invalidateConfigCache()
      fs.rmSync(configPath(), { force: true })
    })

    it('delivers the paragraph whole when its net saving is under the floor', () => {
      setFloor(512)
      target = path.join(dir, 'notes.md')
      fs.writeFileSync(target, doc)

      const result = postReadHandler(event('post_tool_use', { content: numbered }))

      expect(result.hookType).not.toBe('rewriteOutput')
    })

    it('folds the same paragraph when the floor is 0, so the floor is what withholds it', () => {
      setFloor(0)
      target = path.join(dir, 'notes.md')
      fs.writeFileSync(target, doc)

      const result = postReadHandler(event('post_tool_use', { content: numbered }))

      expect(result.hookType).toBe('rewriteOutput')
    })
  })
})
