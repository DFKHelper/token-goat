/** The stats command is typed only into a terminal this extension created, and a diff over the size limit names the limit. Provenance: HAND-DERIVED; the terminal surface is the documented vscode.Terminal (sendText, show, exitStatus), and the oversize error is Node's documented ERR_CHILD_PROCESS_STDIO_MAXBUFFER from child_process.execFile. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { displaySavingsStatus, resetOwnTerminalForTests, resetSavingsRefreshStateForTests, setSavingsBarForTests } from '../src/extension'
import { resetGitExecutableCacheForTests, runGitDiff, type ExecFileLike } from '../src/launcher'

const { state, runTokenGoat, createTerminal, showInformationMessage } = vi.hoisted(() => ({
  state: { active: undefined as unknown },
  runTokenGoat: vi.fn(),
  createTerminal: vi.fn(),
  showInformationMessage: vi.fn(),
}))

vi.mock('../src/launcher', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runTokenGoat,
}))

vi.mock('vscode', () => ({
  window: {
    get activeTerminal() {
      return state.active
    },
    createTerminal,
    showInformationMessage,
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    createStatusBarItem: vi.fn(),
  },
  workspace: {
    isTrusted: true,
    getConfiguration: () => ({ get: <T>(_key: string, fallback: T): T => fallback }),
  },
  ThemeColor: class {
    constructor(public readonly id: string) {}
  },
  StatusBarAlignment: { Right: 2 },
}))

interface FakeTerminal {
  sendText: ReturnType<typeof vi.fn>
  show: ReturnType<typeof vi.fn>
  exitStatus: { code: number | undefined } | undefined
}

function terminal(): FakeTerminal {
  return { sendText: vi.fn(), show: vi.fn(), exitStatus: undefined }
}

beforeEach(() => {
  resetOwnTerminalForTests()
  resetSavingsRefreshStateForTests()
  setSavingsBarForTests(undefined)
  state.active = undefined
  runTokenGoat.mockResolvedValue(JSON.stringify({ total_tokens_saved: 1, total_bytes_saved: 1, total_events: 1, window_days: 30, by_day: [] }))
  showInformationMessage.mockResolvedValue('Run `token-goat stats --full` in Terminal')
})

afterEach(() => {
  vi.clearAllMocks()
  resetOwnTerminalForTests()
  resetSavingsRefreshStateForTests()
})

describe('the stats command and the terminal it types into', () => {
  it('creates its own terminal and types nothing into the one the user has in front of them', async () => {
    const theirs = terminal()
    const ours = terminal()
    state.active = theirs
    createTerminal.mockReturnValue(ours)
    await displaySavingsStatus()
    expect(theirs.sendText).not.toHaveBeenCalled()
    expect(createTerminal).toHaveBeenCalledTimes(1)
    expect(ours.sendText).toHaveBeenCalledWith('token-goat stats --full')
  })

  it('reuses its own terminal while it is open, and creates a fresh one after it was closed', async () => {
    const first = terminal()
    const second = terminal()
    createTerminal.mockReturnValueOnce(first).mockReturnValueOnce(second)
    await displaySavingsStatus()
    await displaySavingsStatus()
    expect(createTerminal).toHaveBeenCalledTimes(1)
    expect(first.sendText).toHaveBeenCalledTimes(2)
    first.exitStatus = { code: 0 }
    await displaySavingsStatus()
    expect(createTerminal).toHaveBeenCalledTimes(2)
    expect(first.sendText).toHaveBeenCalledTimes(2)
    expect(second.sendText).toHaveBeenCalledWith('token-goat stats --full')
  })

  it('types nothing when the user declines', async () => {
    showInformationMessage.mockResolvedValue(undefined)
    await displaySavingsStatus()
    expect(createTerminal).not.toHaveBeenCalled()
  })
})

describe('a diff over the size limit', () => {
  afterEach(() => {
    resetGitExecutableCacheForTests()
  })

  it('names the 16 MiB limit instead of asking whether this is a git repository', async () => {
    const fake: ExecFileLike = (_file, _args, _options, callback) => {
      const error = Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
      callback(error as never, '', '')
    }
    const failure = await runGitDiff(process.cwd(), { execFileImpl: fake }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(failure).toMatch(/16 MiB/)
    expect(failure).not.toMatch(/git repository/)
  })

  it('still asks about the repository when git fails for another reason', async () => {
    const fake: ExecFileLike = (_file, _args, _options, callback) => {
      callback(Object.assign(new Error('exit 128'), { code: 128 }) as never, '', '')
    }
    const failure = await runGitDiff(process.cwd(), { execFileImpl: fake }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(failure).toMatch(/is this a git repository/)
  })
})
