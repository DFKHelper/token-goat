import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { translateCopilotPayload } from '../src/bridges/copilot_cli.js'
import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { configPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { getFileServedOutputs } from '../src/session.js'
import { getGlobalDb } from '../src/stats.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Provenance: HAND-DERIVED. The paragraph is written for this test. Each repeat of the tail adds about 100 bytes, so the fold nets under the 512-byte default floor at five repeats and clears it at forty.
const SENTENCE = 'The opening sentence of this paragraph states its one point plainly for the reader.'
const TAIL = ' It then restates that point at length, in more words than a scanning reader has any use for.'
const LINES_BEFORE = ['# Notes', '', '## Section', '']
const LINES_AFTER = ['', 'Tail line.', '']

/** A document whose one long paragraph nets about `repeats` tails' worth of bytes when folded. */
function docWith(repeats: number): string {
  return [...LINES_BEFORE, `Lead sentence here. ${SENTENCE}${TAIL.repeat(repeats)}`, ...LINES_AFTER].join('\n')
}

const UNDER_FLOOR = docWith(5)
const OVER_FLOOR = docWith(40)

const numbered = (text: string): string => text.split('\n').map((line, i) => `${i + 1}\t${line}`).join('\n')

// Provenance: HAND-DERIVED. Each row is about 70 bytes and unique, so a five-line overlap nets under the 512-byte floor and a fifty-line overlap clears it.
const rowText = (n: number): string => `Row ${n} holds the text the reader was already handed earlier in this session.`
const rowsFrom = (lo: number, hi: number): string => Array.from({ length: hi - lo + 1 }, (_, i) => rowText(lo + i)).join('\n')

/** Count of stat rows of one kind family. Read through the connection the hooks write to. */
function statRows(likePattern: string): number {
  return (getGlobalDb().prepare('SELECT count(*) c FROM stats WHERE kind LIKE ?').get(likePattern) as { c: number }).c
}

function setFloor(bytes: number): void {
  const cfg = defaultConfig()
  cfg.hints.min_session_hint_savings_bytes = bytes
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })
  saveConfig(cfg)
  invalidateConfigCache()
}

describe('savings floor through the hook: post-read and post-shell', () => {
  let dir: string
  let target: string

  beforeEach(() => {
    clearModuleCaches()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-floor-hook-'))
    target = path.join(dir, 'notes.md')
  })

  afterEach(() => {
    invalidateConfigCache()
    fs.rmSync(configPath(), { force: true })
    closeAllDbs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function readEvent(text: string) {
    return makeHookEvent({
      eventName: 'post_tool_use',
      toolName: 'Read',
      toolInput: { file_path: target },
      sessionId: 'floor-read',
      raw: { cwd: dir, tool_name: 'Read', tool_input: { file_path: target }, tool_response: { content: numbered(text) } },
    })
  }

  function shellEvent(toolName: string, command: string, text: string, sessionId: string) {
    return makeHookEvent({
      eventName: 'post_tool_use',
      toolName,
      toolInput: { command },
      sessionId,
      raw: { cwd: dir, tool_name: toolName, tool_input: { command }, tool_response: { stdout: text, exitCode: 0 } },
    })
  }

  describe('Claude Code Read, a whole-file read of a prose document', () => {
    it('delivers the paragraph whole under the floor, records it as served, and books no fold', () => {
      setFloor(512)
      fs.writeFileSync(target, UNDER_FLOOR)
      const before = statRows('%body_fold%')

      const result = postReadHandler(readEvent(UNDER_FLOOR))

      expect(result.hookType).not.toBe('rewriteOutput')
      expect(getFileServedOutputs(target).length).toBeGreaterThan(0)
      expect(statRows('%body_fold%')).toBe(before)
    })

    it('folds the paragraph over the floor and books the saving exactly once', () => {
      setFloor(512)
      fs.writeFileSync(target, OVER_FLOOR)
      const before = statRows('%body_fold%')

      const result = postReadHandler(readEvent(OVER_FLOOR))

      expect(result.hookType).toBe('rewriteOutput')
      expect(statRows('%body_fold%')).toBe(before + 1)
    })
  })

  // Served-line elision is the shell surface the floor governs (served_lines.ts planServedElisions). A prose fold does not reach a shell `head` here, even at floor 0, so the shell cases use elision.
  describe('Claude Code Bash, a second overlapping sed read of the same file', () => {
    it('delivers the overlap whole under the floor and books no elision', async () => {
      setFloor(512)
      await postBashHandler(shellEvent('Bash', `sed -n '1,30p' ${target}`, rowsFrom(1, 30), 'floor-shell-under'))
      const before = statRows('%served-eli%')

      const out = await postBashHandler(shellEvent('Bash', `sed -n '26,34p' ${target}`, rowsFrom(26, 34), 'floor-shell-under'))

      expect(out.hookType).not.toBe('rewriteOutput')
      expect(statRows('%served-eli%')).toBe(before)
    })

    it('elides the overlap over the floor and books the saving exactly once', async () => {
      setFloor(512)
      await postBashHandler(shellEvent('Bash', `sed -n '1,60p' ${target}`, rowsFrom(1, 60), 'floor-shell-over'))
      const before = statRows('%served-eli%')

      const out = await postBashHandler(shellEvent('Bash', `sed -n '11,70p' ${target}`, rowsFrom(11, 70), 'floor-shell-over'))

      expect(out.hookType).toBe('rewriteOutput')
      expect(statRows('%served-eli%')).toBe(before + 1)
    })
  })

  describe('Copilot CLI shape: the bash tool translated by the bridge', () => {
    // Provenance: FORMAT-DERIVED from copilot_cli.ts: toolResult textResultForLlm is copied into tool_response.
    function copilotShell(command: string, text: string, sessionId: string) {
      const translated = translateCopilotPayload({ event: 'preToolUse', tool_name: 'bash', tool_input: { command } })
      expect(translated.tool_name).toBe('Bash')
      return makeHookEvent({
        eventName: 'post_tool_use',
        toolName: translated.tool_name,
        toolInput: { command },
        sessionId,
        raw: { cwd: dir, tool_name: translated.tool_name, tool_input: { command }, tool_response: text },
      })
    }

    it('delivers the overlap whole under the floor and books no elision', async () => {
      setFloor(512)
      await postBashHandler(copilotShell(`sed -n '1,30p' ${target}`, rowsFrom(1, 30), 'floor-copilot-under'))
      const before = statRows('%served-eli%')

      const out = await postBashHandler(copilotShell(`sed -n '26,34p' ${target}`, rowsFrom(26, 34), 'floor-copilot-under'))

      expect(out.hookType).not.toBe('rewriteOutput')
      expect(statRows('%served-eli%')).toBe(before)
    })

    it('elides the overlap over the floor and books the saving exactly once', async () => {
      setFloor(512)
      await postBashHandler(copilotShell(`sed -n '1,60p' ${target}`, rowsFrom(1, 60), 'floor-copilot-over'))
      const before = statRows('%served-eli%')

      const out = await postBashHandler(copilotShell(`sed -n '11,70p' ${target}`, rowsFrom(11, 70), 'floor-copilot-over'))

      expect(out.hookType).toBe('rewriteOutput')
      expect(statRows('%served-eli%')).toBe(before + 1)
    })
  })
})
