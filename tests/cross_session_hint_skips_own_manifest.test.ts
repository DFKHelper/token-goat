// Provenance: HAND-DERIVED. The manifest shape ({ files: [{ rel_path, hit_count }] }) is FORMAT-DERIVED from src/hooks_read_post.ts::writeSessionManifest's caller; the session names are synthetic. The manifest file is named by the writer's session state key, so the reader's own earlier read (for example from before a compaction) is told apart from another agent's by that name, with no stored field added.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { writeSessionManifest } from '../src/compact.js'
import type { HookEvent } from '../src/hook_registry.js'
import { sessionStateKey } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { makeProjectAt } from '../src/project.js'
import { expectHookType } from './helpers/hook-output.js'

const tmpDirs: string[] = []

function makeRepo(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-own-manifest-'))
  tmpDirs.push(tmpDir)
  const repoDir = path.join(tmpDir, 'repo')
  fs.mkdirSync(repoDir)
  fs.writeFileSync(path.join(repoDir, '.git'), '')
  return repoDir
}

function readEvent(repoDir: string, filePath: string, sessionId: string, agentId?: string): HookEvent {
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput: { file_path: filePath }, sessionId, agentId, raw: { cwd: repoDir } }
}

describe('the cross-session read hint', () => {
  const saved = process.env['TOKEN_GOAT_CROSS_SESSION_READ_DEDUP']
  afterEach(() => {
    if (saved === undefined) delete process.env['TOKEN_GOAT_CROSS_SESSION_READ_DEDUP']
    else process.env['TOKEN_GOAT_CROSS_SESSION_READ_DEDUP'] = saved
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  function setup(): { repoDir: string; filePath: string; hash: string } {
    process.env['TOKEN_GOAT_CROSS_SESSION_READ_DEDUP'] = '1'
    const repoDir = makeRepo()
    const filePath = path.join(repoDir, 'notes.txt')
    fs.writeFileSync(filePath, 'a few lines\n'.repeat(10))
    return { repoDir, filePath, hash: makeProjectAt(repoDir).hash }
  }

  it('is not shown when the only earlier read is this same agent\'s own', () => {
    const { repoDir, filePath, hash } = setup()
    const event = readEvent(repoDir, filePath, 'own-session-w273')
    writeSessionManifest(hash, sessionStateKey(event), { files: [{ rel_path: 'notes.txt', hit_count: 1 }] })

    expectHookType(preReadHandler(event), 'pass')
  })

  it('is still shown when another agent of the same session read it', () => {
    const { repoDir, filePath, hash } = setup()
    const event = readEvent(repoDir, filePath, 'own-session-w273')
    writeSessionManifest(hash, sessionStateKey(readEvent(repoDir, filePath, 'own-session-w273', 'sub-agent-w273')), { files: [{ rel_path: 'notes.txt', hit_count: 1 }] })

    const out = preReadHandler(event)
    expectHookType(out, 'context')
    expect(out.hookType === 'context' ? out.context : '').toContain('another agent/session')
  })

  it('is still shown when a different session read it', () => {
    const { repoDir, filePath, hash } = setup()
    writeSessionManifest(hash, 'other-session-w273', { files: [{ rel_path: 'notes.txt', hit_count: 1 }] })

    const out = preReadHandler(readEvent(repoDir, filePath, 'own-session-w273'))
    expectHookType(out, 'context')
    expect(out.hookType === 'context' ? out.context : '').toContain('another agent/session')
  })
})
