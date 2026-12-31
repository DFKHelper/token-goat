import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    configPath: () => _testConfigPath,
  }
})

const _testConfigPath = tempConfigPath('tg-read-rewind-config-test.toml')

import { invalidateConfigCache } from '../src/config.js'
import type { HookEvent } from '../src/hook_registry.js'
import { getBashOutput, storeBashOutputSync } from '../src/bash_output_cache.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileRead, recordFileServedOutput } from '../src/session.js'
import { preReadHandler } from './helpers/delivered_pre_read.js'
import { makeHookEvent } from './helpers/hook-event.js'
import type { HookOutput } from '../src/types.js'

// Provenance: HAND-DERIVED. A rewind leaves read state unchanged; the served state mirrors the post hook.

const tmpDirs: string[] = []
let sid = ''

function scratch(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rewind-probe-'))
  tmpDirs.push(dir)
  const filePath = path.join(dir, name)
  fs.writeFileSync(filePath, content, 'utf8')
  const earlier = new Date(Date.now() - 3_600_000)
  fs.utimesSync(filePath, earlier, earlier)
  return filePath
}

function lines(count: number, make: (i: number) => string): string {
  return Array.from({ length: count }, (_, i) => make(i)).join('\n') + '\n'
}

function readEvent(filePath: string): HookEvent {
  return makeHookEvent({ toolName: 'Read', toolInput: { file_path: filePath }, sessionId: sid })
}

function textOf(out: HookOutput): string {
  if (out.hookType === 'deny') return out.message
  if (out.hookType === 'context') return out.context
  return ''
}

function pinProtectRecentReadsToZero(): void {
  fs.writeFileSync(_testConfigPath, '[hints]\nprotect_recent_reads = 0\n', 'utf8')
  invalidateConfigCache()
}

beforeEach(() => {
  sid = `rewind-probe-${process.pid}-${Math.random().toString(36).slice(2)}`
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', sid)
  clearModuleCaches()
  pinProtectRecentReadsToZero()
})

afterEach(() => {
  vi.unstubAllEnvs()
  invalidateConfigCache()
  clearModuleCaches()
  fs.rmSync(_testConfigPath, { force: true })
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const BODY = lines(120, (i) => `export const probeValue${i} = ${i} // padding padding padding padding padding`)

describe('a whole Read refused after a rewind: what the refusal hands over, and whether an identical retry gets the content', () => {
  it('already-served refusal with a stored body: the named bash-output id returns the body, and the identical retry passes', () => {
    const p = scratch('served.ts', BODY)
    const norm = normalizePath(p)
    recordFileRead(norm)
    const id = storeBashOutputSync('cat served.ts', BODY, 0)
    expect(id).not.toBeNull()
    recordFileServedOutput(norm, id as string)

    const first = preReadHandler(readEvent(p))
    expect(first.hookType).toBe('deny')
    expect(textOf(first)).toContain('token-goat bash-output ' + id + ' --full')
    expect(getBashOutput(id as string)?.output).toContain('probeValue119')

    const retry = preReadHandler(readEvent(p))
    expect(retry.hookType).not.toBe('deny')
  })

  it('count-based refusal (third whole read of a source file, no stored body): the identical retry passes', () => {
    const p = scratch('counted.ts', BODY)
    const norm = normalizePath(p)
    recordFileRead(norm)
    recordFileRead(norm)

    const first = preReadHandler(readEvent(p))
    expect(first.hookType).toBe('deny')
    expect(textOf(first)).toContain('Tried to read this file 2 times already.')
    expect(textOf(first)).toContain('token-goat read "')

    const retry = preReadHandler(readEvent(p))
    expect(retry.hookType).not.toBe('deny')
  })

  it('markdown re-read refusal with no stored body: the refusal names a section or range command, and an identical retry is refused again', () => {
    const p = scratch('notes.md', lines(60, (i) => `Plain note line ${i} with some words in it.`))
    recordFileRead(normalizePath(p))

    const first = preReadHandler(readEvent(p))
    expect(first.hookType).toBe('deny')
    expect(textOf(first)).toContain('Markdown file already read this session.')
    expect(textOf(first)).toMatch(/token-goat (section|read) "/)

    const retry = preReadHandler(readEvent(p))
    expect(retry.hookType).toBe('deny')

    const fullRange = preReadHandler(makeHookEvent({ toolName: 'Read', toolInput: { file_path: p, offset: 1, limit: 60 }, sessionId: sid }))
    expect(fullRange.hookType).not.toBe('deny')
  })
})
