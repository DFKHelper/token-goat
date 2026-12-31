/** Four judgements the Bash hooks make about a command line. A `curl -o` run without the fail flag saves an error page as its download, and recording it refused every retry, so only a run carrying `-f`, `--fail` or `--fail-with-body` is recorded and a record ages out. A header-only or ranged fetch is not the whole body, so it is never recalled for a plain fetch. `splitShellSegments` knew no escaped quote inside double quotes, so a branch switch behind an echo of such a text stayed one segment and the index kept the old branch. `deliveredLineNumbers` allocated one number per line of the typed range. Provenance: HAND-DERIVED command lines from the shell rules (POSIX sh quoting; PowerShell treats a backslash as a plain character); flag spellings FORMAT-DERIVED from the curl manual (https://curl.se/docs/manpage.html: -f/--fail/--fail-with-body, -I/--head, -r/--range). Hosts: the Bash hooks run unchanged under Claude Code, Codex and Copilot CLI; the PowerShell split row stands in for the Codex and Copilot CLI shell on Windows. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { curlHasUnsafeFlags, extractCurlDownload, splitShellSegments } from '../src/bash_extractors.js'
import type { HookEvent } from '../src/hook_registry.js'
import { deliveredLineNumbers } from '../src/hooks_bash_commands.js'
import { getDirtyPaths, clearDirtyQueue } from '../src/hooks_index.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { foldPath } from '../src/util.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { indexableDir } from './helpers/temp-config.js'

let root: string

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-curl-dl-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function bashEvent(sid: string, eventName: 'pre_tool_use' | 'post_tool_use', command: string): HookEvent {
  const raw: Record<string, unknown> = { cwd: root, tool_name: 'Bash', tool_input: { command } }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

/** Run `command` once through the post hook, then again through the pre hook, with `out.json` on disk; true when the second run is refused. */
async function repeatIsRefused(command: string, ageMs = 0): Promise<boolean> {
  const file = path.join(root, 'out.json')
  fs.writeFileSync(file, JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `row ${i}` })) }))
  const sid = `s-curl-dl-${process.pid}-${Math.random().toString(36).slice(2)}`
  await asHook(sid, () => postBashHandler(bashEvent(sid, 'post_tool_use', command)))
  if (ageMs > 0) {
    const then = new Date(Date.now() - ageMs)
    fs.utimesSync(file, then, then)
  }
  const again = await asHook(sid, () => preBashHandler(bashEvent(sid, 'pre_tool_use', command)))
  return again.hookType === 'deny'
}

describe('a curl -o download is recorded only when curl fails on an HTTP error', () => {
  const URL = 'https://example.invalid/data.json'

  it.each(['-sS', '-sSL', '-s', ''])('a run without a fail flag (%s) is not recorded, so its retry is allowed', async (flags) => {
    expect(await repeatIsRefused(`curl ${flags} -o out.json ${URL}`.replace('  ', ' '))).toBe(false)
  })

  it.each(['-fsS', '-sSf', '-sfL', '--fail', '--fail-with-body'])('a run with %s is recorded and its repeat refused', async (flag) => {
    expect(await repeatIsRefused(`curl ${flag} -o out.json ${URL}`)).toBe(true)
  })

  it('--fail-early is not the fail flag', async () => {
    expect(await repeatIsRefused(`curl --fail-early -o out.json ${URL}`)).toBe(false)
  })

  it('a record whose saved file is older than a day no longer refuses the retry', async () => {
    const day = 24 * 60 * 60 * 1000
    expect(await repeatIsRefused(`curl -fsS -o out.json ${URL}`, 2 * day)).toBe(false)
  })

  it('extractCurlDownload still names the download for the recall lookup', () => {
    expect(extractCurlDownload(`curl -fsS -o out.json ${URL}`)).toEqual({ url: URL, outputPath: 'out.json' })
  })
})

describe('curlHasUnsafeFlags covers header-only and ranged fetches', () => {
  it.each([
    'curl -I https://example.com/a',
    'curl --head https://example.com/a',
    'curl -sI https://example.com/a',
    'curl -sSIL https://example.com/a',
    'curl -r 0-99 https://example.com/a',
    'curl -r0-99 https://example.com/a',
    'curl --range 0-99 https://example.com/a',
    'curl --range=0-99 https://example.com/a',
    'curl -sr 0-99 https://example.com/a',
  ])('%s is not a plain fetch', (cmd) => {
    expect(curlHasUnsafeFlags(cmd)).toBe(true)
  })

  it.each([
    'curl https://example.com/a',
    'curl -sSL https://example.com/a',
    'curl -fsS --retry 3 https://example.com/a',
    'curl --header "X-A: b" https://example.com/a',
    'curl -H "X-A: b" -o result.json https://example.com/a',
    'curl -fsSLo report.json https://example.com/a',
  ])('%s stays a plain fetch', (cmd) => {
    expect(curlHasUnsafeFlags(cmd)).toBe(false)
  })
})

describe('curlHasUnsafeFlags reads short flags one letter at a time', () => {
  // Provenance: FORMAT-DERIVED from the curl manual (https://curl.se/docs/manpage.html): -X/-d/-F/-T/-u/-U take a value, a bundle may end in one, the value may be glued to it; -s -S -f -L -k -v -g -G -i -N -O -J -Z -# are switches; -o -A -e -m -w -D -C -b -c take a value that is not a request body; -I and -r differ from -i and -R.
  it.each([
    'curl -sX POST https://example.com/a',
    'curl -fsSX POST https://example.com/a',
    'curl -XPOST https://example.com/a',
    'curl -fsSXDELETE https://example.com/a',
    "curl -sSd '{}' https://example.com/a",
    'curl -dfoo=bar https://example.com/a',
    'curl -su name:pw https://example.com/a',
    'curl -sFfile=@a.txt https://example.com/a',
    'curl -sT up.bin https://example.com/a',
    'curl -sU proxyuser:pw https://example.com/a',
    'curl -sSL -o out.json -sd x https://example.com/a',
    'curl -sSZ https://example.com/a -fsSX PUT',
    'curl -sSq https://example.com/a',
    'curl -sX PURGE https://example.com/a',
    'curl -sX $METHOD https://example.com/a',
    'curl -s https://example.com/a | curl -sX POST https://example.com/b',
  ])('%s is not a plain fetch', (cmd) => {
    expect(curlHasUnsafeFlags(cmd)).toBe(true)
  })

  it.each([
    'curl -fsSL -o out.json https://example.com/a',
    'curl -fsSX GET -o out.json https://example.com/a',
    'curl -fsSiL https://example.com/a',
    'curl -fsSR -o out.json https://example.com/a',
    'curl -sSA agent -o out.json https://example.com/a',
    'curl -sSAagent https://example.com/a',
    'curl -sSL -m 30 -w %{http_code} -O https://example.com/a',
    'curl -sSD hdr.txt -o out.json https://example.com/a',
    'curl -sSL --retry 3 -e https://example.com/ https://example.com/a',
    'curl -s https://example.com/a | jq -r .name',
    'curl -s https://example.com/a | head -n 5 && tail -q log.txt',
  ])('%s stays a plain fetch', (cmd) => {
    expect(curlHasUnsafeFlags(cmd)).toBe(false)
  })

  it('a repeated bundled POST download is allowed through', async () => {
    expect(await repeatIsRefused('curl -fsSX POST -o out.json https://example.invalid/data.json')).toBe(false)
  })

  it('a repeated bundled plain download is still refused', async () => {
    expect(await repeatIsRefused('curl -fsSL -o out.json https://example.invalid/data.json')).toBe(true)
  })
})

describe('splitShellSegments knows the escaped quote inside double quotes', () => {
  it('splits a branch switch off an echo of text holding an escaped double quote', () => {
    expect(splitShellSegments('echo "say \\"hi\\"" && git checkout other')).toEqual(['echo "say \\"hi\\""', 'git checkout other'])
  })

  it('keeps an operator inside the double quotes in its segment', () => {
    expect(splitShellSegments('echo "a \\" && b" ; ls')).toEqual(['echo "a \\" && b"', 'ls'])
  })

  it('a backslash before the closing single quote still closes it', () => {
    expect(splitShellSegments("echo 'a\\' && git checkout other")).toEqual(["echo 'a\\'", 'git checkout other'])
  })

  it('in PowerShell a quoted folder ending in a backslash still splits at the semicolon', () => {
    expect(splitShellSegments('Set-Location "C:\\work\\"; git checkout other', 'powershell')).toEqual(['Set-Location "C:\\work\\"', 'git checkout other'])
    // HAND-DERIVED: a PowerShell backslash is a path separator, so the `;` after an unquoted trailing backslash still splits.
    expect(splitShellSegments('ls C:\\x\\;Remove-Item y', 'powershell')).toEqual(['ls C:\\x\\', 'Remove-Item y'])
    expect(splitShellSegments('ls C:\\x\\;Remove-Item y')).toEqual(['ls C:\\x\\;Remove-Item y'])
  })
})

describe('a branch switch behind an echo with an escaped quote reaches the reindex queue', () => {
  it('the post hook enqueues the file the switch rewrote', async () => {
    const repo = indexableDir()
    const git = (...args: string[]): void => {
      const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.email=t@t.t', '-c', 'user.name=t', '-c', 'maintenance.auto=false', ...args], { cwd: repo, encoding: 'utf8' })
      expect(r.status, `git ${args.join(' ')} failed: ${r.stderr}`).toBe(0)
    }
    fs.writeFileSync(path.join(repo, 'lib.ts'), 'export function alphaSym(): number {\n  return 1\n}\n')
    git('init', '-q')
    git('add', '-A')
    git('commit', '-qm', 'alpha')
    git('checkout', '-qb', 'feature')
    fs.writeFileSync(path.join(repo, 'lib.ts'), 'export function betaSym(): number {\n  return 2\n}\n')
    git('commit', '-qam', 'beta')
    git('checkout', '-q', '-')
    git('checkout', '-q', 'feature')
    clearDirtyQueue()
    const command = 'echo "switching to \\"feature\\"" && git checkout feature'
    const event = makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: 'escaped-quote-switch', raw: { tool_name: 'Bash', tool_input: { command }, tool_response: '', cwd: repo } })
    await postBashHandler(event)
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('lib.ts', repo)))
  })
})

describe('deliveredLineNumbers stops at the output line count', () => {
  it('a huge end line allocates one number per delivered line', () => {
    const nums = deliveredLineNumbers("sed -n '50,5000000p' src/x.ts", 3)
    expect(nums).toEqual([50, 51, 52])
  })

  it('a short range keeps its own numbers and pads to the output', () => {
    expect(deliveredLineNumbers("sed -n '10,12p' src/x.ts", 3)).toEqual([10, 11, 12])
    expect(deliveredLineNumbers("sed -n '10,11p' src/x.ts", 3)).toEqual([10, 11, 12])
  })
})
