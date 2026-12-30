/** A search piped into a filter that only reads asks for no project sweep, and every filter form that writes a file still does. PROVENANCE: the sort and uniq option lists are CAPTURE of `sort --help` (GNU coreutils 8.32) and `uniq --help` as run on the machine that wrote the tests; the jq options are CAPTURE of `jq --help` (jq-1.8.2), which lists no option that writes a file; the Claude Code Bash envelope is FORMAT-DERIVED from https://code.claude.com/docs/en/hooks.md (tool_input.command, tool_response.exit_code, cwd) and the Copilot envelope shape is copied from tests/shell_write_requests.test.ts shellCall (FORMAT-DERIVED from tests/fixtures/copilot_cli_1_0_88/C6-006-postToolUse-powershell.json). */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { tempConfigPath } from './helpers/temp-config.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, dataDir: () => _testDataDir }
})

const _testConfigPath = tempConfigPath('tg-shell-write-sorted-config.toml')
const _testDataDir = mkdtempSync(join(tmpdir(), 'tg-shell-write-sorted-'))

import { postBashHandler } from '../src/hooks_bash_post.js'
import { parseReconcileRequests, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { clearDirtyQueue } from '../src/hooks_index.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { foldPath } from '../src/util.js'
import { segmentMayWriteFiles } from '../src/shell_writes.js'

function reconcileRequests(): string[] {
  try {
    return parseReconcileRequests(readFileSync(reconcileRequestPathFor(_testDataDir), 'utf8')).map((d) => foldPath(normalizePath(d)))
  } catch {
    return []
  }
}

function shellCall(command: string, cwd: string, shape: 'claude' | 'copilot'): HookEvent {
  const toolInput = shape === 'copilot' ? { command, description: 'run', initial_wait: 30, mode: 'sync', shellId: 'synthetic-shell' } : { command }
  const toolResponse = shape === 'copilot' ? { resultType: 'success', textResultForLlm: 'done\n<shellId: 0 completed with exit code 0>' } : { stdout: 'done', stderr: '', exit_code: 0 }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: 'shell-write-sorted-session', raw: { tool_name: 'Bash', tool_input: toolInput, tool_response: toolResponse, cwd } })
}

const dirs: string[] = []
function repo(): string {
  const dir = gitRepoWithCommit()
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  rmSync(reconcileRequestPathFor(_testDataDir), { force: true })
})

afterEach(() => {
  clearModuleCaches()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const hosts: Array<'claude' | 'copilot'> = ['claude', 'copilot']

describe('a search piped into a filter asks for no project sweep', () => {
  it.each(hosts.flatMap((host) => ['rg x | sort', 'rg x | sort -u | uniq -c', 'rg x | cut -d: -f1 | sort', 'rg -o x | tr a-z A-Z', 'rg x | nl -ba', 'rg x | jq -R .'].map((c) => [host, c] as const)))('%s: %s', async (host, command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, host))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })

  it.each(hosts.flatMap((host) => ['rg x | sort -o out.txt', 'rg x | sort --output=out.txt', 'rg x | uniq - out.txt', 'rg x | sort > out.txt'].map((c) => [host, c] as const)))('%s: %s still asks for one', async (host, command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, host))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('what segmentMayWriteFiles says of a filter segment', () => {
  it.each([
    'sort', 'sort -u -k2', 'sort -n -r -t: -k2', 'sort --reverse --numeric-sort', 'sort 2>/dev/null', 'uniq', 'uniq -c', 'uniq in.txt', 'uniq -c in.txt',
    'cut -d, -f1', 'cut -d, -f1 in.csv', 'tr a-z A-Z', 'tr -d x', 'jq .a data.json', "jq -r '.a' data.json", 'jq --arg k v .a data.json', 'jq -f filter.jq data.json', 'nl -ba in.txt',
  ])('%s writes nothing', (segment) => {
    expect(segmentMayWriteFiles(segment)).toBe(false)
  })

  it.each([
    'sort -o out.txt', 'sort -oout.txt', 'sort -of', 'sort -uo out.txt', 'sort -n -o out.txt in.txt', 'sort --output=out.txt', 'sort --output out.txt', 'sort --out=out.txt', 'sort --o out.txt',
    'sort --compress-program=gzip', 'sort --compress-program gzip', 'sort --comp=gzip', 'sort --co gzip',
    'uniq in.txt out.txt', 'uniq -c in.txt out.txt', 'uniq - out.txt',
    'sort in.txt > out.txt', 'sort in.txt >> out.txt', 'uniq in.txt > out.txt', 'cut -d, -f1 in.csv > out.csv', 'tr a b > out.txt', 'jq . in.json > out.json', 'nl in.txt > out.txt', 'jq . in.json >out.json',
  ])('%s may write', (segment) => {
    expect(segmentMayWriteFiles(segment)).toBe(true)
  })
})
