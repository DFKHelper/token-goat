/** Where the project notes sit in the compaction manifest depends on whether the host's next session start sends them again. Claude Code runs SessionStart after a compaction (its payload `source` is `compact`) and that hook carries the notes, so the manifest puts them after the read rows and the reads are no longer dropped to make room for notes. Copilot CLI, Codex CLI and VS Code send no session start after a compaction, so there the manifest is the only carrier of the notes and they keep their place ahead of the reads. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildManifest, buildRecoveryManifest } from '../src/manifest.js'
import { findProject } from '../src/project.js'
import { setEntry } from '../src/project_memory.js'
import { clearModuleCaches } from '../src/reset.js'
import { importSessionState, recordFileEdit, recordFileRead } from '../src/session.js'
import { saveSessionState } from '../src/session_store.js'

// Provenance: FORMAT-DERIVED. Claude Code's SessionStart `source` values include `compact` (tests/fixtures/harness_hook_payloads.ts, CC_DOC; src/hooks_session_start.ts reads it); Copilot CLI's are `startup`, `resume` and `new` (schemas/copilot_cli.hooks.json, SessionStartHookInput, version 1.0.80); Codex CLI's SessionStart is unwired (src/bridges_status.ts). HAND-DERIVED sizes: three notes of about 330 characters take about 1,000 of the 1,600-character default cap.
let projectDir: string
let seq = 0

function setHarness(name: string): void {
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = name
  clearModuleCaches()
}

function session(): string {
  seq += 1
  const sid = `notes-order-${seq}`
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  recordFileEdit('/proj/src/edited.ts')
  for (let i = 0; i < 12; i += 1) recordFileRead(`/proj/src/read-file-number-${i}.ts`)
  saveSessionState(sid)
  return sid
}

beforeEach(() => {
  clearModuleCaches()
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-order-'))
  fs.writeFileSync(path.join(projectDir, 'package.json'), '{}')
  const hash = findProject(projectDir)!.hash
  for (const key of ['alpha', 'beta', 'gamma']) setEntry(hash, key, `${key} `.repeat(55).trim())
})

afterEach(() => {
  delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  clearModuleCaches()
  fs.rmSync(projectDir, { recursive: true, force: true })
})

describe('on Claude Code, whose session start sends the notes again', () => {
  it('puts the notes after the read rows and keeps the read rows', () => {
    setHarness('claudecode')
    const manifest = buildManifest(session(), projectDir)
    const reads = manifest.indexOf('### Read files')
    expect(reads, 'the read rows must not be dropped for the notes').toBeGreaterThan(-1)
    const notes = manifest.indexOf('### Project notes')
    expect(notes).toBeGreaterThan(reads)
    expect(manifest.indexOf('/proj/src/edited.ts')).toBeLessThan(reads)
  })
})

for (const host of ['copilot_cli', 'codex', 'vscode']) {
  describe(`on ${host}, whose session start does not follow a compaction`, () => {
    it('keeps the notes ahead of the read rows', () => {
      setHarness(host)
      const manifest = buildRecoveryManifest(session(), projectDir)
      const notes = manifest.indexOf('### Project notes')
      expect(notes).toBeGreaterThan(-1)
      const reads = manifest.indexOf('### Read files')
      expect(reads === -1 || notes < reads).toBe(true)
      expect(manifest.indexOf('/proj/src/edited.ts')).toBeLessThan(notes)
    })
  })
}
