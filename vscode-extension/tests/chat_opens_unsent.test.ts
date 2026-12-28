/** Every Send and Ask command, and the chat participant, put the message in the chat box and send nothing. Provenance: FORMAT-DERIVED from the public VS Code source (src/vs/workbench/contrib/chat/browser/actions/chatActions.ts, IChatViewOpenOptions: `query`, `isPartialQuery`, `mode`; with `isPartialQuery` the query is only set as input, without it the input is accepted at once); HAND-DERIVED inputs. The `vscode` module only exists inside the editor, so it is replaced by the small surface these paths touch. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { activate, resetDecoderCheckedForTests, resetSavingsRefreshStateForTests } from '../src/extension'

interface ChatToken {
  readonly isCancellationRequested: boolean
  onCancellationRequested(listener: () => void): { dispose: () => void }
}

type ChatHandler = (
  request: { command?: string; prompt?: string },
  context: unknown,
  stream: { markdown(value: string): void; progress(value: string): void },
  token: ChatToken,
) => Promise<void>

const { state, commands, executeCommand, createChatParticipant, runTokenGoat } = vi.hoisted(() => ({
  state: { active: undefined as unknown, clipboard: '' as string, onClipboardRead: undefined as (() => void) | undefined },
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  executeCommand: vi.fn(),
  createChatParticipant: vi.fn<(id: string, handler: ChatHandler) => { dispose: () => void; iconPath?: unknown }>(
    () => ({ dispose: () => {} }),
  ),
  runTokenGoat: vi.fn(),
}))

vi.mock('vscode', () => ({
  workspace: {
    isTrusted: true,
    textDocuments: [],
    getConfiguration: () => ({ get: <T>(_key: string, fallback: T): T => fallback, update: vi.fn() }),
    getWorkspaceFolder: () => ({ uri: { fsPath: 'C:/ws' } }),
  },
  window: {
    get activeTextEditor() { return state.active },
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    setStatusBarMessage: vi.fn(),
    createStatusBarItem: () => ({ text: '', tooltip: '', command: '', color: undefined, show: vi.fn(), dispose: vi.fn() }),
  },
  env: {
    clipboard: {
      readText: async () => {
        state.onClipboardRead?.()
        return state.clipboard
      },
    },
  },
  commands: {
    registerCommand: (id: string, callback: (...args: unknown[]) => unknown) => {
      commands.set(id, callback)
      return { dispose: () => {} }
    },
    executeCommand,
  },
  chat: { createChatParticipant },
  lm: { registerMcpServerDefinitionProvider: () => ({ dispose: () => {} }) },
  McpStdioServerDefinition: class {},
  Range: class {
    constructor(public startLine: number, _c: number, public endLine: number, _d: number) {}
    get start() { return { line: this.startLine } }
    get end() { return { line: this.endLine } }
  },
  StatusBarAlignment: { Right: 1 },
  ConfigurationTarget: { Global: 1 },
  Uri: { joinPath: () => 'icon.png' },
}))

vi.mock('../src/launcher', () => ({
  runTokenGoat,
  assertSafeArgSegment: vi.fn(),
  runGitDiff: vi.fn(),
  resolveNodeExecutable: vi.fn(),
  resolveTokenGoatEntrypoint: vi.fn(),
}))

const CHAT_OPEN = 'workbench.action.chat.open'
const SECRET_SENTENCE = 'a-sentence-copied-a-minute-ago'

function editorWith(text: string): unknown {
  return {
    document: {
      uri: { fsPath: 'C:/ws/notes.txt' },
      isUntitled: false,
      isDirty: true,
      lineCount: 1,
      getText: () => text,
    },
    selection: { active: { line: 0 }, isEmpty: false },
  }
}

function openedWith(): Array<{ query: string; isPartialQuery?: boolean; mode?: string }> {
  return executeCommand.mock.calls.filter((c) => c[0] === CHAT_OPEN).map((c) => c[1])
}

beforeEach(() => {
  commands.clear()
  state.active = editorWith(SECRET_SENTENCE)
  state.clipboard = SECRET_SENTENCE
  state.onClipboardRead = undefined
  executeCommand.mockReset()
  runTokenGoat.mockImplementation(async (args: string[]) => {
    if (args[0] === 'compress-text') return 'compact_bytes: 1\nrecovery: token-goat retrieve abc'
    if (args[0] === 'stats') return JSON.stringify({ total_tokens_saved: 0, total_bytes_saved: 0, total_events: 0, window_days: 30, by_day: [] })
    return JSON.stringify({ configured: false, checkedPaths: [] })
  })
  resetDecoderCheckedForTests()
  resetSavingsRefreshStateForTests()
  activate({ subscriptions: [], extensionUri: 'extension' } as never)
})

afterEach(() => {
  resetSavingsRefreshStateForTests()
  vi.clearAllMocks()
})

const MESSAGE_COMMANDS = [
  'sendSelection', 'sendSurgicalRead', 'sendSymbol', 'sendFile', 'sendClipboard', 'sendErrors',
  'askSummarize', 'askReply', 'askActions', 'askExplain', 'askKb', 'askFriendlier', 'askShorter', 'askFormal',
]

describe('Send and Ask commands', () => {
  for (const name of MESSAGE_COMMANDS) {
    it(`${name} puts the message in the chat box, in agent mode, and sends nothing`, async () => {
      const run = commands.get(`token-goat.${name}`)
      if (!run) throw new Error(`activate did not register token-goat.${name}`)
      await run()
      const opened = openedWith()
      expect(opened, `${name} must open the chat once; calls=${JSON.stringify(executeCommand.mock.calls)}`).toHaveLength(1)
      // Without isPartialQuery VS Code submits the query at once, and the clipboard or file reaches the model unseen.
      expect(opened[0]?.isPartialQuery).toBe(true)
      // Only the agent mode can call the decoder tool that reads the payload.
      expect(opened[0]?.mode).toBe('agent')
      expect(opened[0]?.query.length).toBeGreaterThan(0)
    })
  }
})

describe('chat participant', () => {
  function handler(): ChatHandler {
    const registered = createChatParticipant.mock.calls[0]?.[1]
    if (!registered) throw new Error('activate did not register the chat participant')
    return registered
  }

  const liveToken: ChatToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }

  it('puts the message and what the user typed in the box, unsent, in a form that does not address the participant', async () => {
    const markdown = vi.fn()
    await handler()({ command: 'explain', prompt: 'why does this fail?' }, undefined, { markdown, progress: vi.fn() }, liveToken)
    const opened = openedWith()
    expect(opened).toHaveLength(1)
    expect(opened[0]?.isPartialQuery).toBe(true)
    expect(opened[0]?.mode).toBe('agent')
    expect(opened[0]?.query).toContain('why does this fail?')
    // A query that names the participant again, once submitted, would run this handler again, forever.
    expect(opened[0]?.query).not.toMatch(/@token-goat/i)
    expect(opened[0]?.query.trimStart()).not.toMatch(/^[@/#]/)
    // The reply in the chat only says where the message went; it does not carry the payload.
    const reply = markdown.mock.calls.map((c) => String(c[0])).join('\n')
    expect(reply.length).toBeGreaterThan(0)
    expect(reply).not.toContain('recovery: token-goat retrieve')
    expect(reply).not.toContain(SECRET_SENTENCE)
  })

  it('opens nothing when the request is cancelled while the text is being read', async () => {
    let cancelled = false
    let cancel = (): void => {}
    const token: ChatToken = {
      get isCancellationRequested() { return cancelled },
      onCancellationRequested(listener) {
        cancel = () => { cancelled = true; listener() }
        return { dispose: () => {} }
      },
    }
    state.onClipboardRead = () => cancel()
    const markdown = vi.fn()
    await handler()({ command: 'paste', prompt: 'x' }, undefined, { markdown, progress: vi.fn() }, token)
    expect(openedWith()).toHaveLength(0)
    expect(markdown).not.toHaveBeenCalled()
  })
})
