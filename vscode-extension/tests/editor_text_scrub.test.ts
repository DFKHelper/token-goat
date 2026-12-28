/** What the editor extension sends is the text the editor shows, decoded by its byte-order mark, scrubbed and fenced on every path. Provenance: HAND-DERIVED inputs; the `vscode` module only exists inside the editor, so it is replaced here by the small surface these builders touch. */
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { analyzeFolderPayload, compressErrorsPayload, compressFilePayload, compressSymbolPayload, resetDecoderCheckedForTests, scrubPii, zipListPayload } from '../src/extension'
import { stubStoredTextTool } from './stored_text_tool'

interface FakeDoc {
  uri: { fsPath: string; scheme?: string; query?: string }
  isUntitled: boolean
  isDirty?: boolean
  lineCount: number
  getText: (range?: { start: { line: number }; end: { line: number } }) => string
}

const { state, runTokenGoat } = vi.hoisted(() => ({
  state: { active: undefined as unknown, docs: [] as unknown[] },
  runTokenGoat: vi.fn(),
}))

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    get textDocuments() {
      return state.docs
    },
    getConfiguration: () => ({ get: <T>(_key: string, fallback: T): T => fallback, update: vi.fn() }),
    getWorkspaceFolder: () => ({ uri: { fsPath: path.resolve('/ws') } }),
  },
  window: {
    get activeTextEditor() {
      return state.active
    },
    showWarningMessage: vi.fn().mockResolvedValue('Not now'),
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    setStatusBarMessage: vi.fn(),
  },
  Range: class {
    start: { line: number }
    end: { line: number }
    constructor(startLine: number, _startChar: number, endLine: number, _endChar: number) {
      this.start = { line: startLine }
      this.end = { line: endLine }
    }
  },
  ConfigurationTarget: { Global: 1 },
}))

vi.mock('../src/launcher', () => ({
  runTokenGoat,
  assertSafeArgSegment: vi.fn(),
  runGitDiff: vi.fn(),
  resolveNodeExecutable: vi.fn(),
  resolveTokenGoatEntrypoint: vi.fn(),
}))

let tmp: string

function doc(fsPath: string, lines: string[], extra: Partial<FakeDoc> = {}): FakeDoc {
  return {
    uri: { fsPath },
    isUntitled: false,
    lineCount: lines.length,
    getText: (range) => (range ? lines.slice(range.start.line, range.end.line).join('\n') : lines.join('\n')),
    ...extra,
  }
}

function editorOn(d: FakeDoc, line: number): unknown {
  return { document: d, selection: { active: { line }, isEmpty: true } }
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-editor-text-'))
  state.active = undefined
  state.docs = []
  stubStoredTextTool(runTokenGoat, { decoder: false })
})

afterEach(async () => {
  vi.clearAllMocks()
  resetDecoderCheckedForTests()
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('unsaved edits', () => {
  it('Send Symbol sends the text on screen when the document has unsaved edits, and never asks the index about the saved copy', async () => {
    state.active = editorOn(doc(path.resolve('/ws/a.ts'), ['unsaved-one', 'unsaved-two', 'unsaved-three'], { isDirty: true }), 1)
    stubStoredTextTool(runTokenGoat, {
      decoder: false,
      extra: (args) => (args[0] === 'scope' ? 'savedName\tfunction\ta.ts:1-3' : args[0] === 'read' ? 'SAVED-BODY' : undefined),
    })
    const out = await compressSymbolPayload()
    expect(out).toContain('unsaved-two')
    expect(out).not.toContain('SAVED-BODY')
    expect(runTokenGoat.mock.calls.some((c) => c[0][0] === 'scope')).toBe(false)
  })

  it('Send Errors sends the text on screen, not the saved copy, for the active document and for a named background one', async () => {
    const onDisk = path.join(tmp, 'app.log')
    await fs.writeFile(onDisk, 'ERROR saved-copy-line')
    state.active = editorOn(doc(onDisk, ['ERROR unsaved-screen-line'], { isDirty: true }), 0)
    const active = await compressErrorsPayload(undefined)
    expect(active).toContain('unsaved-screen-line')
    expect(active).not.toContain('saved-copy-line')
    state.active = undefined
    state.docs = [doc(onDisk, ['ERROR unsaved-background-line'], { isDirty: true })]
    const named = await compressErrorsPayload({ fsPath: onDisk } as never)
    expect(named).toContain('unsaved-background-line')
    expect(named).not.toContain('saved-copy-line')
  })

  it('Send File compares the whole address, so the old side of a comparison view is not sent as the working file', async () => {
    const onDisk = path.join(tmp, 'cmp.txt')
    await fs.writeFile(onDisk, 'working copy on disk')
    state.docs = [doc(onDisk, ['old side from git'], { uri: { fsPath: onDisk, scheme: 'git', query: 'ref=HEAD' } })]
    const out = await compressFilePayload({ fsPath: onDisk, scheme: 'file', query: '' } as never)
    expect(out).toContain('working copy on disk')
    expect(out).not.toContain('old side from git')
  })
})

describe('a log decoded by its byte-order mark is scrubbed', () => {
  const LINE = 'ERROR delivery failed for bob@example.com today\n'
  const utf16be = (text: string): Buffer => {
    const le = Buffer.from(text, 'utf16le')
    for (let i = 0; i + 1 < le.length; i += 2) {
      const a = le[i] as number
      le[i] = le[i + 1] as number
      le[i + 1] = a
    }
    return le
  }
  const ENCODINGS: Array<[string, Buffer]> = [
    ['UTF-16 little endian', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(LINE, 'utf16le')])],
    ['UTF-16 big endian', Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(LINE)])],
    ['UTF-8 with a mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(LINE, 'utf8')])],
  ]

  it.each(ENCODINGS)('%s: no builder lets the address through', async (_name, bytes) => {
    const file = path.join(tmp, 'service.log')
    await fs.writeFile(file, bytes)
    const outputs = [await compressErrorsPayload({ fsPath: file } as never), await compressFilePayload({ fsPath: file } as never), await analyzeFolderPayload({ fsPath: tmp } as never)]
    for (const out of outputs) {
      expect(out).toContain('delivery failed')
      expect(out).not.toContain('bob@example.com')
      expect(out).toContain('[email removed]')
    }
  })
})

describe('phone numbers', () => {
  it.each(['(555)123-4567', '+15551234567', 'call +15551234567 now', 'call (555)123-4567.'])('removes %s', (text) => {
    const out = scrubPii(text)
    expect(out.text).toContain('[phone removed]')
    expect(out.text).not.toMatch(/555/)
  })

  it.each([
    ['a version number', 'release 10.20.30 of the tool'],
    ['a commit hash', 'commit 9fceb02d0ae598e95dc970b74767f19372d61af8'],
    ['a timestamp in milliseconds', 'at 1700000000000 ms'],
    ['a port and address pair', 'listening on 192.168.100.200:8080'],
    ['a long plain id', 'order 20250101123456789012345'],
  ])('keeps %s', (_name, text) => {
    expect(scrubPii(text).text).not.toContain('[phone removed]')
  })
})

describe('the archive listing', () => {
  it('is scrubbed and fenced like every other payload', async () => {
    stubStoredTextTool(runTokenGoat, { decoder: false, extra: (args) => (args[0] === 'zip-list' ? 'docs/contact-bob@example.com.txt\n' : undefined) })
    const out = await zipListPayload({ fsPath: path.join(tmp, 'a.zip') } as never)
    expect(out).not.toContain('bob@example.com')
    expect(out).toContain('[email removed]')
    expect(out).toContain('```')
  })
})

/** The names of the functions ending in `Payload` whose body neither calls compressText nor hands over to another Payload builder. */
function unscrubbedBuilders(source: string): string[] {
  const sf = ts.createSourceFile('extension.ts', source, ts.ScriptTarget.Latest, true)
  const bad: string[] = []
  const visit = (node: ts.Node): void => {
    let name: string | undefined
    let body: ts.Node | undefined
    if (ts.isFunctionDeclaration(node) && node.name) {
      name = node.name.text
      body = node.body
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      name = node.name.text
      body = node.initializer.body
    }
    // fencePayload is the fencing step compressText runs after scrubbing, not a builder.
    if (name !== undefined && body !== undefined && name.endsWith('Payload') && name !== 'fencePayload') {
      let reaches = false
      const scan = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && (n.text === 'compressText' || (n.text.endsWith('Payload') && n.text !== name))) reaches = true
        ts.forEachChild(n, scan)
      }
      scan(body)
      if (!reaches) bad.push(name)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return bad
}

describe('every payload builder reaches the scrubber', () => {
  it('names a builder that skips it', async () => {
    const source = await fs.readFile(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8')
    expect(source).toContain('compressText')
    expect(unscrubbedBuilders(source)).toEqual([])
  })

  it('catches a planted builder that sends text without compressText, in each declaration form', () => {
    expect(unscrubbedBuilders('async function leakPayload() { return await run(["x"]) }')).toEqual(['leakPayload'])
    expect(unscrubbedBuilders('const leakPayload = async () => run(["x"])')).toEqual(['leakPayload'])
    expect(unscrubbedBuilders('async function okPayload() { return compressText("x", ".txt") }\nasync function viaPayload() { return okPayload() }')).toEqual([])
  })
})
