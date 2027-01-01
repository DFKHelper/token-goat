/** Input-key drift telemetry through the shipped bundle: `node dist/token-goat.mjs hook pre_tool_use` with a real stdin payload and the data directory isolated the way this platform resolves it (LOCALAPPDATA on Windows, XDG_DATA_HOME elsewhere; TOKEN_GOAT_HOME alone moves only the session files). No recorder is injected, so this is the production default path that the in-process tests in hook_input_key_drift.test.ts cannot see. Provenance: the argv `hook pre_tool_use` is FORMAT-DERIVED from src/cli.ts::cmdHook and the same spawn in tests/bash_deny_names_a_runnable_target.test.ts; the payload envelope (hook_event_name, session_id, cwd, tool_name, tool_input) is FORMAT-DERIVED from tests/fixtures/claude_code_2_1_281/read_file_missing.json (PROVENANCE.tsv row); `source_file` is a HAND-DERIVED invented stand-in for a future host rename, no key any map in src/hooks_cli.ts knows. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import { makeBundleProject, runBundle, type BundleProject } from './helpers/bundle.js'
import { removeTree } from './helpers/remove_tree.js'

describe('input-key drift row from the built hook', () => {
  let box: BundleProject | undefined

  afterEach(() => {
    if (box !== undefined) removeTree(box.root)
    box = undefined
  })

  it('writes one row to the isolated global.db for a Read whose path key no map knows', () => {
    box = makeBundleProject('tg-keydrift-')
    const env = { ...box.env }
    delete env['TOKEN_GOAT_HARNESS_OVERRIDE']
    const target = path.join(box.project, 'a.txt')
    fs.writeFileSync(target, 'hi\n')
    const payload = { hook_event_name: 'PreToolUse', session_id: 'keydrift-bundle', cwd: box.project, tool_name: 'Read', tool_input: { source_file: target } }

    const res = runBundle(['hook', 'pre_tool_use'], { cwd: box.project, env, input: JSON.stringify(payload), timeout: 60000 })
    expect(res.status).toBe(0)

    const realPath = process.platform === 'win32' ? path.join(env['LOCALAPPDATA'] as string, 'dfk-helper', 'token-goat', 'global.db') : path.join(env['XDG_DATA_HOME'] as string, 'token-goat', 'global.db')
    expect(fs.existsSync(realPath), `no global.db at ${realPath}; hook stderr: ${res.stderr}`).toBe(true)
    const db = new Database(realPath, { readonly: true })
    try {
      const rows = db.prepare('SELECT tool_name, key_name, hits FROM unmapped_input_keys').all()
      expect(rows).toEqual([{ tool_name: 'Read', key_name: 'source_file', hits: 1 }])
    } finally {
      db.close()
    }
  })
})
