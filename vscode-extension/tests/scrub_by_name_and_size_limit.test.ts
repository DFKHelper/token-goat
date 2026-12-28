/** The temporary file handed to `compress-text --file` carries the source file's name, so the rules that mask by file name apply, and what is sent fits the size the command takes. Provenance: HAND-DERIVED inputs; the 524,288-byte limit is CONTENT_MAX_INPUT_CHARS read off src/content_compress.ts and the `file exceeds` check in src/cli.ts::readBoundedText, and the name rule is src/dotenv_redact.ts::isDotenvPath (the indexer's own language detection). The `vscode` module only exists inside the editor, so it is replaced by the small surface these paths touch. */
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { analyzeFolderPayload, compressErrorsPayload, compressFilePayload, compressText, resetDecoderCheckedForTests } from '../src/extension'

const { state, runTokenGoat } = vi.hoisted(() => ({
  state: { active: undefined as unknown },
  runTokenGoat: vi.fn(),
}))

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    textDocuments: [],
    getConfiguration: () => ({ get: <T>(_key: string, fallback: T): T => fallback, update: vi.fn() }),
  },
  window: {
    get activeTextEditor() { return state.active },
    showWarningMessage: vi.fn(),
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

// The most `compress-text --file` takes, in bytes.
const CLI_LIMIT = 524288

interface Seen {
  file: string
  bytes: Buffer
}

let seen: Seen[]
let tmp: string

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tg-name-size-'))
  seen = []
  state.active = undefined
  runTokenGoat.mockImplementation(async (args: string[]) => {
    if (args[0] === 'mcp-status') return JSON.stringify({ configured: true, checkedPaths: [] })
    if (args[0] === 'compress-text') {
      const file = args[2] as string
      seen.push({ file, bytes: fs.readFileSync(file) })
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

function uri(fsPath: string): never {
  return { fsPath, scheme: 'file', path: fsPath, query: '' } as never
}

describe('the name of the temporary file', () => {
  const privateFolder = (file: string): boolean => path.dirname(file).startsWith(path.join(os.tmpdir(), 'token-goat-vscode-'))

  it('is the name of the source file, so a .env is masked by the rule that masks by name', async () => {
    await compressText('SMTP_PASS=hunter2\n', '.txt', undefined, 'C:/ws/app/.env')
    expect(path.basename(seen[0]?.file ?? '')).toBe('.env')
    expect(privateFolder(seen[0]?.file ?? '')).toBe(true)
  })

  it('keeps a dotenv variant and an ordinary extension as they are', async () => {
    await compressText('A=1\n', '.txt', undefined, '.env.production')
    await compressText('x', '.txt', undefined, 'app.log')
    expect(seen.map((s) => path.basename(s.file))).toEqual(['.env.production', 'app.log'])
  })

  it('keeps the present name when there is no source file', async () => {
    await compressText('plain text', '.txt')
    expect(path.basename(seen[0]?.file ?? '')).toBe('payload.txt')
  })

  it('stays inside the private folder for a name with path separators', async () => {
    for (const name of ['../../outside/.env', '..\\..\\outside\\x.env', 'a/b/c.txt', '/etc/passwd', '..', '.', '']) {
      seen = []
      await compressText('text', '.txt', undefined, name)
      const file = seen[0]?.file ?? ''
      expect(privateFolder(file), `name ${JSON.stringify(name)} left the private folder: ${file}`).toBe(true)
      expect(path.dirname(path.dirname(file)), `name ${JSON.stringify(name)}`).toBe(os.tmpdir())
    }
    seen = []
    await compressText('text', '.txt', undefined, '../../outside/.env')
    expect(path.basename(seen[0]?.file ?? '')).toBe('.env')
  })

  it('is never a reserved Windows device name, nor holds a character Windows refuses in a name', async () => {
    for (const name of ['CON', 'nul.txt', 'COM1.log', 'lpt9', 'AUX.env', 'a<b>c:d"e|f?g*h.txt', 'trailing. ']) {
      seen = []
      await compressText('text', '.txt', undefined, name)
      const base = path.basename(seen[0]?.file ?? '')
      expect(base, `name ${JSON.stringify(name)}`).not.toMatch(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i)
      expect(base, `name ${JSON.stringify(name)}`).not.toMatch(/[<>:"|?*]|[. ]$/)
      expect([...base].some((c) => c.charCodeAt(0) < 32), `name ${JSON.stringify(name)}`).toBe(false)
      expect(base.length).toBeGreaterThan(0)
    }
  })

  it('is handed over by Send File for the file on screen', async () => {
    state.active = {
      document: { uri: { fsPath: 'C:/ws/.env' }, isUntitled: false, isDirty: true, getText: () => 'SMTP_PASS=hunter2' },
      selection: { active: { line: 0 }, isEmpty: true },
    }
    await compressFilePayload()
    expect(path.basename(seen[0]?.file ?? '')).toBe('.env')
  })
})

describe('what is sent fits the size the command takes', () => {
  it('sends the part of a 600 KB file that fits and says what was left out', async () => {
    const file = path.join(tmp, 'big.log')
    await fsp.writeFile(file, 'abcdefghi\n'.repeat(60_000))
    const result = await compressFilePayload(uri(file))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.bytes.length).toBeLessThanOrEqual(CLI_LIMIT)
    expect(seen[0]?.bytes.length).toBeGreaterThan(CLI_LIMIT - 20)
    expect(result).toContain(`left out`)
    expect(result).toContain(String(600_000 - (seen[0]?.bytes.length ?? 0)))
  })

  it('sends a file under the limit whole and adds no notice', async () => {
    const file = path.join(tmp, 'small.log')
    await fsp.writeFile(file, 'abcdefghi\n'.repeat(1000))
    const result = await compressFilePayload(uri(file))
    expect(seen[0]?.bytes.length).toBe(10_000)
    expect(result).not.toContain('left out')
  })

  it('never cuts inside a character', async () => {
    const file = path.join(tmp, 'wide.txt')
    // Three bytes each: the limit falls inside a character for any start offset that is not a multiple of 3.
    await fsp.writeFile(file, 'a' + '€'.repeat(200_000))
    await compressFilePayload(uri(file))
    const sent = seen[0]?.bytes.toString('utf8') ?? ''
    expect(sent).not.toContain('\uFFFD')
    expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(CLI_LIMIT)
    expect(Buffer.byteLength(sent)).toBeGreaterThan(CLI_LIMIT - 3)
  })

  it('holds for the errors command, for text on screen, and for the bytes the scrub adds', async () => {
    state.active = {
      document: { uri: { fsPath: 'C:/ws/app.log' }, isUntitled: false, isDirty: true, getText: () => 'ERROR a@example.com\n'.repeat(60_000) },
      selection: { active: { line: 0 }, isEmpty: true },
    }
    const result = await compressErrorsPayload()
    expect(seen[0]?.bytes.length).toBeLessThanOrEqual(CLI_LIMIT)
    expect(result).toContain('left out')
  })

  it('sends what fits of a folder of twenty 30 KB files and names the rest', async () => {
    for (let i = 0; i < 20; i++) {
      await fsp.writeFile(path.join(tmp, `ticket${String(i).padStart(2, '0')}.txt`), 'abcdefghij'.repeat(3000))
    }
    const result = await analyzeFolderPayload(uri(tmp))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.bytes.length).toBeLessThanOrEqual(CLI_LIMIT)
    const sent = seen[0]?.bytes.toString('utf8') ?? ''
    expect(sent).toContain('=== ticket00.txt ===')
    expect(sent).not.toContain('=== ticket19.txt ===')
    expect(result).toContain('ticket19.txt')
    expect(result).toMatch(/Left out/)
  })
})
