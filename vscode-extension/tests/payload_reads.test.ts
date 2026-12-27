/** What the editor extension sends and reads: the text on screen rather than the saved copy, the document taken at the start of a command, and no read of a file past the size limit. Provenance: HAND-DERIVED inputs; the `vscode` module only exists inside an extension host, so it is faked as in pii_scrub_and_fencing.test.ts, with the fakes holding just the members the payload functions touch. */
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { analyzeFolderPayload, compressErrorsPayload, compressFilePayload, compressSymbolPayload, resetDecoderCheckedForTests } from '../src/extension'

interface FakeDoc {
  uri: { fsPath: string }
  isUntitled: boolean
  lineCount: number
  getText: (range?: { start: { line: number }; end: { line: number } }) => string
}

const { state, showWarningMessage, runTokenGoat } = vi.hoisted(() => ({
  state: { active: undefined as unknown, docs: [] as unknown[] },
  showWarningMessage: vi.fn(),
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
    showWarningMessage,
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

const LIMIT = 16 * 1024 * 1024
let tmp: string

function doc(fsPath: string, lines: string[]): FakeDoc {
  return {
    uri: { fsPath },
    isUntitled: false,
    lineCount: lines.length,
    getText: (range) => (range ? lines.slice(range.start.line, range.end.line).join('\n') : lines.join('\n')),
  }
}

function editorOn(d: FakeDoc, line: number): unknown {
  return { document: d, selection: { active: { line }, isEmpty: true } }
}

async function sparse(file: string, size: number): Promise<void> {
  const handle = await fs.open(file, 'w')
  try {
    await handle.truncate(size)
  } finally {
    await handle.close()
  }
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-payload-reads-'))
  state.active = undefined
  state.docs = []
  runTokenGoat.mockImplementation(async () => JSON.stringify({ configured: false, checkedPaths: [] }))
  showWarningMessage.mockResolvedValue('Not now')
})

afterEach(async () => {
  vi.clearAllMocks()
  resetDecoderCheckedForTests()
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('Send Symbol after a failed lookup', () => {
  it('sends the document that was active when the command started, not the one active when the lookup failed', async () => {
    const a = doc(path.resolve('/ws/a.ts'), ['alpha-one', 'alpha-two', 'alpha-three'])
    const b = doc(path.resolve('/ws/b.ts'), ['bravo-one', 'bravo-two', 'bravo-three'])
    state.active = editorOn(a, 1)
    runTokenGoat.mockImplementation(async (args: string[]) => {
      if (args[0] === 'scope') {
        state.active = editorOn(b, 1)
        throw new Error('project is not indexed')
      }
      return JSON.stringify({ configured: false, checkedPaths: [] })
    })
    const out = await compressSymbolPayload()
    expect(out).toContain('alpha-two')
    expect(out).toContain('a.ts')
    expect(out).not.toContain('bravo')
  })
})

describe('/file and Send File', () => {
  it('sends the open document as it stands, unsaved edits included, when no file is named', async () => {
    const onDisk = path.join(tmp, 'notes.txt')
    await fs.writeFile(onDisk, 'saved copy on disk')
    state.active = editorOn(doc(onDisk, ['unsaved edit on screen']), 0)
    const out = await compressFilePayload(undefined)
    expect(out).toContain('unsaved edit on screen')
    expect(out).not.toContain('saved copy on disk')
  })

  it('sends the text of a named file that is open in a background editor', async () => {
    const onDisk = path.join(tmp, 'other.txt')
    await fs.writeFile(onDisk, 'saved copy on disk')
    state.active = editorOn(doc(path.join(tmp, 'active.txt'), ['the active one']), 0)
    state.docs = [doc(onDisk, ['unsaved edit in a background tab'])]
    const out = await compressFilePayload({ fsPath: onDisk } as never)
    expect(out).toContain('unsaved edit in a background tab')
    expect(out).not.toContain('saved copy on disk')
  })

  it('reads the disk copy of a named file that no editor holds', async () => {
    const onDisk = path.join(tmp, 'closed.txt')
    await fs.writeFile(onDisk, 'saved copy on disk')
    state.active = editorOn(doc(path.join(tmp, 'active.txt'), ['the active one']), 0)
    const out = await compressFilePayload({ fsPath: onDisk } as never)
    expect(out).toContain('saved copy on disk')
    expect(out).not.toContain('the active one')
  })
})

describe('reading a file past the size limit', () => {
  it('leaves out a file over the limit, naming the file and the limit, in /file and in the errors command', async () => {
    const big = path.join(tmp, 'huge.log')
    await sparse(big, LIMIT + 1)
    await expect(compressFilePayload({ fsPath: big } as never)).rejects.toThrow(/huge\.log is 16777217 bytes, over the 16777216 byte limit/)
    await expect(compressErrorsPayload({ fsPath: big } as never)).rejects.toThrow(/huge\.log is 16777217 bytes, over the 16777216 byte limit/)
  })

  it('still reads a file of exactly the limit', async () => {
    const edge = path.join(tmp, 'edge.log')
    await sparse(edge, LIMIT)
    await expect(compressErrorsPayload({ fsPath: edge } as never)).resolves.toContain('edge.log')
  })

  it('sends the small files of a folder and names the one it left out and why', async () => {
    await fs.writeFile(path.join(tmp, 'small.txt'), 'small file text')
    await sparse(path.join(tmp, 'big.txt'), LIMIT + 1)
    const out = await analyzeFolderPayload({ fsPath: tmp } as never)
    expect(out).toContain('small file text')
    expect(out).toMatch(/Left out because of their size: big\.txt \(16777217 bytes/)
    expect(out).toContain('These are 1 documents')
    expect(showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('big.txt'))
  })

  it('stops a folder at the total limit, naming each file past it', async () => {
    const nine = 9 * 1024 * 1024
    await sparse(path.join(tmp, 'a.txt'), nine)
    await sparse(path.join(tmp, 'b.txt'), nine)
    const out = await analyzeFolderPayload({ fsPath: tmp } as never)
    expect(out).toContain('These are 1 documents')
    expect(out).toMatch(/Left out because of their size: b\.txt/)
  })

  it('refuses a folder whose every file is over the limit, and says which', async () => {
    await sparse(path.join(tmp, 'only.txt'), LIMIT + 1)
    await expect(analyzeFolderPayload({ fsPath: tmp } as never)).rejects.toThrow(/Every text file in that folder is too large.*only\.txt/s)
  })
})
