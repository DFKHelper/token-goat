import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The mem-epoch section shells out; a missing `mem` keeps the manifest to the sections under test (same stub as hooks_compact.test.ts).
const spawnSyncMock = vi.fn()
vi.mock('../src/process_util.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveOnPath: (label: string) => label,
  spawnResolvedSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

import { relayInProcess } from '../src/relay.js'
import { buildManifest } from '../src/manifest.js'
import { importSessionState, recordFileEdit, recordFileRead, type SerializedSession } from '../src/session.js'
import { loadSessionState, saveSessionState, sessionSidecarPath } from '../src/session_store.js'
import { MAX_OPEN_TASK_ROWS, MAX_TASK_ID_CHARS, MAX_TASK_SUBJECT_CHARS, openTasks, recordTaskToolCall, taskState } from '../src/task_list.js'
import { toolMatcherFor, type HookEvent } from '../src/hook_registry.js'
import { preCompactHandler } from '../src/hooks_compact.js'
import { clearPerRequestCaches } from '../src/reset.js'

// Provenance: tests/fixtures/claude_code_2_1_311/*.json are CAPTURE (see PROVENANCE.tsv). The synthetic TaskList payloads below reuse the captured tool_response shape with HAND-DERIVED ids and subjects.
const FIXTURES = path.join(__dirname, 'fixtures', 'claude_code_2_1_311')
const CAPTURED_ORDER = ['task_create_1', 'task_create_2', 'task_create_3', 'task_update_in_progress', 'task_update_completed', 'task_update_second_in_progress', 'task_list_snapshot']

function fixture(name: string, sessionId: string): Record<string, unknown> {
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8')) as Record<string, unknown>
  return { ...raw, session_id: sessionId }
}

let prevHome: string | undefined
let tmpHome: string
let sessionId: string
let seq = 0

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-task-list-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  seq += 1
  sessionId = `task-list-${seq}-${path.basename(tmpHome)}`
  spawnSyncMock.mockReset()
  spawnSyncMock.mockReturnValue({ error: new Error('ENOENT'), status: null, stdout: '' })
})

afterEach(() => {
  vi.unstubAllEnvs()
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

async function post(payload: Record<string, unknown>): Promise<void> {
  await relayInProcess('post_tool_use', payload)
}

async function replayCapture(names: readonly string[]): Promise<void> {
  for (const name of names) await post(fixture(name, sessionId))
}

function snapshotPayload(tasks: Array<{ id: string; subject: string; status: string }>): Record<string, unknown> {
  const base = fixture('task_list_snapshot', sessionId)
  return { ...base, tool_response: { tasks: tasks.map((t) => ({ ...t, blockedBy: [] })) } }
}

// The open tasks of the loaded state, without their merge stamps.
function openSummary(): Array<{ id: string; subject: string; status: string }> {
  return openTasks(taskState.tasks).map(({ id, subject, status }) => ({ id, subject, status }))
}

async function manifestFor(): Promise<string> {
  return relayInProcess('pre_compact', { session_id: sessionId, cwd: tmpHome, hook_event_name: 'PreCompact' })
}

describe('open tasks in the pre-compact manifest (real hook dispatch)', () => {
  it('lists pending and in_progress tasks from the captured create/update/list calls and omits the completed one', async () => {
    await replayCapture(CAPTURED_ORDER)
    const out = await manifestFor()
    expect(out).toContain('### Open tasks')
    expect(out).toContain('- [in_progress] add tests')
    expect(out).toContain('- [pending] update docs')
    expect(out).not.toContain('write parser')
  })

  it('says the list is as last seen by this session, so the model re-checks it with TaskList', async () => {
    await replayCapture(CAPTURED_ORDER)
    expect(await manifestFor()).toContain('### Open tasks (as this session last saw them; confirm with TaskList)')
  })

  it('builds the same state from incremental calls alone, before any TaskList snapshot arrives', async () => {
    await replayCapture(CAPTURED_ORDER.slice(0, 6))
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([
      { id: '2', subject: 'add tests', status: 'in_progress' },
      { id: '3', subject: 'update docs', status: 'pending' },
    ])
  })

  it('adds no section when the session never used a task tool', async () => {
    const out = await manifestFor()
    expect(out).toContain('Files read:')
    expect(out).not.toContain('Open tasks')
  })

  it('omits the section once every task is completed', async () => {
    await post(snapshotPayload([{ id: '1', subject: 'done thing', status: 'completed' }]))
    expect(await manifestFor()).not.toContain('Open tasks')
  })

  it('ignores an update for an unknown id and an update that did not succeed', async () => {
    await replayCapture(['task_create_1'])
    const update = fixture('task_update_completed', sessionId)
    await post({ ...update, tool_input: { taskId: '99', status: 'completed' }, tool_response: { success: true, taskId: '99', updatedFields: ['status'] } })
    await post({ ...update, tool_response: { success: false, taskId: '1' } })
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([{ id: '1', subject: 'write parser', status: 'pending' }])
  })

  it('drops a task deleted through the input status (HAND-DERIVED fallback: no deletion was ever captured) and keeps an unknown status out of the open list', async () => {
    await replayCapture(['task_create_1', 'task_create_2'])
    const update = fixture('task_update_completed', sessionId)
    await post({ ...update, tool_input: { taskId: '1', status: 'deleted' }, tool_response: { success: true, taskId: '1', updatedFields: ['status'] } })
    await post({ ...update, tool_input: { taskId: '2', status: 'blocked_by_review' }, tool_response: { success: true, taskId: '2', updatedFields: ['status'] } })
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([])
  })

  it('drops a task the host reports as deleted in statusChange (HAND-DERIVED: the deletion shape was never captured)', async () => {
    await replayCapture(['task_create_1', 'task_create_2'])
    const update = fixture('task_update_completed', sessionId)
    await post({ ...update, tool_input: { taskId: '1' }, tool_response: { success: true, taskId: '1', updatedFields: ['status'], statusChange: { from: 'pending', to: 'deleted' } } })
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([{ id: '2', subject: 'add tests', status: 'pending' }])
  })

  it('takes the new status from the host statusChange over the status the call asked for (HAND-DERIVED: input altered, response shape from the capture)', async () => {
    await replayCapture(['task_create_1'])
    const update = fixture('task_update_completed', sessionId)
    await post({ ...update, tool_input: { taskId: '1', status: 'completed' }, tool_response: { success: true, taskId: '1', updatedFields: ['status'], statusChange: { from: 'pending', to: 'in_progress' } } })
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([{ id: '1', subject: 'write parser', status: 'in_progress' }])
  })

  it('shows at most MAX_OPEN_TASK_ROWS rows and says how many more', async () => {
    const tasks = Array.from({ length: MAX_OPEN_TASK_ROWS + 4 }, (_, i) => ({ id: String(i + 1), subject: `step ${i + 1}`, status: 'pending' }))
    await post(snapshotPayload(tasks))
    const out = await manifestFor()
    expect(out).toContain(`- [pending] step ${MAX_OPEN_TASK_ROWS}`)
    expect(out).not.toContain(`step ${MAX_OPEN_TASK_ROWS + 1}`)
    expect(out).toContain('...and 4 more')
  })

  it('bounds a long, multi-line subject to one line of MAX_TASK_SUBJECT_CHARS', async () => {
    await post(snapshotPayload([{ id: '1', subject: `first line\nsecond ${'x'.repeat(300)}`, status: 'pending' }]))
    loadSessionState(sessionId)
    const [task] = openTasks(taskState.tasks)
    expect(task?.subject.includes('\n')).toBe(false)
    expect(task?.subject.length).toBeLessThanOrEqual(MAX_TASK_SUBJECT_CHARS)
  })

  it('redacts a secret in a subject before it is stored', async () => {
    await post(snapshotPayload([{ id: '1', subject: 'rotate key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH', status: 'pending' }]))
    loadSessionState(sessionId)
    expect(openTasks(taskState.tasks)[0]?.subject).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789')
  })

  it('escapes a spoken marker, a literal newline escape and a bidi override in the subject before the manifest prints it', async () => {
    await post(snapshotPayload([{ id: '1', subject: '[tg] fix\\nnext\u202etext', status: 'pending' }]))
    expect((await manifestFor()).split('\n')).toContain('- [pending] &#91;tg] fix\\nnext\\u202etext')
  })

  it('escapes a real newline and a bidi override in a subject saved without cleanSubject (HAND-DERIVED: a hand-edited session file)', () => {
    taskState.tasks = [{ id: '1', subject: '[tg] fix\nnext\u202etext', status: 'pending', updated: 100 }]
    taskState.touched = true
    saveSessionState(sessionId)
    loadSessionState(sessionId)
    expect(buildManifest(sessionId).split('\n')).toContain('- [pending] &#91;tg] fix\\nnext\\u202etext')
  })

  it('cuts a long subject on a code-point boundary, never inside a surrogate pair', async () => {
    await post(snapshotPayload([{ id: '1', subject: `${'a'.repeat(96)}${'\u{1F600}'.repeat(10)}`, status: 'pending' }]))
    loadSessionState(sessionId)
    expect(openSummary()[0]?.subject).toBe(`${'a'.repeat(96)}\u{1F600}...`)
  })

  it('reads only the list it is given: openTasks of an empty list is empty even when the loaded state holds open tasks', async () => {
    await replayCapture(CAPTURED_ORDER)
    expect(openTasks([])).toEqual([])
    expect(openTasks(taskState.tasks).map((t) => t.id)).toEqual(['2', '3'])
  })

  it('keeps open tasks inside max_manifest_chars and drops read rows first', async () => {
    await post(snapshotPayload([{ id: '1', subject: 'finish the migration', status: 'in_progress' }]))
    loadSessionState(sessionId)
    const root = `${path.parse(os.tmpdir()).root.split(path.sep).join('/')}tg-fixture-project/src`
    for (let i = 0; i < 80; i++) recordFileRead(`${root}/widget-${i}.ts`)
    const manifest = buildManifest(sessionId)
    expect(manifest).toContain('- [in_progress] finish the migration')
    expect(manifest).toContain('manifest truncated at 1600 chars')
    expect(manifest.indexOf('### Open tasks')).toBeLessThan(manifest.indexOf('### Read files'))
  })

  it('shows an in_progress task, first, even when more than MAX_OPEN_TASK_ROWS pending tasks are listed before it', async () => {
    const pending = Array.from({ length: MAX_OPEN_TASK_ROWS + 2 }, (_, i) => ({ id: String(i + 1), subject: `step ${i + 1}`, status: 'pending' }))
    await post(snapshotPayload([...pending, { id: '99', subject: 'the one under way', status: 'in_progress' }]))
    const out = await manifestFor()
    expect(out).toContain('- [in_progress] the one under way')
    expect(out.indexOf('[in_progress]')).toBeLessThan(out.indexOf('[pending]'))
    expect(out).toContain('...and 3 more')
  })

  it('keeps the section when many long edited-file rows compete for the budget', async () => {
    await post(snapshotPayload([{ id: '1', subject: 'finish the migration', status: 'in_progress' }]))
    loadSessionState(sessionId)
    const root = `${path.parse(os.tmpdir()).root.split(path.sep).join('/')}tg-fixture-project/src`
    for (let i = 0; i < 40; i++) recordFileEdit(`${root}/a-deliberately-long-component-name-${i}.ts`)
    const manifest = buildManifest(sessionId)
    expect(manifest).toContain('### Edited files')
    expect(manifest).toContain('- [in_progress] finish the migration')
    expect(manifest).toContain('...and ')
  })
})

describe('a TaskList snapshot with no readable entry', () => {
  it('keeps the stored list instead of wiping it', async () => {
    await replayCapture(['task_create_1'])
    await post({ ...snapshotPayload([]), tool_response: { tasks: [{ nope: true }, 'junk', { id: '', status: 'pending' }] } })
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([{ id: '1', subject: 'write parser', status: 'pending' }])
  })

  it('still lets a genuinely empty list clear the stored one', async () => {
    await replayCapture(['task_create_1'])
    await post(snapshotPayload([]))
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([])
  })

  it('skips an id or status longer than the named bounds', async () => {
    await post(snapshotPayload([{ id: 'x'.repeat(MAX_TASK_ID_CHARS + 1), subject: 'long id', status: 'pending' }, { id: '2', subject: 'long status', status: 'p'.repeat(100) }]))
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([])
  })
})

describe('tasks merged across two hook processes (real save, disk and load)', () => {
  const empty = (): SerializedSession => ({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  const create = (id: string, subject: string, now: number): void => recordTaskToolCall({ toolName: 'TaskCreate', toolInput: {}, toolResponse: { task: { id, subject } } }, now)
  const update = (id: string, status: string, now: number): void =>
    recordTaskToolCall({ toolName: 'TaskUpdate', toolInput: { taskId: id, status }, toolResponse: { success: true, taskId: id, updatedFields: ['status'] } }, now)
  // A copy of the loaded list as a process that predates later saves would hold it.
  const withTasks = (): SerializedSession => ({ ...empty(), tasks: taskState.tasks.map((t) => ({ ...t })) })
  const reload = (): void => {
    importSessionState(empty())
    loadSessionState(sessionId)
  }

  // Process A saves tasks 1 and 2. Process B loads that state (the returned `stale` copy), then process A changes task 1, adds task 9 and saves. The caller then plays process B's save from the stale copy.
  function divergentDisk(): { stale: SerializedSession } {
    importSessionState(empty())
    create('1', 'write parser', 100)
    create('2', 'add tests', 100)
    saveSessionState(sessionId)
    reload()
    const stale = withTasks()
    update('1', 'in_progress', 700)
    create('9', 'cut a release', 300)
    saveSessionState(sessionId)
    return { stale }
  }

  it('keeps a row only the other process saved and the newer copy of each shared id', () => {
    const { stale } = divergentDisk()
    importSessionState(stale)
    update('2', 'completed', 500)
    saveSessionState(sessionId)
    reload()
    expect(openSummary()).toEqual([
      { id: '1', subject: 'write parser', status: 'in_progress' },
      { id: '9', subject: 'cut a release', status: 'pending' },
    ])
  })

  it('removes a row through a snapshot that omits it, and keeps one the snapshot never saw', () => {
    const { stale } = divergentDisk()
    importSessionState(stale)
    recordTaskToolCall({ toolName: 'TaskList', toolInput: {}, toolResponse: { tasks: [{ id: '2', subject: 'add tests', status: 'pending' }] } }, 900)
    saveSessionState(sessionId)
    reload()
    expect(openSummary()).toEqual([
      { id: '2', subject: 'add tests', status: 'pending' },
      { id: '9', subject: 'cut a release', status: 'pending' },
    ])
  })

  it('counts one row per id when the saved file repeats an id, keeping the larger stamp (HAND-DERIVED: rows written to the session file by the test)', () => {
    importSessionState(empty())
    saveSessionState(sessionId)
    const file = sessionSidecarPath(sessionId, '.json')
    if (file === null) throw new Error('no session file path for the test session')
    const row = (subject: string, status: string, updated: number): Record<string, unknown> => ({ id: '1', subject, status, updated })
    fs.writeFileSync(file, JSON.stringify({ ...empty(), tasks: [row('old copy', 'pending', 100), row('write parser', 'in_progress', 200)] }))
    loadSessionState(sessionId)
    expect(openSummary()).toEqual([{ id: '1', subject: 'write parser', status: 'in_progress' }])
  })

  it('does not bring back a task deleted by an update when a stale copy is saved afterwards', () => {
    divergentDisk()
    reload()
    const stale = withTasks()
    update('9', 'deleted', 1000)
    saveSessionState(sessionId)
    importSessionState(stale)
    create('5', 'unrelated', 1100)
    saveSessionState(sessionId)
    reload()
    expect(openSummary().map((t) => t.id)).toEqual(['1', '2', '5'])
  })
})

describe('task tool hook registration', () => {
  it('the post_tool_use matcher covers TaskCreate, TaskUpdate and TaskList and nothing broader', () => {
    const matcher = toolMatcherFor('post_tool_use') ?? ''
    const alternatives = matcher.split('|')
    for (const tool of ['TaskCreate', 'TaskUpdate', 'TaskList']) expect(alternatives).toContain(`^${tool}$`)
    expect(alternatives).not.toContain('^TodoWrite$')
  })
})

describe('hosts that drop the pre-compact answer', () => {
  // The per-request reset forgets the cached harness name without emptying the hook registry (clearModuleCaches would, and relay registers handlers once, at import), so later tests in any order still dispatch.
  afterEach(() => {
    vi.unstubAllEnvs()
    clearPerRequestCaches()
  })

  it('hands the model no manifest, so open tasks have no effect there', async () => {
    await replayCapture(CAPTURED_ORDER)
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'copilot_cli')
    clearPerRequestCaches()
    loadSessionState(sessionId)
    expect(openTasks(taskState.tasks).length).toBe(2)
    const event: HookEvent = { eventName: 'pre_compact', toolName: undefined, toolInput: {}, sessionId, agentId: undefined, raw: {} }
    expect(preCompactHandler(event).hookType).toBe('pass')
  })
})
