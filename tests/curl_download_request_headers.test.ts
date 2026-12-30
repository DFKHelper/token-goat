// Provenance: HAND-DERIVED command lines (a request header changes what a server returns, so the same address with another header is another download); the header flag spellings are FORMAT-DERIVED from the curl manual (https://curl.se/docs/manpage.html: -H/--header, -A/--user-agent, -e/--referer, -b/--cookie); the Copilot CLI payload shape (toolName, toolArgs as a JSON string) is FORMAT-DERIVED from tests/fixtures/harness_hook_payloads.ts. Hosts: Claude Code rows go through preBashHandler and postBashHandler; Copilot CLI rows go through runAdapter, seeded with the session record the post hook writes. The strings are data and never run.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { extractCurlDownload } from '../src/bash_extractors.js'
import { runAdapter } from '../src/hook_adapters.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getCurlDownloadPath } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

const URL = 'https://example.com/report.json'
let root: string

beforeEach(() => {
  clearModuleCaches()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-curl-hdr-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function bashEvent(sid: string, eventName: 'pre_tool_use' | 'post_tool_use', command: string): HookEvent {
  const raw: Record<string, unknown> = { cwd: root, tool_name: 'Bash', tool_input: { command } }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

function seedFile(name: string): string {
  const file = path.join(root, name)
  fs.writeFileSync(file, JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `row ${i}` })) }))
  return file
}

/** Record `first` as a finished download, then judge `second` in the same session; true when `second` is refused. */
async function secondIsRefused(first: string, second: string): Promise<boolean> {
  const sid = `s-curl-hdr-${process.pid}-${Math.random().toString(36).slice(2)}`
  loadSessionState(sid)
  try {
    await postBashHandler(bashEvent(sid, 'post_tool_use', first))
    return preBashHandler(bashEvent(sid, 'pre_tool_use', second)).hookType === 'deny'
  } finally {
    saveSessionState(sid)
  }
}

describe('a repeat download through the Copilot CLI hooks', () => {
  // Provenance: CAPTURE shape from tests/fixtures/copilot_cli_1_0_88/C6-004-preToolUse-powershell.json and C6-006-postToolUse-powershell.json (numeric timestamp, toolArgs an object, a success result whose text ends with the shell exit line); the bash tool name is FORMAT-DERIVED from the same product's tool list.
  async function captured(event: 'preToolUse' | 'postToolUse', tool: 'bash' | 'powershell', sid: string, command: string): Promise<string> {
    // clearModuleCaches() in beforeEach empties the hook registry, so the relay needs the Bash handlers registered again; without them every answer is an empty object.
    const { registerHook } = await import('../src/hook_registry.js')
    registerHook('pre_tool_use', async (e: HookEvent) => preBashHandler(e), { toolName: 'Bash' })
    registerHook('post_tool_use', postBashHandler, { toolName: 'Bash' })
    const payload: Record<string, unknown> = { sessionId: sid, timestamp: 1790611017527, cwd: root, toolName: tool, toolArgs: { command, description: 'download a file' } }
    if (event === 'postToolUse') payload['toolResult'] = { resultType: 'success', textResultForLlm: '<shellId: 0 completed with exit code 0>' }
    const result = await runAdapter('copilot_cli', { event, input: JSON.stringify(payload) }, { early: () => 0, relay: (e, p, wait) => relayInProcess(e, p, wait) })
    return result.stdout
  }

  it.each(['bash', 'powershell'] as const)('refuses the same line twice on the %s tool and frees the retry once the file is gone', async (tool) => {
    const file = seedFile('out.json')
    const sid = `s-curl-hdr-cap-${process.pid}-${Math.random().toString(36).slice(2)}`
    const cmd = `curl -f -o ${file} ${URL}`
    await captured('postToolUse', tool, sid, cmd)
    expect(await captured('preToolUse', tool, sid, cmd)).toContain('already downloaded')
    expect(await captured('preToolUse', tool, sid, `curl -f -H "Accept-Language: de" -o ${path.join(root, 'other.json')} ${URL}`)).not.toContain('already downloaded')
    fs.rmSync(file)
    expect(await captured('preToolUse', tool, sid, cmd)).not.toContain('already downloaded')
    expect(await captured('preToolUse', tool, sid, cmd)).not.toContain('already downloaded')
  })
})

describe('extractCurlDownload keys a download on its request headers', () => {
  it('gives two header sets two keys and the same set one key', () => {
    const plain = extractCurlDownload(`curl -f -o a.json ${URL}`)
    const german = extractCurlDownload(`curl -f -H "Accept-Language: de" -o b.json ${URL}`)
    const german2 = extractCurlDownload(`curl -f -o c.json -H "Accept-Language: de" ${URL}`)
    const french = extractCurlDownload(`curl -f -H "Accept-Language: fr" -o b.json ${URL}`)
    expect(plain?.key).toBeUndefined()
    expect(german?.key).toBeDefined()
    expect(french?.key).not.toBe(german?.key)
    expect(german2?.key).toBe(german?.key)
  })

  it('keeps no header text in the key', () => {
    const got = extractCurlDownload(`curl -f -H "X-Trace: sentinel-value-1" -o b.json ${URL}`)
    expect(got?.key).not.toContain('sentinel-value-1')
  })

  it.each([
    ['-H', `curl -f -H "Accept: text/csv" -o b ${URL}`],
    ['--header', `curl -f --header "Accept: text/csv" -o b ${URL}`],
    ['--header=', `curl -f --header="Accept: text/csv" -o b ${URL}`],
    ['-A', `curl -f -A "probe/1" -o b ${URL}`],
    ['--referer', `curl -f --referer https://other.example/ -o b ${URL}`],
    ['--cookie', `curl -f --cookie "k=v" -o b ${URL}`],
  ])('treats %s as part of the request', (_flag, command) => {
    expect(extractCurlDownload(command)?.key).toBeDefined()
  })

  it('still names a download that sits first in a chained line', () => {
    expect(extractCurlDownload(`curl -f -o out.json ${URL} && ls`)).toEqual({ url: URL, outputPath: 'out.json' })
  })
})

describe('a repeat download through the Claude Code hooks', () => {
  it('refuses the same line twice', async () => {
    seedFile('out.json')
    const cmd = `curl -f -o ${path.join(root, 'out.json')} ${URL}`
    expect(await secondIsRefused(cmd, cmd)).toBe(true)
  })

  it('refuses the same line with the same header twice', async () => {
    seedFile('out.json')
    const cmd = `curl -f -H "Accept-Language: de" -o ${path.join(root, 'out.json')} ${URL}`
    expect(await secondIsRefused(cmd, cmd)).toBe(true)
  })

  it('forgets a header download whose file is gone, by its keyed record', async () => {
    const file = seedFile('out.json')
    const cmd = `curl -f -H "Accept-Language: de" -o ${file} ${URL}`
    const key = extractCurlDownload(cmd)?.key
    expect(key).toBeDefined()
    const sid = `s-curl-hdr-gone-${process.pid}-${Math.random().toString(36).slice(2)}`
    loadSessionState(sid)
    try {
      await postBashHandler(bashEvent(sid, 'post_tool_use', cmd))
      expect(getCurlDownloadPath(key!)).not.toBeNull()
      fs.rmSync(file)
      expect(preBashHandler(bashEvent(sid, 'pre_tool_use', cmd)).hookType).not.toBe('deny')
      expect(getCurlDownloadPath(key!)).toBeNull()
    } finally {
      saveSessionState(sid)
    }
  })

  it('allows the same address again with a language header and another file', async () => {
    seedFile('out.json')
    const first = `curl -f -o ${path.join(root, 'out.json')} ${URL}`
    const second = `curl -f -H "Accept-Language: de" -o ${path.join(root, 'other.json')} ${URL}`
    expect(await secondIsRefused(first, second)).toBe(false)
  })

  it('allows the same address again with a different header value', async () => {
    seedFile('out.json')
    const first = `curl -f -H "Accept-Language: de" -o ${path.join(root, 'out.json')} ${URL}`
    const second = `curl -f -H "Accept-Language: fr" -o ${path.join(root, 'other.json')} ${URL}`
    expect(await secondIsRefused(first, second)).toBe(false)
  })
})
