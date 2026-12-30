// A folder handed to a read tool is not a file: its view books no read, so the third view of one folder is never refused as a repeat of a whole file (the listing is what the model came for, and a line range of a folder cannot work), while the third whole read of an unchanged file still is. Provenance: HAND-DERIVED row order and file contents; payload shapes FORMAT-DERIVED from tests/hooks_read.test.ts (normalizePayload for copilot_cli `view`) and the Claude Code Read input (`file_path`), not captured payloads.
import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Redirects configPath() to a per-file temp file so protect_recent_reads can be set to 0 without touching a real config.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

const _testConfigPath = tempConfigPath('tg-folder-view-config-test.toml')

import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'

import { normalizePayload } from '../src/hooks_cli.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getSessionFileEntry, wasFileReadThisSession } from '../src/session.js'
import { normalizePath } from '../src/paths.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from './helpers/delivered_pre_read.js'
import { makeHookEvent } from './helpers/hook-event.js'

type Host = 'claudecode' | 'copilot_cli'

/** The Read tool's numbered lines for `text`, as a host prints them. */
const numbered = (text: string): string => text.split('\n').filter((l, i, all) => !(i === all.length - 1 && l === '')).map((line, i) => `${String(i + 1).padStart(6)}\t${line}`).join('\n')

function viewEvent(host: Host, target: string, phase: 'pre_tool_use' | 'post_tool_use', response?: string): HookEvent {
  if (host === 'claudecode') {
    return makeHookEvent({ eventName: phase, toolName: 'Read', toolInput: { file_path: target }, sessionId: 'test', raw: response === undefined ? {} : { tool_response: response } })
  }
  return buildEvent(phase, normalizePayload({ tool_name: 'view', tool_input: { path: target }, ...(response === undefined ? {} : { tool_response: response }), session_id: 'test' }, 'copilot_cli'))
}

describe('a folder view is no file read', () => {
  let base: string
  let folder: string
  let file: string
  const fileText = Array.from({ length: 40 }, (_, i) => `line ${i + 1} of a small unchanged file`).join('\n') + '\n'
  const listing = 'a.txt\nb.txt\nsub/\n'

  beforeEach(() => {
    clearModuleCaches()
    // The four most recent reads are waved through by default; the repeat refusal is what is under test.
    const cfg = defaultConfig()
    cfg.hints.protect_recent_reads = 0
    saveConfig(cfg)
    base =fs.mkdtempSync(path.join(os.tmpdir(), 'tg-folder-view-'))
    folder = path.join(base, 'dir')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, 'a.txt'), 'a')
    file = path.join(base, 'file.txt')
    fs.writeFileSync(file, fileText)
    // An hour back, so the file's age puts no recent-edit exemption on the repeat.
    const t = (Date.now() - 3_600_000) / 1000
    fs.utimesSync(file, t, t)
  })
  afterEach(() => {
    invalidateConfigCache()
    fs.rmSync(_testConfigPath, { force: true })
    fs.rmSync(base, { recursive: true, force: true })
  })

  for (const host of ['claudecode', 'copilot_cli'] as const) {
    it(`${host}: the third view of one folder is not refused and books no read`, () => {
      const verdicts: string[] = []
      for (let i = 0; i < 3; i++) {
        verdicts.push(preReadHandler(viewEvent(host, folder, 'pre_tool_use')).hookType)
        postReadHandler(viewEvent(host, folder, 'post_tool_use', listing))
      }
      expect(verdicts).toEqual(['pass', 'pass', 'pass'])
      expect(wasFileReadThisSession(normalizePath(folder))).toBe(false)
      expect(getSessionFileEntry(normalizePath(folder))).toBeUndefined()
    })

    it(`${host}: the third whole read of an unchanged file is still refused`, () => {
      const verdicts: string[] = []
      for (let i = 0; i < 3; i++) {
        verdicts.push(preReadHandler(viewEvent(host, file, 'pre_tool_use')).hookType)
        postReadHandler(viewEvent(host, file, 'post_tool_use', numbered(fileText)))
      }
      expect(verdicts[2]).toBe('deny')
    })
  }
})
