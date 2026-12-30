// Kimi Code cuts a Read at its own character limits and answers under `tool_output`; its SessionStart reads only hookSpecificOutput.additionalContext. Fixtures: FORMAT-DERIVED from the field names the host-changelog audit (report_401_P57, bug 2 and 6) took from MoonshotAI/kimi-code: the Read input `max_chars`, the 100,000-character page limit, the result key `tool_output`, and the SessionStart answer field. The file bodies and line counts are HAND-DERIVED. Not re-read from kimi-code source in this run.

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { KIMI_HOOK_SCRIPT } from '../src/bridges/kimi.js'
import { SHIM_FALLBACK_TIMEOUT_MS } from '../src/hook_watchdog.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { kimiReadIsCut } from '../src/hooks_read_cut_notice.js'
import { postReadCut } from '../src/hooks_read_post.js'
import { preReadHandler } from '../src/hooks_read.js'
import { normalizePath } from '../src/paths.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getSessionFileEntry } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function payload(ws: string, sid: string, input: Record<string, unknown>, toolOutput?: string): Record<string, unknown> {
  const base = { session_id: sid, cwd: ws, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: input }
  return toolOutput === undefined ? base : { ...base, tool_output: toolOutput }
}

const body = (from: number, to: number): string => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`).join('\n')

function scratch(lines: number): { ws: string; file: string; sid: string } {
  clearModuleCaches()
  const ws = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kimi-cut-')))
  dirs.push(ws)
  const file = `${ws}/big.txt`
  fs.writeFileSync(file, body(1, lines) + '\n')
  return { ws, file, sid: `s-kimi-cut-${process.pid}-${Math.random().toString(36).slice(2)}` }
}

async function readOnce(ws: string, sid: string, input: Record<string, unknown>, toolOutput: string): Promise<void> {
  preReadHandler(buildEvent('pre_tool_use', normalizePayload(payload(ws, sid, input), 'kimi')))
  await postReadCut(buildEvent('post_tool_use', normalizePayload(payload(ws, sid, input, toolOutput), 'kimi')))
}

describe('a Kimi Read the host cut short is not counted as whole', () => {
  it('max_chars below the file size: nothing stands as served, so later lines may be read', async () => {
    const { ws, file, sid } = scratch(400)
    loadSessionState(sid)
    try {
      await readOnce(ws, sid, { path: file, max_chars: 2000 }, body(1, 250))
      expect(getSessionFileEntry(file)?.readCount ?? 0).toBe(0)
    } finally {
      saveSessionState(sid)
    }
  })

  it.each([
    ['over the 100000-character page limit', 105_000, {}, true],
    ['under the page limit, no max_chars', 90_000, {}, false],
    ['over a max_chars of 2000', 3_000, { max_chars: 2000 }, true],
    ['under a max_chars of 5000', 3_000, { max_chars: 5000 }, false],
    ['a max_chars that is not a number is ignored', 3_000, { max_chars: 'x' }, false],
  ])('kimiReadIsCut: %s', (_name, chars, extra, cut) => {
    const { ws, file } = scratch(1)
    fs.writeFileSync(file, 'a'.repeat(chars))
    const event = buildEvent('pre_tool_use', normalizePayload(payload(ws, 's', { path: file, ...extra }), 'kimi'))
    expect(kimiReadIsCut(event, file)).toBe(cut)
  })

  // HAND-DERIVED: sizes computed from the fixture text (each short line is 12 bytes), not from the matcher; the host's own handling of a ranged read past its limit is not captured.
  describe('a ranged Kimi read is measured by the lines it asks for', () => {
    const manyLines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${String(i + 1).padStart(6, '0')}`).join('\n') + '\n'
    const ranged = (ws: string, file: string, extra: Record<string, unknown>) => buildEvent('pre_tool_use', normalizePayload(payload(ws, 's', { path: file, ...extra }), 'kimi'))

    it('a ten-line slice of a 200000-character file is not cut, and its repeat counts as read', async () => {
      const { ws, file, sid } = scratch(1)
      fs.writeFileSync(file, manyLines(17_000))
      expect(fs.statSync(file).size).toBeGreaterThan(200_000)
      expect(kimiReadIsCut(ranged(ws, file, { line_offset: 500, n_lines: 10 }), file)).toBe(false)
      loadSessionState(sid)
      try {
        const input = { path: file, line_offset: 500, n_lines: 10 }
        await readOnce(ws, sid, input, body(500, 509))
        expect(getSessionFileEntry(file)?.readCount ?? 0).toBeGreaterThan(0)
      } finally {
        saveSessionState(sid)
      }
    })

    it('a slice whose own lines pass the limit is still cut', () => {
      const { ws, file } = scratch(1)
      fs.writeFileSync(file, `${'a'.repeat(60_000)}\n${'b'.repeat(60_000)}\nshort\n`)
      expect(kimiReadIsCut(ranged(ws, file, { line_offset: 1, n_lines: 2 }), file)).toBe(true)
    })

    it('a read with no range of a file over the limit is still cut', () => {
      const { ws, file } = scratch(1)
      fs.writeFileSync(file, manyLines(17_000))
      expect(kimiReadIsCut(ranged(ws, file, {}), file)).toBe(true)
    })

    it('a slice starting past the last line is a doubt and counts as cut', () => {
      const { ws, file } = scratch(1)
      fs.writeFileSync(file, manyLines(17_000))
      expect(kimiReadIsCut(ranged(ws, file, { line_offset: 90_000, n_lines: 10 }), file)).toBe(true)
    })

    it('max_chars below the slice bytes still cuts the slice', () => {
      const { ws, file } = scratch(1)
      fs.writeFileSync(file, manyLines(17_000))
      expect(kimiReadIsCut(ranged(ws, file, { line_offset: 500, n_lines: 10, max_chars: 50 }), file)).toBe(true)
    })
  })

  it('a small file shown whole still stands as served whole', async () => {
    const { ws, file, sid } = scratch(30)
    loadSessionState(sid)
    try {
      await readOnce(ws, sid, { path: file, max_chars: 2000 }, body(1, 30))
      expect(getSessionFileEntry(file)?.readCount).toBe(1)
    } finally {
      saveSessionState(sid)
    }
  })
})

describe('Kimi tool_output reaches tool_response when it is short', () => {
  it('maps a result under 2000 characters', () => {
    const out = normalizePayload(payload('C:/p', 's', { command: 'ls' }, 'a.txt\nb.txt'), 'kimi')
    expect(out['tool_response']).toBe('a.txt\nb.txt')
  })

  it('leaves a result of 2000 characters or more unmapped, since the host cut it', () => {
    const out = normalizePayload(payload('C:/p', 's', { command: 'ls' }, 'x'.repeat(2000)), 'kimi')
    expect(out['tool_response']).toBeUndefined()
  })
})

describe('the Kimi shim answers a session start under additionalContext only', () => {
  function run(eventName: string, answer: string): string {
    const ws = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kimi-shim-')))
    dirs.push(ws)
    // A baked entry path sends the shim down its node spawn, not the PATH shell spawn a cold cmd.exe can stretch past the shim's own deadline.
    const entry = path.join(ws, 'entry.js')
    fs.writeFileSync(entry, `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(answer)}))`, 'utf8')
    fs.writeFileSync(path.join(ws, 'shim.js'), KIMI_HOOK_SCRIPT, 'utf8')
    const res = spawnSync(process.execPath, [path.join(ws, 'shim.js'), eventName, entry], {
      cwd: ws,
      input: '{}',
      encoding: 'utf8',
      timeout: 30000,
    })
    if (!res.stdout) {
      throw new Error(`the shim answered nothing: status ${String(res.status)}, signal ${String(res.signal)}, stderr ${res.stderr}; the shim's own ${SHIM_FALLBACK_TIMEOUT_MS.kimi} ms deadline ends a slow spawn silently and the 30000 ms spawnSync timeout kills the shim`)
    }
    return res.stdout
  }
  const hint = '{"hookSpecificOutput":{"hookEventName":"X","additionalContext":"remember me"}}'

  it('session_start: hookSpecificOutput.additionalContext, no message', () => {
    const out = JSON.parse(run('session_start', hint)) as Record<string, unknown>
    expect((out['hookSpecificOutput'] as Record<string, unknown>)['additionalContext']).toBe('remember me')
    expect(out['message']).toBeUndefined()
  })

  it('user_prompt_submit: still the message field', () => {
    const out = JSON.parse(run('user_prompt_submit', hint)) as Record<string, unknown>
    expect(out['message']).toBe('remember me')
    expect(out['hookSpecificOutput']).toBeUndefined()
  })
})
