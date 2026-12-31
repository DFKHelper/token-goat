import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildGuidanceBlock, buildGuidanceBody } from '../src/bridges/guidance_block.js'
import { closeAllDbs } from '../src/db.js'
import { preReadHandler } from './helpers/delivered_pre_read.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const SIZE_CHECK_EXEMPTION = 'file under ~200 lines (`tokens <file>`) and need all of it'
const SIZE_CHECK_BULLET = '- checking file size/lines before reading -> `tokens <file>`'
const CLAUDE_CLAUSE = "Claude Code's own Read, Grep, and Glob preference rules"

describe('guidance body: size-check advice when the host bounds a first whole read', () => {
  // Provenance: FORMAT-DERIVED. The exemption line and bullet are the gate text in src/bridges/guidance_block.ts; the flag is the option added for the hook that denies a first whole read.
  it('keeps the size check and its bullet by default', () => {
    const body = buildGuidanceBody(CLAUDE_CLAUSE)
    expect(body).toContain(SIZE_CHECK_EXEMPTION)
    expect(body).toContain(SIZE_CHECK_BULLET)
  })

  it('drops the size check from the exemption line and the bullet, and keeps the rest of the gate', () => {
    const body = buildGuidanceBody(CLAUDE_CLAUSE, { hostBoundsFirstRead: true })
    expect(body).toContain('file under ~200 lines and need all of it; unindexed (new/untracked)')
    expect(body).not.toContain(SIZE_CHECK_EXEMPTION)
    expect(body).not.toContain(SIZE_CHECK_BULLET)
    expect(body).toContain('- not knowing which command answers a question')
    expect(body).toContain('`tokens <file>`, `outline <file>`')
  })

  it('takes the flag through the block builder for a harness that sets it', () => {
    const block = buildGuidanceBlock({
      beginMarker: '<!-- token-goat-begin -->',
      endMarker: '<!-- token-goat-end -->',
      fallbackToolClause: CLAUDE_CLAUSE,
      hostBoundsFirstRead: true,
    })
    expect(block).not.toContain(SIZE_CHECK_BULLET)
    expect(block.startsWith('<!-- token-goat-begin -->')).toBe(true)
  })

  it('leaves a harness that does not set the flag unchanged', () => {
    const block = buildGuidanceBlock({
      beginMarker: '<!-- token-goat-begin -->',
      endMarker: '<!-- token-goat-end -->',
      fallbackToolClause: "Codex's native `exec`, `apply_patch`, and `view_image` tools",
    })
    expect(block).toContain(SIZE_CHECK_BULLET)
    expect(block).toContain(SIZE_CHECK_EXEMPTION)
  })
})

describe('first whole read on the Claude Code payload: what the hook does at each size', () => {
  let dir: string
  let target: string

  // Provenance: HAND-DERIVED. 300_000 and 600_000 bytes sit either side of the 512,000-byte first-read deny threshold; the assertions read the hook's own decision, not a copy of its arithmetic.
  function writeOfSize(bytes: number): void {
    const line = 'export const value = 1; // padding line for a first whole read size fixture\n'
    fs.writeFileSync(target, line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes))
  }

  function readEvent() {
    return makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: { file_path: target } })
  }

  beforeEach(() => {
    clearModuleCaches()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-first-read-bound-'))
    target = path.join(dir, 'large.ts')
  })

  afterEach(() => {
    closeAllDbs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('a 300 KB first whole read draws a hint and is not denied', () => {
    writeOfSize(300_000)
    const result = preReadHandler(readEvent())
    expect(result.hookType).not.toBe('deny')
  })

  it('a 600 KB first whole read is denied and the refusal names an outline', () => {
    writeOfSize(600_000)
    const result = preReadHandler(readEvent())
    expect(result.hookType).toBe('deny')
    expect(JSON.stringify(result)).toContain('outline')
  })
})
