/** The model's own task list, as Claude Code's TaskCreate/TaskUpdate/TaskList tools report it, kept per session so the pre-compact manifest can list what is still open. */

import { redactSecrets } from './secret_redact.js'

/** One task. `status` stays a plain string: Claude Code owns the vocabulary (pending, in_progress, completed were captured), so an unknown value is kept and simply not counted as open. */
export interface TaskItem {
  id: string
  subject: string
  status: string
  /** Epoch ms of the last change this row saw; the cross-process merge keeps the row with the larger value. Absent on rows saved before it existed, which then lose to any stamped copy. */
  updated?: number
}

/** Statuses that count as open. An allowlist: anything else, including a status added later, is not shown as outstanding work. */
const OPEN_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress'])

/** The status a TaskUpdate may carry to delete a task; never seen in a capture, handled so a task cannot linger once the host removes it. */
const DELETED_STATUS = 'deleted'

/** Longest task id and status word kept; anything longer is treated as unreadable. */
export const MAX_TASK_ID_CHARS = 64
export const MAX_TASK_STATUS_CHARS = 32

/** Tasks kept per session; the oldest are dropped past it. */
export const MAX_STORED_TASKS = 50

/** Longest subject kept, so one long task cannot fill the manifest budget. */
export const MAX_TASK_SUBJECT_CHARS = 100

/** The session's task list. A plain object rather than accessor functions: session.ts and session_store.ts read and write it on every hook, and each helper function added there counts toward the pre-dispatch closure ceiling in tests/guards/pre_handler_fs_touches_are_gated.test.ts. A deleted or snapshot-dropped task stays as a `deleted` tombstone row so the cross-process merge cannot resurrect it from a stale copy on disk. `touched` is true once this process changed the list, so an untouched copy never overwrites a newer one saved by another hook process. */
export const taskState: { tasks: TaskItem[]; touched: boolean } = { tasks: [], touched: false }

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** A task id as a string, from the string or number the host sent; null for anything else. */
function idOf(v: unknown): string | null {
  const id = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : ''
  return id !== '' && id.length <= MAX_TASK_ID_CHARS ? id : null
}

/** One line, redacted and bounded: the subject is model-written text that is stored on disk and printed into the compaction prompt. Counted and cut in code points, so a surrogate pair is never split. */
function cleanSubject(v: unknown): string {
  const text = typeof v === 'string' ? redactSecrets(v).text : ''
  const oneLine = text.replace(/\s+/g, ' ').trim()
  const points = Array.from(oneLine)
  return points.length > MAX_TASK_SUBJECT_CHARS ? `${points.slice(0, MAX_TASK_SUBJECT_CHARS - 3).join('')}...` : oneLine
}

const tombstone = (id: string, now: number): TaskItem => ({ id, subject: '', status: DELETED_STATUS, updated: now })

function cap(tasks: TaskItem[]): TaskItem[] {
  return tasks.length > MAX_STORED_TASKS ? tasks.slice(tasks.length - MAX_STORED_TASKS) : tasks
}

/** The tasks a TaskList response snapshots, or null when it carries no usable list. */
function parseSnapshot(response: Record<string, unknown>, now: number): TaskItem[] | null {
  const raw = response['tasks']
  if (!Array.isArray(raw)) return null
  const tasks: TaskItem[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const id = idOf(entry['id'])
    if (id === null || typeof entry['status'] !== 'string' || entry['status'] === DELETED_STATUS || entry['status'].length > MAX_TASK_STATUS_CHARS) continue
    tasks.push({ id, subject: cleanSubject(entry['subject']), status: entry['status'], updated: now })
  }
  // A non-empty list of which no entry is readable keeps the stored state instead of wiping it.
  return tasks.length === 0 && raw.length > 0 ? null : tasks
}

/** One task-tool call as the post-tool-use payload carries it. */
export interface TaskToolCall {
  toolName: string | undefined
  toolInput: Record<string, unknown>
  toolResponse: unknown
}

/** Fold one task-tool call into the stored list. Tolerant by design: a call of another tool, a failed update, an unknown id or an unrecognised shape changes nothing. `now` stamps the rows this call changes. */
export function recordTaskToolCall(call: TaskToolCall, now: number = Date.now()): void {
  const { toolName, toolInput, toolResponse } = call
  if (!isRecord(toolResponse)) return
  if (toolName === 'TaskList') {
    const snapshot = parseSnapshot(toolResponse, now)
    if (snapshot === null) return
    // Rows the snapshot no longer lists become tombstones, so a stale copy on disk cannot bring them back.
    const listed = new Set(snapshot.map((t) => t.id))
    const dropped = taskState.tasks.filter((t) => !listed.has(t.id) && t.status !== DELETED_STATUS).map((t) => tombstone(t.id, now))
    const kept = taskState.tasks.filter((t) => !listed.has(t.id) && t.status === DELETED_STATUS)
    taskState.tasks = cap([...kept, ...dropped, ...snapshot])
    taskState.touched = true
  } else if (toolName === 'TaskCreate') {
    const task = toolResponse['task']
    const id = isRecord(task) ? idOf(task['id']) : null
    if (!isRecord(task) || id === null) return
    const created: TaskItem = { id, subject: cleanSubject(task['subject'] ?? toolInput['subject']), status: 'pending', updated: now }
    taskState.tasks = cap([...taskState.tasks.filter((t) => t.id !== id), created])
    taskState.touched = true
  } else if (toolName === 'TaskUpdate') {
    if (toolResponse['success'] === false) return
    const id = idOf(toolResponse['taskId']) ?? idOf(toolInput['taskId'])
    const held = taskState.tasks.find((t) => t.id === id)
    if (id === null || held === undefined || held.status === DELETED_STATUS) return
    // The host's statusChange.to is the captured source of the new status; the input's status is the fallback for a response that reports none.
    const change = toolResponse['statusChange']
    const status = isRecord(change) && typeof change['to'] === 'string' ? change['to'] : toolInput['status']
    if (status === DELETED_STATUS) {
      taskState.tasks = taskState.tasks.map((t) => (t.id !== id ? t : tombstone(id, now)))
    } else {
      const fields = toolResponse['updatedFields']
      const renamed = Array.isArray(fields) && fields.includes('subject') && typeof toolInput['subject'] === 'string'
      const next = typeof status === 'string' && status.length <= MAX_TASK_STATUS_CHARS ? status : held.status
      taskState.tasks = taskState.tasks.map((t) => (t.id !== id ? t : { ...t, status: next, subject: renamed ? cleanSubject(toolInput['subject']) : t.subject, updated: now }))
    }
    taskState.touched = true
  }
}

/** The tasks in `tasks` still open (pending or in_progress), in the order given, one row per id so a list read from disk with a repeated id counts once. Takes the list rather than reading module state, so a caller names the list it means: before passing `taskState.tasks` (the manifest does), the caller must have run `loadSessionState(key)` for the right session key. */
export function openTasks(tasks: readonly TaskItem[]): TaskItem[] {
  // The larger `updated` stamp wins per id, as the merge on save does, so a list read from disk with a repeated id counts once.
  const byId = new Map<string, TaskItem>()
  for (const t of tasks) {
    const prev = byId.get(t.id)
    if (prev === undefined || (t.updated ?? 0) >= (prev.updated ?? 0)) byId.set(t.id, t)
  }
  return [...byId.values()].filter((t) => OPEN_STATUSES.has(t.status))
}

/** Open-task rows shown in the manifest before it says how many more there are. */
export const MAX_OPEN_TASK_ROWS = 10

/** The manifest rows for the open tasks, one per task with its status, in_progress first (a stable sort keeps the host's order within each status) so the row cap can never hide the work under way. `render` escapes the model-written subject for the host's own voice. */
export function openTaskRows(tasks: readonly TaskItem[], render: (subject: string) => string): string[] {
  const rank = (t: TaskItem): number => (t.status === 'in_progress' ? 0 : 1)
  return openTasks(tasks)
    .sort((a, b) => rank(a) - rank(b))
    .map((t) => `- [${t.status}] ${render(t.subject)}`)
}
