import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildGuidanceBlock, buildGuidanceBody } from '../src/bridges/guidance_block.js'
import { repairInstructionGates } from '../src/cli_doctor_guidance.js'
import { closeAllDbs } from '../src/db.js'
import { installClaudeMd } from '../src/install.js'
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

// Probe: asks this platform whether a symlink can be made; the symlink row is skipped where it cannot.
const SYMLINKS_WORK = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-symlink-probe-'))
  try {
    const target = path.join(probe, 'target.md')
    fs.writeFileSync(target, '')
    fs.symlinkSync(target, path.join(probe, 'link.md'))
    return true
  } catch {
    return false
  } finally {
    fs.rmSync(probe, { recursive: true, force: true })
  }
})()

describe('gate text when CLAUDE.md and AGENTS.md are one file, and when an old block is installed', () => {
  let dir: string

  beforeEach(() => {
    clearModuleCaches()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shared-gate-'))
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeAllDbs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // Provenance: HAND-DERIVED. The shared-file rows link the two names with fs.linkSync or fs.symlinkSync; the assertions read the file the gate writer left on disk.
  it('an install of a CLAUDE.md hard-linked to AGENTS.md writes the full text', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Notes\n')
    fs.linkSync(path.join(dir, 'AGENTS.md'), path.join(dir, 'CLAUDE.md'))
    installClaudeMd('project')
    expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain(SIZE_CHECK_BULLET)
  })

  it('a doctor repair of a CLAUDE.md hard-linked to AGENTS.md writes the full text', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Notes\n')
    fs.linkSync(path.join(dir, 'AGENTS.md'), path.join(dir, 'CLAUDE.md'))
    repairInstructionGates(dir)
    expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain(SIZE_CHECK_BULLET)
  })

  it.skipIf(!SYMLINKS_WORK)('an install of a CLAUDE.md symlinked to AGENTS.md writes the full text (skipped where symlinks cannot be made)', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Notes\n')
    fs.symlinkSync(path.join(dir, 'AGENTS.md'), path.join(dir, 'CLAUDE.md'))
    installClaudeMd('project')
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toContain(SIZE_CHECK_BULLET)
  })

  it('a CLAUDE.md that is its own file keeps the bounded text and leaves AGENTS.md alone', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Notes\n')
    installClaudeMd('project')
    expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).not.toContain(SIZE_CHECK_BULLET)
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toBe('# Notes\n')
  })

  // Provenance: FORMAT-DERIVED. The two old lines are copied from src/bridges/guidance_block.ts at 9fb231ad1^ (git show), the text the gate carried before the size check was dropped.
  it('an install replaces an old installed block in place and keeps the text outside its markers', () => {
    const oldBlock = [
      '<!-- token-goat-begin -->',
      '## token-goat',
      'Exemptions (gate passes, read directly): file under ~200 lines (`tokens <file>`) and need all of it; unindexed (new/untracked); opaque binary (not image); target has no symbol handle.',
      '- checking file size/lines before reading -> `tokens <file>`',
      '<!-- token-goat-end -->',
    ].join('\n')
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), `# My notes\n\n${oldBlock}\n\nkeep me\n`)
    installClaudeMd('project')
    const text = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')
    expect(text).not.toContain(SIZE_CHECK_BULLET)
    expect(text).toContain('file under ~200 lines and need all of it; unindexed')
    expect(text.startsWith('# My notes\n\n<!-- token-goat-begin -->')).toBe(true)
    expect(text.endsWith('<!-- token-goat-end -->\n\nkeep me\n')).toBe(true)
  })
})
