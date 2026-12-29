// Provenance: tool_input key names are FORMAT-DERIVED from src/hooks_cli.ts (VS Code replace_string_in_file / multi_replace_string_in_file mapped to Edit / MultiEdit; Copilot CLI edit's path/old_str/new_str) and the empty tool_response is the symptom named in the task brief; file contents are HAND-DERIVED.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import type * as ProjectModule from '../src/project.js'
import type { HookEvent } from '../src/hook_registry.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-landed-'))
const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-landed-work-'))

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR, configPath: () => path.join(DATA_DIR, 'config.toml') }
})
// The files live under the OS temp dir, which the hook never queues; the queue row needs them to count as project files.
vi.mock('../src/project.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectModule>()
  return { ...actual, isUnderSystemTemp: () => false }
})

const { postEditHandler } = await import('../src/hooks_edit.js')
const { getDirtyPaths, clearDirtyQueue } = await import('../src/hooks_index.js')
const { normalizePath } = await import('../src/paths.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { sessionStateKey } = await import('../src/hook_registry.js')
const { store: snapshotStore } = await import('../src/snapshots.js')
const session = await import('../src/session.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')

let counter = 0
function makeFile(text: string | null): string {
  const file = path.join(WORK_DIR, `f${counter++}.ts`)
  if (text !== null) fs.writeFileSync(file, text)
  return file
}

function event(toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown): HookEvent {
  const raw: Record<string, unknown> = {}
  if (toolResponse !== undefined) raw['tool_response'] = toolResponse
  return makeHookEvent({ eventName: 'post_tool_use', toolName, toolInput, sessionId: 'landed', raw })
}

/** VS Code replace_string_in_file after the hook's key mapping (hooks_cli.ts), with the empty response a failed call leaves. */
function vscodeEdit(file: string, oldString: string, newString: string, response: unknown = ''): HookEvent {
  return event('Edit', { file_path: file, old_string: oldString, new_string: newString }, response)
}

function vscodeMulti(pairs: [string, string, string][]): HookEvent {
  const replacements = pairs.map(([filePath, oldString, newString]) => ({ filePath, oldString, newString }))
  return event('MultiEdit', { replacements, file_paths: pairs.map((p) => p[0]), file_path: pairs[0]![0] }, '')
}

function remember(ev: HookEvent, file: string, text: string): void {
  snapshotStore(sessionStateKey(ev), normalizePath(file), Buffer.from(text))
}

function booked(file: string): boolean {
  return session.getSessionFiles().get(normalizePath(file))?.wasEdited === true
}

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
})

afterAll(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  fs.rmSync(WORK_DIR, { recursive: true, force: true })
})

describe('an edit with an empty response books the file only when something landed', () => {
  it('books nothing for a replacement whose old string is still in an unchanged file', () => {
    const text = 'const a = 1\nconst b = 2\n'
    const file = makeFile(text)
    const ev = vscodeEdit(file, 'const a = 1', 'const a = 5')
    remember(ev, file, text)
    postEditHandler(ev)
    expect(booked(file)).toBe(false)
  })

  it('books nothing for a replacement whose old string is missing from a file equal to the last recorded one', () => {
    const text = 'const a = 1\n'
    const file = makeFile(text)
    const ev = vscodeEdit(file, 'const zzz = 1', 'const zzz = 5')
    remember(ev, file, text)
    postEditHandler(ev)
    expect(booked(file)).toBe(false)
  })

  it('books nothing for an old string that matches twice', () => {
    const text = 'x = 1\nx = 1\n'
    const file = makeFile(text)
    postEditHandler(vscodeEdit(file, 'x = 1', 'x = 2'))
    expect(booked(file)).toBe(false)
  })

  it('books nothing for a multi-replace in which no edit landed', () => {
    const text = 'one\ntwo\n'
    const file = makeFile(text)
    postEditHandler(vscodeMulti([[file, 'one', 'uno'], [file, 'two', 'dos']]))
    expect(booked(file)).toBe(false)
  })

  it('leaves the Copilot CLI spelling (path, old_str, new_str) as it was: getFilePaths does not read `path`, so no host-side booking happens', () => {
    const file = makeFile('alpha\n')
    postEditHandler(event('Edit', { path: file, old_str: 'alpha', new_str: 'beta' }, ''))
    expect(booked(file)).toBe(false)
  })

  it('still queues the file for reindexing when it books nothing', () => {
    const file = makeFile('alpha\n')
    postEditHandler(vscodeEdit(file, 'alpha', 'beta'))
    expect(booked(file)).toBe(false)
    expect(getDirtyPaths()).toEqual([normalizePath(file)])
  })

  it('books a landed replacement', () => {
    const file = makeFile('const a = 5\n')
    postEditHandler(vscodeEdit(file, 'const a = 1', 'const a = 5'))
    expect(booked(file)).toBe(true)
  })

  it('books a landed replacement that a formatter then changed', () => {
    const before = 'const a = 1\n'
    const file = makeFile('const a = 5;\n')
    const ev = vscodeEdit(file, 'const a = 1', 'const a  =  5')
    remember(ev, file, before)
    postEditHandler(ev)
    expect(booked(file)).toBe(true)
  })

  it('books a landed deletion', () => {
    const file = makeFile('keep\n')
    postEditHandler(vscodeEdit(file, 'drop\n', ''))
    expect(booked(file)).toBe(true)
  })

  it('books nothing for a deletion whose old string is still there', () => {
    const file = makeFile('keep\ndrop\n')
    postEditHandler(vscodeEdit(file, 'drop\n', ''))
    expect(booked(file)).toBe(false)
  })

  it('books a landed replacement whose new string contains the old one', () => {
    const file = makeFile('call(a, b)\n')
    postEditHandler(vscodeEdit(file, 'call(a', 'call(a, b'))
    expect(booked(file)).toBe(true)
  })

  it('books a landed replacement whose new string holds the old one when a formatter then reformatted the file', () => {
    const file = makeFile('foo(a, b)\n')
    const ev = vscodeEdit(file, 'foo', 'foo(a,b)')
    remember(ev, file, 'foo\n')
    postEditHandler(ev)
    expect(booked(file)).toBe(true)
  })

  it('books nothing for a failed replacement whose new string holds the old one on a file equal to the recorded one', () => {
    const file = makeFile('foo\n')
    const ev = vscodeEdit(file, 'foo', 'foo(a,b)')
    remember(ev, file, 'foo\n')
    postEditHandler(ev)
    expect(booked(file)).toBe(false)
  })

  it('books nothing when the file changed since the record, still holds the old string and the new string lacks it', () => {
    const file = makeFile('foo bar\nextra\n')
    const ev = vscodeEdit(file, 'foo', 'baz')
    remember(ev, file, 'foo bar\n')
    postEditHandler(ev)
    expect(booked(file)).toBe(false)
  })

  it('books a created file (empty old string)', () => {
    const file = makeFile('brand new\n')
    postEditHandler(vscodeEdit(file, '', 'brand new\n'))
    expect(booked(file)).toBe(true)
  })

  it('books a multi-replace in which one edit landed', () => {
    const file = makeFile('uno\ntwo\n')
    postEditHandler(vscodeMulti([[file, 'one', 'uno'], [file, 'two', 'dos']]))
    expect(booked(file)).toBe(true)
  })

  it('books a file that cannot be read', () => {
    const file = makeFile(null)
    postEditHandler(vscodeEdit(file, 'a', 'b'))
    expect(booked(file)).toBe(true)
  })

  it('books when the file differs from the last recorded state and holds neither string', () => {
    const file = makeFile('something else entirely\n')
    const ev = vscodeEdit(file, 'old text', 'new text')
    remember(ev, file, 'earlier content\n')
    postEditHandler(ev)
    expect(booked(file)).toBe(true)
  })

  it('books when the file holds neither string and nothing was recorded', () => {
    const file = makeFile('something else entirely\n')
    postEditHandler(vscodeEdit(file, 'old text', 'new text'))
    expect(booked(file)).toBe(true)
  })

  it('books a Claude Code edit with its normal response without looking at the file', () => {
    const file = makeFile('const a = 1\n')
    const response = { filePath: file, oldString: 'const a = 1', newString: 'const a = 5', structuredPatch: [], userModified: false }
    postEditHandler(event('Edit', { file_path: file, old_string: 'const a = 1', new_string: 'const a = 5' }, response))
    expect(booked(file)).toBe(true)
  })

  it('books an edit with a text response that states success', () => {
    const file = makeFile('const a = 1\n')
    postEditHandler(vscodeEdit(file, 'const a = 1', 'const a = 5', 'The file has been updated.'))
    expect(booked(file)).toBe(true)
  })

  it('books an edit whose payload names no strings', () => {
    const file = makeFile('const a = 1\n')
    postEditHandler(event('Edit', { file_path: file }, ''))
    expect(booked(file)).toBe(true)
  })
})
