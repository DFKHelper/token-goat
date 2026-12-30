/** When packing would not pay, the message holds the text, masked by the command line tool, and without the decoder the text sent is the tool's masked text, never the scrubbed text before masking. Provenance: FORMAT-DERIVED reply lines (id, recovery, `payload withheld:` and `payload:`) read off src/cli.ts::formatCompression; `retrieve` prints the stored text raw per src/cli.ts::cmdRetrieve; the masking itself is the tool's and is stood in for by a fixed reply. The `vscode` module only exists inside the editor, so it is replaced by the small surface these paths touch. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { compressText, MAX_INLINE_TEXT_BYTES, resetDecoderCheckedForTests } from '../src/extension'

const { state, runTokenGoat } = vi.hoisted(() => ({
  state: { decoder: true },
  runTokenGoat: vi.fn(),
}))

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    textDocuments: [],
    getConfiguration: () => ({ get: <T>(_key: string, fallback: T): T => fallback, update: vi.fn() }),
  },
  window: {
    activeTextEditor: undefined,
    showWarningMessage: vi.fn().mockResolvedValue('Not now'),
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    setStatusBarMessage: vi.fn(),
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

const HEADER = 'id: abc123\nencoding: base64\noriginal_bytes: 10\ncompact_bytes: 20\nbytes_saved: -10\ntokens_saved: -3\nrecovery: token-goat retrieve abc123'
const WITHHELD = `${HEADER}\npayload withheld: inlining it would cost more tokens than the original text; pass --payload to print it anyway`
const PACKED = `${HEADER}\npayload:\nPACKED-BASE64-BODY`

let packReply: string
let retrieveReply: string | Error | undefined
let packedFiles: { name: string; text: string }[]

function calls(command: string): string[][] {
  return runTokenGoat.mock.calls.map((c) => c[0] as string[]).filter((args) => args[0] === command)
}

beforeEach(() => {
  state.decoder = true
  packReply = WITHHELD
  retrieveReply = undefined
  packedFiles = []
  runTokenGoat.mockImplementation(async (args: string[]) => {
    if (args[0] === 'mcp-status') return JSON.stringify({ configured: state.decoder, checkedPaths: [] })
    if (args[0] === 'compress-text') {
      const file = args[2] as string
      packedFiles.push({ name: path.basename(file), text: fs.readFileSync(file, 'utf8') })
      if (packReply === 'FAIL') throw new Error('Could not find the token-goat executable on PATH.')
      return packReply
    }
    if (args[0] === 'retrieve') {
      if (retrieveReply instanceof Error) throw retrieveReply
      return retrieveReply ?? packedFiles[packedFiles.length - 1]?.text ?? ''
    }
    return ''
  })
})

afterEach(() => {
  vi.clearAllMocks()
  resetDecoderCheckedForTests()
})

describe('with the decoder, when packing would not pay', () => {
  it('sends a short excerpt as text, fetched with retrieve on the id', async () => {
    retrieveReply = 'the short excerpt, masked'
    const out = await compressText('the short excerpt', '.txt')
    expect(calls('retrieve')).toEqual([['retrieve', 'abc123']])
    expect(out).toContain('the short excerpt, masked')
    expect(out).not.toContain('payload withheld')
  })

  it('sends a text that holds a secret masked, not as written', async () => {
    retrieveReply = 'SMTP_PASS=[REDACTED]'
    const out = await compressText('SMTP_PASS=hunter2', '.txt', undefined, '.env')
    expect(out).toContain('SMTP_PASS=[REDACTED]')
    expect(out).not.toContain('hunter2')
  })

  it('keeps the id form for a text over the size limit, and starts no retrieve', async () => {
    const out = await compressText('x'.repeat(MAX_INLINE_TEXT_BYTES + 1), '.txt')
    expect(calls('retrieve')).toEqual([])
    expect(out).toContain('recovery: token-goat retrieve abc123')
    expect(out).toContain('payload withheld')
  })

  it('sends a text that packs well as the packed payload, as before', async () => {
    packReply = PACKED
    const out = await compressText('a long ticket that packs', '.txt')
    expect(calls('retrieve')).toEqual([])
    expect(out).toContain('PACKED-BASE64-BODY')
  })

  it('falls back to the id form when retrieve fails', async () => {
    retrieveReply = new Error('no token-goat content for id: abc123')
    const out = await compressText('the short excerpt', '.txt')
    expect(out).toContain('recovery: token-goat retrieve abc123')
    expect(out).toContain('payload withheld')
  })

  it('falls back to the id form when the reply names no usable id', async () => {
    packReply = 'compact_bytes: 1\npayload withheld: too big'
    const out = await compressText('the short excerpt', '.txt')
    expect(calls('retrieve')).toEqual([])
    expect(out).toContain('payload withheld')
  })

  it('falls back to the id form when the stored reply is only blanks', async () => {
    retrieveReply = '  \n\t \n'
    const out = await compressText('the short excerpt', '.txt')
    expect(calls('retrieve')).toEqual([['retrieve', 'abc123']])
    expect(out).toContain('recovery: token-goat retrieve abc123')
    expect(out).toContain('payload withheld')
  })

  it('sends stored text with leading blanks unchanged', async () => {
    retrieveReply = '    indented first line\nsecond line'
    const out = await compressText('    indented first line\nsecond line', '.txt')
    expect(out).toContain('    indented first line\nsecond line')
    expect(out).not.toContain('payload withheld')
  })

  it('starts no second process once the command is cancelled', async () => {
    const controller = new AbortController()
    runTokenGoat.mockImplementation(async (args: string[]) => {
      if (args[0] === 'mcp-status') return JSON.stringify({ configured: true, checkedPaths: [] })
      controller.abort()
      return WITHHELD
    })
    await expect(compressText('the short excerpt', '.txt', controller.signal)).rejects.toThrow(/cancelled/)
    expect(calls('retrieve')).toEqual([])
  })
})

describe('without the decoder', () => {
  beforeEach(() => {
    state.decoder = false
  })

  it('sends the tool\'s masked text for a dotenv file, never the scrubbed text before masking', async () => {
    retrieveReply = 'SMTP_PASS=[REDACTED]'
    const out = await compressText('SMTP_PASS=hunter2', '.txt', undefined, 'C:/ws/.env')
    expect(packedFiles[0]?.name).toBe('.env')
    expect(out).toContain('SMTP_PASS=[REDACTED]')
    expect(out).not.toContain('hunter2')
  })

  it('sends an ordinary file with its text as written', async () => {
    const out = await compressText('plain line one\nplain line two', '.txt', undefined, 'notes.txt')
    expect(out).toContain('plain line one\nplain line two')
    expect(out).not.toContain('payload withheld')
  })

  it('sends nothing and shows the reason, naming the install step, when the tool cannot be run', async () => {
    packReply = 'FAIL'
    const error = await compressText('some text', '.txt').catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/nothing was sent/)
    expect((error as Error).message).toContain('Could not find the token-goat executable on PATH.')
    expect((error as Error).message).toContain('npm install -g token-goat')
  })

  it('sends nothing when retrieve fails', async () => {
    retrieveReply = new Error('boom')
    await expect(compressText('some text', '.txt')).rejects.toThrow(/nothing was sent.*boom/s)
  })

  it('starts no tool process once the command is cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(compressText('some text', '.txt', controller.signal)).rejects.toThrow(/cancelled/)
    expect(calls('compress-text')).toEqual([])
  })
})
