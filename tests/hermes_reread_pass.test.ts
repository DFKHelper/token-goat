import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import type { HookEvent } from '../src/hook_registry.js'
import { HERMES_HASH_MAX_BYTES, hermesRereadKey, hermesRereadPass, hermesRereadPathKey, preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { getFileServedOutputs, getSessionFileEntry, markHintShown, onceCurrentFileHash, wasHintShown } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// Provenance: the Hermes read result is HAND-DERIVED from the { content, total_lines } shape the B6 rows in tests/hermes_blocking_fixes.test.ts pin for read_file; the Read events carry the _tg_harness tag src/hooks_cli.ts sets for a Hermes call.
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function newSession(): string {
  return `s-hermes-reread-${process.pid}-${Math.random().toString(36).slice(2)}`
}

/** One load and one save per hook call, as relay.ts runs each hook, so state one call writes is what the next call reads. */
function asHook<T>(sid: string, handle: () => T): T {
  loadSessionState(sid)
  try {
    return handle()
  } finally {
    saveSessionState(sid)
  }
}

function project(name: string, body: string): { root: string; file: string } {
  const root = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-reread-')))
  dirs.push(root)
  const file = normalizePath(path.join(root, name))
  fs.writeFileSync(file, body)
  return { root, file }
}

function readEvent(sid: string, root: string, file: string): HookEvent {
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: sid, agentId: undefined, raw: { cwd: root, _tg_harness: 'hermes' } }
}

function readResult(sid: string, root: string, file: string, body: string): HookEvent {
  return {
    eventName: 'post_tool_use',
    toolName: 'Read',
    toolInput: { file_path: file },
    sessionId: sid,
    agentId: undefined,
    raw: { cwd: root, _tg_harness: 'hermes', tool_response: { content: body, total_lines: body.split('\n').length } },
  }
}

/** A first Hermes read, then the pre hook of the second read: the answer the model gets for the re-read. `writtenSecondsAgo` backdates the file's mtime; a file written within one timestamp tick of its read has no snapshot to prove it unchanged, so it is treated as changed (rereadIdentity, hooks_read_slice.ts). */
function secondReadPre(name: string, body: string, writtenSecondsAgo = 0): ReturnType<typeof preReadHandler> {
  const { root, file } = project(name, body)
  if (writtenSecondsAgo > 0) {
    const past = Date.now() / 1000 - writtenSecondsAgo
    fs.utimesSync(file, past, past)
  }
  const sid = newSession()
  asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
  asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
  return asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
}

/** The post answer for the second Hermes read, the one that carries the read-dedup text on the result (herm27 item 7). */
function secondReadPost(name: string, body: string): ReturnType<typeof postReadHandler> {
  const { root, file } = project(name, body)
  const sid = newSession()
  asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
  asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
  asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
  return asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
}

/** A Hermes Read with an explicit window (offset and limit), as the model asks for a range. */
function rangedEvent(sid: string, root: string, file: string, offset: number, limit: number): HookEvent {
  return { ...readEvent(sid, root, file), toolInput: { file_path: file, offset, limit } }
}

describe('Hermes re-reads take the pass answer on every refusal branch (Ruling 23, item 1)', () => {
  it('a content.json re-read passes instead of denying', () => {
    expect(secondReadPre('content.json', '{"a": 1}\n').hookType).toBe('pass')
    expect(JSON.stringify(secondReadPost('content.json', '{"a": 1}\n'))).toMatch(/was already read this session/)
  })

  it('a .env re-read passes instead of denying', () => {
    // A .env last written a minute before the session reads it, as on a real host: the same-second case is a different row of the stat fallback, not this one.
    expect(secondReadPre('.env', 'TOKEN_A=1\n', 60).hookType).toBe('pass')
  })

  it('a same-tick .env re-read is not passed through and never carries its content', () => {
    // Written in the same timestamp tick as the first read: freshness is unproven, so the re-read gets the already-read pointer, not a pass.
    const answer = secondReadPre('.env', 'TOKEN_A=1\n', 0)
    const text = JSON.stringify(answer)
    expect(answer.hookType).not.toBe('pass')
    expect(text).toMatch(/was already read this session/)
    expect(text).not.toMatch(/TOKEN_A/)
  })

  it('a structured .json of 8 KB or more re-read passes instead of denying', () => {
    const body = JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `item-${i}` })) }, null, 1) + '\n'
    expect(body.length).toBeGreaterThanOrEqual(8192)
    expect(secondReadPre('data.json', body).hookType).toBe('pass')
    expect(JSON.stringify(secondReadPost('data.json', body))).toMatch(/was already read this session/)
  })
})

/** Hosts of the re-read rows; Copilot CLI toolArgs is an object or a JSON string (hook_adapters.ts). */
type ReadHost = 'hermes' | 'claude' | 'copilot-object' | 'copilot-string'
const READ_HOSTS: ReadHost[] = ['hermes', 'claude', 'copilot-object', 'copilot-string']

/** The pre-read event one host sends for `file`; the Copilot string form is parsed like the adapter's. */
function hostReadEvent(host: ReadHost, sid: string, root: string, file: string): HookEvent {
  if (host === 'hermes' || host === 'claude') {
    const args: Record<string, unknown> = { file_path: file }
    const raw = host === 'hermes' ? { cwd: root, _tg_harness: 'hermes' } : { cwd: root, tool_name: 'Read', tool_input: args }
    return { eventName: 'pre_tool_use', toolName: 'Read', toolInput: args, sessionId: sid, agentId: undefined, raw }
  }
  // toolArgs object: CAPTURE (copilot_cli_1_0_88 view); JSON string: FORMAT-DERIVED (hook_adapters.ts).
  const toolArgs = { path: file }
  const payload = { sessionId: sid, cwd: root, toolName: 'view', toolArgs: host === 'copilot-string' ? JSON.stringify(toolArgs) : toolArgs }
  const parsedArgs = typeof payload.toolArgs === 'string' ? (JSON.parse(payload.toolArgs) as Record<string, unknown>) : payload.toolArgs
  const toolInput: Record<string, unknown> = { file_path: parsedArgs['path'] }
  const raw = { cwd: payload.cwd, _tg_harness: 'copilot_cli', tool_name: 'Read', tool_input: toolInput }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

/** The post-read event for the same host, carrying the bytes the model was handed. */
function hostResultEvent(host: ReadHost, sid: string, root: string, file: string, body: string): HookEvent {
  const pre = hostReadEvent(host, sid, root, file)
  return { ...pre, eventName: 'post_tool_use', raw: { ...pre.raw, tool_response: { content: body, total_lines: body.split('\n').length } } }
}

describe('the Hermes pass books one read and never converts a size guard (F2-3, S1-16)', () => {
  const SERVED_BODY = Array.from({ length: 40 }, (_, i) => `line ${i}: alpha ${'q'.repeat(60)}`).join('\n') + '\n'

  it('a served Hermes whole-file re-read passes and books the read once', () => {
    const { root, file } = project('served.ts', SERVED_BODY)
    const sid = newSession()
    asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
    asHook(sid, () => postReadHandler(readResult(sid, root, file, SERVED_BODY)))
    // The first read is a served output, so the re-read below takes the served-output proof path.
    expect(getFileServedOutputs(file).length).toBeGreaterThan(0)
    const again = asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
    expect(again.hookType).toBe('pass')
    // Two Reads reached the model, so the count is two; the pass used to book a second record.
    expect(getSessionFileEntry(file)?.readCount).toBe(2)
  })

  it.each(['claude', 'copilot-object', 'copilot-string'] as const)('a served re-read is still denied with the proof text on %s', (host) => {
    const { root, file } = project('served.ts', SERVED_BODY)
    const sid = newSession()
    asHook(sid, () => preReadHandler(hostReadEvent(host, sid, root, file)))
    asHook(sid, () => postReadHandler(hostResultEvent(host, sid, root, file, SERVED_BODY)))
    const again = asHook(sid, () => preReadHandler(hostReadEvent(host, sid, root, file)))
    expect(again.hookType).toBe('deny')
    expect(JSON.stringify(again)).toMatch(/byte for byte/)
  })

  it.each(READ_HOSTS)('a task output grown past 20 KB is denied with the size text on %s', (host) => {
    const root = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-task-')))
    dirs.push(root)
    fs.mkdirSync(path.join(root, 'tasks'))
    const file = normalizePath(path.join(root, 'tasks', 'a1b2c3.output'))
    const sid = newSession()
    const small = 'first line\n'
    fs.writeFileSync(file, small)
    asHook(sid, () => preReadHandler(hostReadEvent(host, sid, root, file)))
    asHook(sid, () => postReadHandler(hostResultEvent(host, sid, root, file, small)))
    const big = Array.from({ length: 400 }, (_, i) => `row ${i} ${'q'.repeat(60)}`).join('\n') + '\n'
    fs.writeFileSync(file, big)
    // Sizes are asserted, not assumed: 20 KB is TASK_OUTPUT_DENY_BYTES (hooks_read.ts).
    expect(fs.statSync(file).size).toBeGreaterThanOrEqual(20 * 1024)
    const out = asHook(sid, () => preReadHandler(hostReadEvent(host, sid, root, file)))
    expect(out.hookType).toBe('deny')
    expect(JSON.stringify(out)).toMatch(/Session transcript is large/)
  })
})

describe('an edit between Hermes reads clears the read-dedup marker (item 5)', () => {
  it('a read after an edit carries no "already read, unchanged" hint', () => {
    const body = Array.from({ length: 2000 }, (_, i) => `export const value${i} = ${i}`).join('\n') + '\n'
    const { root, file } = project('module.ts', body)
    const sid = newSession()
    asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    asHook(sid, () => hermesRereadPass(file))
    const repeat = asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    expect(JSON.stringify(repeat)).toMatch(/was already read this session/)
    const edited = body.replace('value0 = 0', 'value0 = 1')
    fs.writeFileSync(file, edited)
    const after = asHook(sid, () => postReadHandler(readResult(sid, root, file, edited)))
    expect(JSON.stringify(after)).not.toMatch(/was already read this session/)
  })
})

describe('Hermes re-reads of a structured .html of 8 KB or more take the pass answer (item 7)', () => {
  it('a structured .html re-read passes instead of denying', () => {
    const body = '<!doctype html><html><body>' + Array.from({ length: 300 }, (_, i) => `<p id="item-${i}">item ${i}</p>`).join('\n') + '</body></html>\n'
    expect(body.length).toBeGreaterThanOrEqual(8192)
    expect(secondReadPre('page.html', body).hookType).toBe('pass')
    expect(JSON.stringify(secondReadPost('page.html', body))).toMatch(/was already read this session/)
  })
})

/** A 30-line source, the shape where a served-range deny fires: lines 1..20 are served by the first ranged read. Markdown is not used: its re-read answer is a section hint (context) on every host. */
function servedSource(): string {
  return Array.from({ length: 30 }, (_, i) => `const x${i} = "${'x'.repeat(32)}";`).join('\n') + '\n'
}

/** The post answer for a ranged read that delivered `shown` of a 30-line file. */
function shownResult(sid: string, root: string, file: string, shown: string): HookEvent {
  return { ...readResult(sid, root, file, shown), raw: { cwd: root, _tg_harness: 'hermes', tool_response: { content: shown, total_lines: 30 } } }
}

describe('a Hermes ranged re-read of served lines is refused, as on other hosts (herm27 item 2)', () => {
  it('a ranged re-read of served lines denies on Hermes, as it does on Claude Code', () => {
    const body = servedSource()
    const { root, file } = project('ranged.ts', body)
    const sid = newSession()
    asHook(sid, () => preReadHandler(rangedEvent(sid, root, file, 1, 20)))
    asHook(sid, () => postReadHandler(shownResult(sid, root, file, body.split('\n').slice(0, 20).join('\n'))))
    expect(asHook(sid, () => preReadHandler(rangedEvent(sid, root, file, 1, 20))).hookType).toBe('deny')
  })

  it('repeated ranged re-reads keep denying, so paging stays bounded', () => {
    const body = servedSource()
    const { root, file } = project('paged.ts', body)
    const sid = newSession()
    asHook(sid, () => preReadHandler(rangedEvent(sid, root, file, 1, 20)))
    asHook(sid, () => postReadHandler(shownResult(sid, root, file, body.split('\n').slice(0, 20).join('\n'))))
    for (const offset of [1, 5, 9, 13]) {
      expect(asHook(sid, () => preReadHandler(rangedEvent(sid, root, file, offset, 4))).hookType).toBe('deny')
    }
  })

  it('a whole-file re-read of the same .md is not refused (Ruling 23)', () => {
    const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n'
    expect(secondReadPre('whole.md', body).hookType).not.toBe('deny')
  })
})

describe('a Hermes re-read of a file over the hash cap skips the dedup text (herm27 item 6)', () => {
  it('a 1 MiB text file re-read carries no "already read" text on the result', () => {
    const body = 'a line of text\n'.repeat(Math.ceil((1024 * 1024 + 1) / 15))
    expect(Buffer.byteLength(body)).toBeGreaterThan(1024 * 1024)
    const { root, file } = project('big.txt', body)
    const sid = newSession()
    asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    asHook(sid, () => hermesRereadPass(file))
    expect(JSON.stringify(asHook(sid, () => postReadHandler(readResult(sid, root, file, body))))).not.toMatch(/was already read this session/)
  })
})

function longTs(): string {
  return Array.from({ length: 300 }, (_, i) => `export const value${i} = ${i} // padding padding padding`).join('\n') + '\n'
}

describe('a Hermes ranged read after whole re-reads carries no re-read text (herm29 item 1)', () => {
  it('the post answer of a ranged read of unseen lines has no already-read text', () => {
    const body = longTs()
    const { root, file } = project('ranged-after.ts', body)
    const sid = newSession()
    asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
    asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
    asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    expect(asHook(sid, () => preReadHandler(rangedEvent(sid, root, file, 200, 40))).hookType).not.toBe('deny')
    const slice = body.split('\n').slice(199, 239).join('\n') + '\n'
    const ranged = { ...readResult(sid, root, file, slice), toolInput: { file_path: file, offset: 200, limit: 40 } }
    expect(JSON.stringify(asHook(sid, () => postReadHandler(ranged)))).not.toMatch(/was already read this session/)
  })
})

describe('a Hermes whole re-read quotes the count of earlier reads on every pass path (herm29 item 2)', () => {
  it('each of five whole re-reads quotes the reads before it', () => {
    const body = longTs()
    const { root, file } = project('counted.ts', body)
    const sid = newSession()
    const quoted: Array<string | null> = []
    for (let read = 1; read <= 5; read++) {
      const pre = asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
      expect(pre.hookType, `read ${read} pre`).not.toBe('deny')
      const post = JSON.stringify(asHook(sid, () => postReadHandler(readResult(sid, root, file, body))))
      quoted.push(/was already read this session \(([^)]*)\)/.exec(post)?.[1] ?? null)
    }
    expect(quoted).toEqual([null, '1 read', '2 reads', '3 reads', '4 reads'])
  })
})

describe('the Hermes hash cap is checked on both sides of a re-read (herm29 item 3)', () => {
  const overCap = (): string => 'a line of text\n'.repeat(Math.ceil((HERMES_HASH_MAX_BYTES + 1) / 15))

  it('the pass side marks no content key for a re-read over the cap', () => {
    const body = overCap()
    const { root, file } = project('pre-cap.txt', body)
    const sid = newSession()
    asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    asHook(sid, () => hermesRereadPass(file))
    const hash = onceCurrentFileHash(file)()
    if (hash === null) throw new Error('hash unavailable for the over-cap fixture')
    expect(asHook(sid, () => wasHintShown(hermesRereadKey(file, hash)))).toBe(false)
  })

  it('the post side adds no already-read text over the cap even when both markers are set', () => {
    const body = overCap()
    const { root, file } = project('post-cap.txt', body)
    const sid = newSession()
    asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    asHook(sid, () => {
      const hash = onceCurrentFileHash(file)()
      if (hash === null) throw new Error('hash unavailable for the over-cap fixture')
      markHintShown(hermesRereadPathKey(file))
      markHintShown(hermesRereadKey(file, hash))
    })
    expect(JSON.stringify(asHook(sid, () => postReadHandler(readResult(sid, root, file, body))))).not.toMatch(/was already read this session/)
  })
})

describe('a Hermes Grep on a fully read doc answers as it does on Claude Code (herm29 item 5)', () => {
  it('Grep of a whole-read .md gets the same hook answer on both hosts', () => {
    const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n'
    const { root, file } = project('grep-doc.md', body)
    const answerFor = (harness: boolean): { hookType: string; sid: string } => {
      const sid = newSession()
      const raw = harness ? { cwd: root, _tg_harness: 'hermes' } : { cwd: root }
      const read = readEvent(sid, root, file)
      const grep: HookEvent = { eventName: 'pre_tool_use', toolName: 'Grep', toolInput: { path: file, pattern: 'line 3' }, sessionId: sid, agentId: undefined, raw }
      asHook(sid, () => preReadHandler({ ...read, raw }))
      asHook(sid, () => postReadHandler({ ...readResult(sid, root, file, body), raw: { ...raw, tool_response: { content: body, total_lines: 41 } } }))
      // Four other reads push the doc out of the recently read set that protects it (isProtectedRecentRead, default 4).
      for (let i = 1; i <= 4; i++) {
        const other = path.join(root, `other-${i}.ts`)
        fs.writeFileSync(other, `export const other${i} = ${i}\n`)
        const otherRead = { ...readEvent(sid, root, other), raw }
        asHook(sid, () => preReadHandler(otherRead))
        asHook(sid, () => postReadHandler({ ...readResult(sid, root, other, `export const other${i} = ${i}\n`), raw: { ...raw, tool_response: { content: `export const other${i} = ${i}\n`, total_lines: 2 } } }))
      }
      return { hookType: asHook(sid, () => preReadHandler(grep)).hookType, sid }
    }
    const hermes = answerFor(true)
    const claude = answerFor(false)
    // A Grep is a different question from a Read: the repeat-read rule never refuses it (w276 case 1).
    expect(claude.hookType).not.toBe('deny')
    expect(hermes.hookType).toBe(claude.hookType)
    expect(asHook(hermes.sid, () => wasHintShown(hermesRereadPathKey(file)))).toBe(false)
  })
})

describe('a Grep of a file read earlier goes through; a second whole Read does not (w276 case 1)', () => {
  afterEach(() => {
    saveConfig(defaultConfig())
    invalidateConfigCache()
  })

  // HAND-DERIVED: the Claude Code Read and Grep inputs are { file_path } and { path, pattern } as the Hermes rows above build them, with no _tg_harness tag.
  function searchAfterRead(name: string, body: string, kind: 'Grep' | 'Read'): ReturnType<typeof preReadHandler> {
    const { root, file } = project(name, body)
    const sid = newSession()
    const raw = { cwd: root }
    const read: HookEvent = { ...readEvent(sid, root, file), raw }
    asHook(sid, () => preReadHandler(read))
    asHook(sid, () => postReadHandler({ ...readResult(sid, root, file, body), raw: { ...raw, tool_response: { content: body, total_lines: body.split('\n').length } } }))
    for (let i = 1; i <= 5; i++) {
      const other = path.join(root, `other-${i}.ts`)
      fs.writeFileSync(other, `export const other${i} = ${i}\n`)
      asHook(sid, () => preReadHandler({ ...readEvent(sid, root, other), raw }))
      asHook(sid, () => postReadHandler({ ...readResult(sid, root, other, `export const other${i} = ${i}\n`), raw: { ...raw, tool_response: { content: 'x\n', total_lines: 2 } } }))
    }
    const again: HookEvent = kind === 'Grep'
      ? { eventName: 'pre_tool_use', toolName: 'Grep', toolInput: { path: file, pattern: 'line 3' }, sessionId: sid, agentId: undefined, raw }
      : { ...read, raw }
    return asHook(sid, () => preReadHandler(again))
  }
  const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n'

  it('a Grep of a whole-read .improve-state file is not refused', () => {
    expect(searchAfterRead('.improve-state-w276.json', body, 'Grep').hookType).not.toBe('deny')
  })
  it('a Grep of a whole-read source file is not refused', () => {
    expect(searchAfterRead('grep-src.ts', body, 'Grep').hookType).not.toBe('deny')
  })
  it('a Grep of a whole-read .md is not refused with hints.reread_deny off either', () => {
    const cfg = defaultConfig()
    cfg.hints.reread_deny = false
    saveConfig(cfg)
    invalidateConfigCache()
    expect(searchAfterRead('grep-off.md', body, 'Grep').hookType).not.toBe('deny')
  })
  it('a second whole Read of the unchanged .md is still refused', () => {
    expect(searchAfterRead('reread.md', body, 'Read').hookType).toBe('deny')
  })
  it('a second whole Read of the unchanged .improve-state file is still refused', () => {
    expect(searchAfterRead('.improve-state-w276b.json', body, 'Read').hookType).toBe('deny')
  })
})

describe('quiet hours do not silence the Hermes re-read text (follow-up item 1)', () => {
  afterEach(() => {
    vi.useRealTimers()
    saveConfig(defaultConfig())
    invalidateConfigCache()
  })

  it('a whole re-read of an unchanged file at 23:00 in quiet hours: Claude Code denies, Hermes carries the same dedup text', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 1, 23, 0))
    const quiet = defaultConfig()
    quiet.hints.quiet_hours = '22:00-06:00'
    saveConfig(quiet)
    invalidateConfigCache()

    const body = '{"a": 1}\n'
    const { root, file } = project('content.json', body)
    const sid = newSession()
    const claudeRaw = { cwd: root }
    asHook(sid, () => preReadHandler({ ...readEvent(sid, root, file), raw: claudeRaw }))
    asHook(sid, () => postReadHandler({ ...readResult(sid, root, file, body), raw: { ...claudeRaw, tool_response: { content: body, total_lines: 2 } } }))
    const claude = asHook(sid, () => preReadHandler({ ...readEvent(sid, root, file), raw: claudeRaw }))
    expect(claude.hookType).toBe('deny')

    const hermes = secondReadPost('content.json', body)
    expect(hermes.hookType).toBe('context')
    expect(JSON.stringify(hermes)).toMatch(/was already read this session \(1 read\)/)
  })
})

describe('a Hermes re-read spelled another way still counts as a prior read (follow-up item 2)', () => {
  function spelledSecondRead(name: string, body: string, spell: (root: string, file: string) => string): { pre: ReturnType<typeof preReadHandler>; post: ReturnType<typeof postReadHandler> } {
    const { root, file } = project(name, body)
    const sid = newSession()
    const spelled = spell(root, file)
    asHook(sid, () => preReadHandler(readEvent(sid, root, file)))
    asHook(sid, () => postReadHandler(readResult(sid, root, file, body)))
    const pre = asHook(sid, () => preReadHandler(readEvent(sid, root, spelled)))
    const post = asHook(sid, () => postReadHandler(readResult(sid, root, spelled, body)))
    return { pre, post }
  }

  it('a relative spelling of a file first read by its absolute path passes with the re-read text', () => {
    const body = '{"a": 1}\n'
    const { pre, post } = spelledSecondRead('content.json', body, (root, file) => path.relative(root, file))
    expect(pre.hookType).toBe('pass')
    expect(JSON.stringify(post)).toMatch(/was already read this session/)
  })

  it('a ./ spelling of a file first read by its absolute path passes with the re-read text', () => {
    const body = '{"a": 1}\n'
    const { pre, post } = spelledSecondRead('content.json', body, (root, file) => './' + path.relative(root, file))
    expect(pre.hookType).toBe('pass')
    expect(JSON.stringify(post)).toMatch(/was already read this session/)
  })

  it.runIf(process.platform === 'win32')('a backslash spelling of a file first read by its forward-slash path passes with the re-read text', () => {
    const body = '{"a": 1}\n'
    const { pre, post } = spelledSecondRead('content.json', body, (_root, file) => file.replace(/\//g, '\\'))
    expect(pre.hookType).toBe('pass')
    expect(JSON.stringify(post)).toMatch(/was already read this session/)
  })
})
