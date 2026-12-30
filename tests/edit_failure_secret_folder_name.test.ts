/** A failed Edit prints no text of the AWS CLI's `config` when the working folder is the `.aws` folder itself, where the name shown to the model is just `config`. The secret-name rule needs the folder to know `config` is a credential store, so the decision is taken on the whole path, not on the shown name; an ordinary `config` file in any other folder still gets the on-disk text. Provenance: the Claude Code error wordings and payload keys are FORMAT-DERIVED from tests/fixtures/claude_code_2_1_281/edit_multiple_matches.json (row in PROVENANCE.tsv); the `.aws/config` rule is the one isSecretFileName states in src/secret_file_names.ts; the value is invented and sits under a key name no secret pattern matches, so only the file-name rule can hide it. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { diagnoseEditFailure, loadNearMiss } from '../src/hooks_tool_failure.js'

const MULTIPLE = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'claude_code_2_1_281', 'edit_multiple_matches.json'), 'utf8')) as Record<string, unknown>
const ERROR = MULTIPLE['error'] as string
const VALUE = 'plumtreeforty'
const BODY = `[default]\nregion=us-east-1\nnote=${VALUE}\n[other]\nnote=${VALUE}\nz=1\n`

const dir = mkdtempSync(join(tmpdir(), 'tg-secret-folder-'))
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }))
afterEach(() => vi.restoreAllMocks())
beforeAll(loadNearMiss)

function fileIn(folderName: string): { folder: string; path: string } {
  const folder = join(dir, `${Math.random().toString(36).slice(2)}`, folderName)
  mkdirSync(folder, { recursive: true })
  const path = join(folder, 'config')
  writeFileSync(path, BODY, 'utf8')
  return { folder, path }
}

function editFrom(folder: string, path: string): string {
  vi.spyOn(process, 'cwd').mockReturnValue(folder)
  const toolInput = { ...(MULTIPLE['tool_input'] as Record<string, unknown>), file_path: path, old_string: `note=${VALUE}` }
  const event: HookEvent = { eventName: 'post_tool_use_failure', toolName: 'Edit', toolInput, sessionId: 'secret-folder', agentId: undefined, raw: { session_id: 'secret-folder', tool_name: 'Edit', tool_input: toolInput } }
  return diagnoseEditFailure(event, ERROR) ?? ''
}

describe('the secret-name rule sees the folder of a file shown by its bare name', () => {
  it('prints none of .aws/config when the working folder is .aws, and still names the file as config', () => {
    const { folder, path } = fileIn('.aws')
    const out = editFrom(folder, path)
    expect(out, 'the advice must still name the file by the name it is shown under').toContain('matched 2 times in config')
    expect(out).not.toContain('untrusted-file-content')
    expect(out).not.toContain(VALUE)
    expect(out).not.toContain('z=1')
  })

  it('prints none of .aws/config when the working folder is above it', () => {
    const { folder, path } = fileIn('.aws')
    const out = editFrom(join(folder, '..'), path)
    expect(out).toContain('matched 2 times in .aws/config')
    expect(out).not.toContain('untrusted-file-content')
    expect(out).not.toContain(VALUE)
  })

  it('still prints the text of an ordinary config file when the working folder is its own folder', () => {
    const { folder, path } = fileIn('app')
    const out = editFrom(folder, path)
    expect(out).toContain('matched 2 times in config')
    expect(out).toContain('untrusted-file-content')
    expect(out).toContain('z=1')
  })

  it('names the file by its short name when the working folder is spelled through a link', () => {
    const { folder, path } = fileIn('app')
    const link = `${folder}-link`
    symlinkSync(folder, link, 'junction')
    expect(editFrom(link, path)).toContain('matched 2 times in config')
    expect(editFrom(folder, join(link, 'config'))).toContain('matched 2 times in config')
  })
})
