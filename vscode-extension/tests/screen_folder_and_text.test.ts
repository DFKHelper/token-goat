/** The git diff comes from the folder of the file on screen, the errors command sends the document on screen, a folder past the batch limit names what it left out, and a blank clipboard counts as none. Provenance: HAND-DERIVED inputs; the `vscode` module only exists inside the editor, so it is replaced by the small surface these paths touch. */
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { analyzeFolderPayload, cannedPromptPayload, compressDiffPayload, compressErrorsPayload, resetDecoderCheckedForTests } from '../src/extension'

const { state, runTokenGoat, runGitDiff } = vi.hoisted(() => ({
  state: { active: undefined as unknown, clipboard: '', folders: [] as { name: string; uri: { fsPath: string } }[] },
  runTokenGoat: vi.fn(),
  runGitDiff: vi.fn(),
}))

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    textDocuments: [],
    get workspaceFolders() { return state.folders },
    getWorkspaceFolder: (uri: { fsPath: string }) => state.folders.find((f) => uri.fsPath.startsWith(f.uri.fsPath)),
    getConfiguration: () => ({ get: <T>(_key: string, fallback: T): T => fallback, update: vi.fn() }),
  },
  window: {
    get activeTextEditor() { return state.active },
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    setStatusBarMessage: vi.fn(),
  },
  env: { clipboard: { readText: async () => state.clipboard } },
  ConfigurationTarget: { Global: 1 },
}))

vi.mock('../src/launcher', () => ({
  runTokenGoat,
  assertSafeArgSegment: vi.fn(),
  runGitDiff,
  resolveNodeExecutable: vi.fn(),
  resolveTokenGoatEntrypoint: vi.fn(),
}))

let sent: string[]
let tmp: string

function editorOn(fsPath: string, text: string, extra: Record<string, unknown> = {}): unknown {
  const document = { uri: { fsPath, scheme: 'file', query: '' }, isUntitled: false, isDirty: false, lineCount: 1, getText: () => text, ...extra }
  return { document, selection: { active: { line: 0 }, isEmpty: true } }
}

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tg-screen-folder-'))
  sent = []
  state.active = undefined
  state.clipboard = ''
  state.folders = [
    { name: 'first', uri: { fsPath: path.join(tmp, 'first') } },
    { name: 'second', uri: { fsPath: path.join(tmp, 'second') } },
  ]
  runGitDiff.mockResolvedValue('diff --git a/x b/x\n+changed line')
  runTokenGoat.mockImplementation(async (args: string[]) => {
    if (args[0] === 'mcp-status') return JSON.stringify({ configured: true, checkedPaths: [] })
    if (args[0] === 'compress-text') {
      sent.push(fs.readFileSync(args[2] as string, 'utf8'))
      return 'compact_bytes: 1\nrecovery: token-goat retrieve abc'
    }
    return ''
  })
})

afterEach(async () => {
  vi.clearAllMocks()
  resetDecoderCheckedForTests()
  await fsp.rm(tmp, { recursive: true, force: true })
})

describe('Send Git Diff', () => {
  it('diffs the folder of the file on screen when a second root folder holds it', async () => {
    state.active = editorOn(path.join(tmp, 'second', 'src', 'a.ts'), 'x')
    const out = await compressDiffPayload()
    expect(runGitDiff.mock.calls[0]?.[0]).toBe(path.join(tmp, 'second'))
    expect(out).toContain('git diff of second against HEAD')
  })

  it('takes the first folder when no editor is open, and when the file on screen is in none', async () => {
    await compressDiffPayload()
    state.active = editorOn(path.join(os.tmpdir(), 'elsewhere-file.ts'), 'x')
    await compressDiffPayload()
    expect(runGitDiff.mock.calls.map((c) => c[0])).toEqual([path.join(tmp, 'first'), path.join(tmp, 'first')])
  })
})

describe('Send Errors', () => {
  it('sends an untitled document as it stands on screen', async () => {
    state.active = editorOn('Untitled-1', 'ERROR boom in the pasted log', { isUntitled: true, isDirty: true, uri: { fsPath: 'Untitled-1', scheme: 'untitled', query: '' } })
    const out = await compressErrorsPayload()
    expect(out).toContain('from untitled document')
    expect(sent[0]).toContain('boom in the pasted log')
  })

  it('sends the text of a git view, not the working copy on disk', async () => {
    const onDisk = path.join(tmp, 'app.log')
    await fsp.writeFile(onDisk, 'ERROR working copy line')
    state.active = editorOn(onDisk, 'ERROR old side from git', { uri: { fsPath: onDisk, scheme: 'git', query: 'ref=HEAD' } })
    await compressErrorsPayload()
    expect(sent[0]).toContain('old side from git')
    expect(sent[0]).not.toContain('working copy line')
  })
})

describe('Analyze Folder', () => {
  it('names how many files past the batch limit were left out', async () => {
    for (let i = 0; i < 25; i++) await fsp.writeFile(path.join(tmp, `t${String(i).padStart(2, '0')}.txt`), `ticket ${i}`)
    const out = await analyzeFolderPayload({ fsPath: tmp } as never)
    expect(out).toContain('These are 20 documents')
    expect(out).toMatch(/5 more text files? .*not sent.*at most 20/)
  })

  it('adds no such sentence when the folder fits', async () => {
    for (let i = 0; i < 20; i++) await fsp.writeFile(path.join(tmp, `t${String(i).padStart(2, '0')}.txt`), `ticket ${i}`)
    const out = await analyzeFolderPayload({ fsPath: tmp } as never)
    expect(out).not.toMatch(/not sent/)
  })
})

describe('the plain-language prompts', () => {
  it('use the open file when the clipboard holds only blank text', async () => {
    state.clipboard = '  \n\t '
    state.active = editorOn(path.join(tmp, 'notes.txt'), 'text of the open file')
    const out = await cannedPromptPayload('summarize')
    expect(sent[0]).toBe('text of the open file')
    expect(out).toContain('(the open file)')
  })

  it('still prefer a clipboard that holds text', async () => {
    state.clipboard = 'copied ticket'
    state.active = editorOn(path.join(tmp, 'notes.txt'), 'text of the open file')
    const out = await cannedPromptPayload('summarize')
    expect(sent[0]).toBe('copied ticket')
    expect(out).toContain('(the clipboard)')
  })
})
