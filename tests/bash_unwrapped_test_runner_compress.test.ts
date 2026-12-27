// An unwrapped command reaches the post hook when the pre hook could not wrap it (VS Code's run_in_terminal, a missing shell). Commit 89bd7152 let every such command with a matching filter be compressed there, which returned before the build, monitoring, cat and curl caches below it ran: a repeat `pytest` lost its recall hint and a `cargo build` was rewritten instead of cached. Compression is now limited to test runners and `git diff`, and a compressed test run keeps its recall mapping.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getBashOutput } from '../src/bash_output_cache.js'
import type { HookEvent } from '../src/hook_registry.js'
import { bashRecallKey } from '../src/hooks_bash_commands.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { getBashOutputId } from '../src/session.js'
import { makeHookEvent } from './helpers/hook-event.js'

// HAND-DERIVED: the `  Passed <name>` line shape of `dotnet test`'s console logger, the same shape tests/tool_filters_build.test.ts feeds DotnetFilter; 200 lines so the body clears the recall floor and the filter's collapse clears the net-savings gate.
const DOTNET_TEST = Array.from({ length: 200 }, (_, i) => `  Passed Service.Tests.Case_${i} [1 ms]`).join('\n') + '\nTest Run Successful.\nTotal tests: 200\n     Passed: 200\n'
// HAND-DERIVED: cargo's `   Compiling <crate> v<version>` progress lines, which CargoFilter collapses, so the pre-fix branch rewrote this build instead of caching it.
const CARGO_BUILD = Array.from({ length: 200 }, (_, i) => `   Compiling crate-part${i} v0.1.${i}`).join('\n') + '\n    Finished dev [unoptimized + debuginfo] target(s) in 9.10s\n'

let savedHarness: string | undefined

beforeEach(() => {
  savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
})

afterEach(() => {
  if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
})

function postEvent(command: string, output: string, exitCode?: number): HookEvent {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId: 'unwrapped-test-runner',
    agentId: undefined,
    raw: {
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: exitCode === undefined ? output : { output, exit_code: exitCode },
    },
  })
}

describe('post-hook compression of unwrapped commands', () => {
  it('compresses an unwrapped dotnet test run and keeps its recall mapping', async () => {
    const cmd = 'dotnet test'
    const result = await postBashHandler(postEvent(cmd, DOTNET_TEST))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') return
    expect(result.updatedOutput).toContain('Test Run Successful')
    expect(result.updatedOutput).not.toContain('Case_0 [1 ms]')
    const id = getBashOutputId(bashRecallKey(cmd, null))
    expect(id).not.toBeNull()
    expect(result.updatedOutput).toContain(`bash-output ${id!} --full`)
    expect(getBashOutput(id!)?.output).toBe(DOTNET_TEST)
  })

  it('compresses failed unwrapped test output and distills only external frames', async () => {
    const cmd = 'jest --runInBand'
    const output = [
      ...Array.from({ length: 200 }, (_, i) => `PASS src/generated_${i}.test.ts`),
      'FAIL src/service.test.ts',
      '  Error: expected value',
      '    at serviceFailure (src/service.ts:12:3)',
      '    at runTest (C:\\repo\\node_modules\\jest-runner\\build\\index.js:20:5)',
      '',
      'Test Suites: 1 failed, 200 passed',
      'Tests: 1 failed, 200 passed',
    ].join('\n')

    const result = await postBashHandler(postEvent(cmd, output, 1))

    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') return
    expect(result.updatedOutput).toContain('serviceFailure (src/service.ts:12:3)')
    expect(result.updatedOutput).not.toContain('jest-runner')
    expect(result.updatedOutput).toContain('collapsed 1 external stack frame')
  })

  it('recognizes and compresses a failed unwrapped node --test run', async () => {
    const cmd = 'node --test'
    const output = [
      ...Array.from({ length: 200 }, (_, i) => `✔ passing test ${i}`),
      '✖ test at tests/service.test.js:1:1',
      'AssertionError: expected value',
      '    at serviceFailure (file:///repo/src/service.js:12:3)',
      '    at TestContext.<anonymous> (node:internal/test_runner/test:800:12)',
      'ℹ tests 201',
      'ℹ pass 200',
      'ℹ fail 1',
    ].join('\n')

    const result = await postBashHandler(postEvent(cmd, output, 1))

    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') return
    expect(result.updatedOutput).toContain('serviceFailure (file:///repo/src/service.js:12:3)')
    expect(result.updatedOutput).not.toContain('node:internal')
    expect(result.updatedOutput).toContain('collapsed 1 external stack frame')
    expect(result.updatedOutput).toContain('ℹ fail 1')
  })

  it('shortens an unwrapped cargo build, keeping its warning line and a recall mapping', async () => {
    const cmd = 'cargo build'
    const output = CARGO_BUILD.replace('    Finished', 'warning: unused variable: `keepme`\n    Finished')
    const result = await postBashHandler(postEvent(cmd, output))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') return
    expect(result.updatedOutput).toContain('warning: unused variable: `keepme`')
    expect(result.updatedOutput).not.toContain('crate-part100 v')
    const id = getBashOutputId(bashRecallKey(cmd, null))
    expect(id).not.toBeNull()
    expect(getBashOutput(id!)?.output).toBe(output)
  })
})

// HAND-DERIVED: 300 `commit <sha>` lines in `git log`'s default shape, plus one line the shortening must keep.
const GIT_LOG = Array.from({ length: 300 }, (_, i) => `commit ${String(i).padStart(40, 'a')}\nAuthor: A <a@example.test>\nDate:   Mon Jan 1 00:00:00 2024\n\n    change number ${i}\n`).join('\n')
// HAND-DERIVED: a successful build that still prints an error-shaped line the model must see.
const NPM_BUILD = Array.from({ length: 300 }, (_, i) => `transforming module ${i}`).join('\n') + '\nERROR in ./src/keepme.ts Module not found\nbuild finished\n'

describe('post-hook shortening of a lone command the pre hook could not wrap', () => {
  for (const harness of ['copilot_cli', 'opencode', 'claudecode']) {
    it(`shortens a lone git log on ${harness}`, async () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = harness
      const result = await postBashHandler(postEvent('git log', GIT_LOG))
      expect(result.hookType).toBe('rewriteOutput')
      if (result.hookType !== 'rewriteOutput') return
      expect(result.updatedOutput.length).toBeLessThan(GIT_LOG.length)
      expect(result.updatedOutput).toContain('bash-output')
    })

    it(`shortens a lone npm run build on ${harness} and keeps its error line`, async () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = harness
      const result = await postBashHandler(postEvent('npm run build', NPM_BUILD))
      expect(result.hookType).toBe('rewriteOutput')
      if (result.hookType !== 'rewriteOutput') return
      expect(result.updatedOutput).toContain('ERROR in ./src/keepme.ts Module not found')
      expect(result.updatedOutput).toContain('build finished')
      expect(result.updatedOutput.length).toBeLessThan(NPM_BUILD.length)
    })
  }

  it('keeps a failed lone build whole', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    const result = await postBashHandler(postEvent('npm run build', NPM_BUILD, 1))
    expect(result.hookType).not.toBe('rewriteOutput')
  })

  it('does not shorten a lone file read or a curl on a host that refuses the wrapper', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    const body = Array.from({ length: 400 }, (_, i) => `line ${i} of the file`).join('\n')
    const cat = await postBashHandler(postEvent('cat notes.txt', body))
    expect(cat.hookType === 'rewriteOutput' && cat.updatedOutput.includes('compress')).toBe(false)
    const curl = await postBashHandler(postEvent('curl -s https://example.test/api/items', body))
    expect(curl.hookType).not.toBe('rewriteOutput')
  })

  it('never shortens a command that ran inside the wrapper twice', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    const result = await postBashHandler(postEvent('token-goat compress -c "npm run build"', NPM_BUILD))
    expect(result.hookType).not.toBe('rewriteOutput')
  })

  it('books nothing on a host that drops a rewritten result', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'vscode'
    const result = await postBashHandler(postEvent('git log', GIT_LOG))
    expect(result.hookType).not.toBe('rewriteOutput')
  })
})
