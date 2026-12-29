// A path a read rule forbids is never touched by the post read hook: the folder check (a stat) waits until the rules have allowed the path, as the pre hook's does, while an allowed folder still books no read. Provenance: HAND-DERIVED row order and contents; payload shapes FORMAT-DERIVED from tests/read_folder_view_is_no_file_read.test.ts (Claude Code Read `file_path`, Copilot CLI `view` `path`), not captured payloads.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

const state = vi.hoisted(() => ({ denied: false, folderChecks: [] as string[] }))

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-read-post-denied-statted.toml') }
})
vi.mock('../src/read_deny.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, readDenial: (target: string) => (state.denied ? 'read refused: ' + target : null) }
})
// The folder check is the one place the post hook stats the delivered path: the spy records every path it is asked about.
vi.mock('../src/hooks_read_slice.js', async (importOriginal) => {
  const original = await importOriginal<typeof SliceModule>()
  return {
    ...original,
    isFolderView: (normalized: string, onDisk: string) => {
      state.folderChecks.push(onDisk)
      return original.isFolderView(normalized, onDisk)
    },
  }
})

import { normalizePayload } from '../src/hooks_cli.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getSessionFileEntry } from '../src/session.js'
import { normalizePath } from '../src/paths.js'
import type { HookEvent } from '../src/hook_registry.js'
import type * as SliceModule from '../src/hooks_read_slice.js'
import { makeHookEvent } from './helpers/hook-event.js'

type Host = 'claudecode' | 'copilot_cli'

function postEvent(host: Host, target: string, response: string): HookEvent {
  if (host === 'claudecode') {
    return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: target }, sessionId: 'test', raw: { tool_response: response } })
  }
  return buildEvent('post_tool_use', normalizePayload({ tool_name: 'view', tool_input: { path: target }, tool_response: response, session_id: 'test' }, 'copilot_cli'))
}

describe('the post read hook asks the read rules before the folder check', () => {
  let base: string
  let folder: string
  let file: string

  beforeEach(() => {
    clearModuleCaches()
    state.denied = false
    state.folderChecks = []
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-post-denied-'))
    folder = path.join(base, 'dir')
    fs.mkdirSync(folder)
    file = path.join(base, 'secret.txt')
    fs.writeFileSync(file, 'one\ntwo\n')
  })
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true })
  })

  for (const host of ['claudecode', 'copilot_cli'] as const) {
    it(`${host}: a denied path gets no folder check`, () => {
      state.denied = true
      postReadHandler(postEvent(host, file, '     1\tone\n     2\ttwo'))
      postReadHandler(postEvent(host, folder, 'a.txt\n'))
      expect(state.folderChecks).toEqual([])
    })

    it(`${host}: an allowed folder is checked and books no read`, () => {
      postReadHandler(postEvent(host, folder, 'a.txt\n'))
      expect(state.folderChecks.length).toBe(1)
      expect(getSessionFileEntry(normalizePath(folder))).toBeUndefined()
    })
  }
})
