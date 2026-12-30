import { execSync, spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { dataDir } from '../src/constants.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { BUNDLE, runCli, type RunResult } from './helpers/bundle.js'
import { runBatched, stopBatchCli } from './helpers/batch-cli.js'
import { indexableDir } from './helpers/temp-config.js'

// Batched against one long-lived bundle process (see tests/text_commands.test.ts for the same pattern and tests/batch_serve_equivalence.test.ts for the byte-for-byte equivalence guard). Calls carrying stdin still spawn for real: the batch protocol passes argv, cwd and env, not a stdin stream.
async function run(args: string[], input?: string): Promise<RunResult> {
  if (input !== undefined) {
    return runCli(args, input)
  }
  return runBatched(args)
}

function replaceB64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

// The dirty queue the real CLI appends to, read from the same isolated data dir the batched bundle uses.
function dirtyQueueText(): string {
  const queue = dirtyQueuePathFor(dataDir())
  return fs.existsSync(queue) ? fs.readFileSync(queue, 'utf8') : ''
}

describe('token-goat CLI', () => {
  afterAll(stopBatchCli)

  it('version exits 0 and prints a semver-ish string', async () => {
    const r = await run(['version'])
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
  }, 30000)

  it('symbol --help exits 0', async () => {
    const r = await run(['symbol', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('symbol')
  }, 30000)

  it('install --help exits 0', async () => {
    const r = await run(['install', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout.toLowerCase()).toContain('install')
  }, 30000)

  it('stats --help exits 0', async () => {
    const r = await run(['stats', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('stats')
  }, 30000)

  // HAND-DERIVED: the null totals and the reason string come from GLOBAL_DB_MISSING_REASON in src/stats.ts, which applies when global.db does not exist yet, as in a fresh isolated home.
  it('stats --json in a fresh home publishes null totals with the reason', async () => {
    const r = await run(['stats', '--json'])
    expect(r.status).toBe(0)
    const output = JSON.parse(r.stdout)
    expect(output.total_events).toBeNull()
    expect(output.total_bytes_saved).toBeNull()
    expect(output.total_tokens_saved).toBeNull()
    expect(output.db_missing).toBe(true)
    expect(typeof output.totals_unknown_reason).toBe('string')
    expect(output.totals_unknown_reason.length).toBeGreaterThan(0)
  }, 30000)

  it('context-stats --help exits 0', async () => {
    const r = await run(['context-stats', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('context')
  }, 30000)

  it('context-stats --json outputs valid JSON', async () => {
    const r = await run(['context-stats', '--json'])
    expect(r.status).toBe(0)
    const output = JSON.parse(r.stdout)
    expect(typeof output.total_tokens).toBe('number')
  }, 30000)

  it('hook pre_tool_use with empty stdin exits 0 and writes {} to stdout', async () => {
    const r = await run(['hook', 'pre_tool_use'], '')
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('{}')
  }, 30000)

  // Qwen Code's bridge (src/bridges/qwen_install.ts) writes a bare command string into ~/.qwen/settings.json with no ambient env var of its own for detectHarness() to key off, unlike pi.ts/copilot_cli.ts which set process.env.TOKEN_GOAT_HARNESS_OVERRIDE directly in-process. It self-identifies via this --harness flag instead. This confirms the flag doesn't break the hook relay path (exit 0, valid JSON) exactly as the flag-less form above does.
  it('hook pre_tool_use --harness qwen with empty stdin exits 0 and writes {} to stdout', async () => {
    const r = await run(['hook', 'pre_tool_use', '--harness', 'qwen'], '')
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('{}')
  }, 30000)

  // The `hook` command's --harness flag has no CLI-visible output of its own (relay() emits the same {} regardless of resolved harness for empty stdin, and 'qwen' has no per-harness wire-format reshaping or auto-trigger-multiplier entry to diff against -- see src/hooks_cli.ts's normalizePayload/harnessForNormalization and src/compact.ts's HARNESS_MULTIPLIER_DEFAULTS). So this pins down the two halves of the fix directly instead of relying on an indirect CLI side effect: 1. cmdHook actually forwards --harness into process.env.TOKEN_GOAT_HARNESS_OVERRIDE before calling relay() (asserted against the real source, the same pattern tests/bridges_status.test.ts already uses to pin a specific line of bridge source). 2. detectHarness() (src/bridges/registry.ts), which relay() depends on, actually resolves that override to 'qwen' -- and takes priority over every ambient env-var signal, which is exactly why this override mechanism is a valid substitute for an ambient signal Qwen Code itself never sets.
  it('the --harness flag is wired: cmdHook sets TOKEN_GOAT_HARNESS_OVERRIDE from it, and detectHarness() resolves that override to \'qwen\' ahead of any ambient signal', async () => {
    const cliSrc = fs.readFileSync(path.join(BUNDLE, '..', '..', 'src', 'cli.ts'), 'utf8')
    expect(cliSrc).toMatch(/process\.env\[ENV_KEYS\.HARNESS_OVERRIDE\]\s*=\s*opts\.harness/)

    const { detectHarness } = await import('../src/bridges/registry.js')
    const saved = { ...process.env }
    try {
      // An ambient signal that would resolve to 'gemini' if the override were absent or ignored.
      process.env['GEMINI_API_KEY'] = 'fake-key-for-test'
      delete process.env['ANTHROPIC_API_KEY']
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'qwen'
      expect(detectHarness()).toBe('qwen')
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key]
      }
      Object.assign(process.env, saved)
    }
  }, 30000)

  it('bash-output exits 1 for missing ID', async () => {
    const r = await run(['bash-output', 'nonexistent-id'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('no cached bash output')
    expect(r.stderr).toContain('--file')
  }, 30000)

  it('skill-list --help exits 0', async () => {
    const r = await run(['skill-list', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('skill')
  }, 30000)

  it('skill-body exits 1 for missing skill', async () => {
    const r = await run(['skill-body', 'nonexistent-skill'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('not found')
  }, 30000)

  it('write-file --from validates TOKEN_GOAT_MAX_STDIN_MB', () => {
    const srcFile = path.join(os.tmpdir(), `tg-src-${Date.now()}.txt`)
    const destFile = path.join(os.tmpdir(), `tg-dest-${Date.now()}.txt`)
    fs.writeFileSync(srcFile, 'test content')
    try {
      const res = spawnSync(process.execPath, [BUNDLE, 'write-file', destFile, '--from', srcFile], {
        env: { ...process.env, TOKEN_GOAT_MAX_STDIN_MB: 'invalid' },
        encoding: 'utf8',
      })
      expect(res.status).not.toBe(0)
      expect((res.stderr ?? '').toLowerCase()).toContain('positive integer')
    } finally {
      try { fs.unlinkSync(srcFile) } catch { /* ok */ }
      try { fs.unlinkSync(destFile) } catch { /* ok */ }
    }
  }, 30000)

  it('write-file --from exceeding size limit quotes the source path via the shared readFileBoundedRaw helper (regression: cmdWriteFile used to re-inline this check with drifted wording -- "--from source exceeds..." instead of quoting the actual path)', () => {
    const srcFile = path.join(os.tmpdir(), `tg-wf-toolarge-${Date.now()}.bin`)
    const destFile = path.join(os.tmpdir(), `tg-wf-toolarge-dest-${Date.now()}.bin`)
    fs.writeFileSync(srcFile, Buffer.alloc(2 * 1024 * 1024, 0x41))
    try {
      const res = spawnSync(process.execPath, [BUNDLE, 'write-file', destFile, '--from', srcFile], {
        env: { ...process.env, TOKEN_GOAT_MAX_STDIN_MB: '1' },
        encoding: 'utf8',
      })
      expect(res.status).not.toBe(0)
      expect(res.stderr).toContain(`--from "${srcFile}" exceeds size limit`)
    } finally {
      try { fs.unlinkSync(srcFile) } catch { /* ok */ }
      try { fs.unlinkSync(destFile) } catch { /* ok */ }
    }
  }, 30000)

  it('changed --help exits 0', async () => {
    const r = await run(['changed', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('changed')
  }, 30000)

  it('bash-output --file reads from a file path', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-test-${Date.now()}.txt`)
    fs.writeFileSync(tmpFile, 'line one\nline two\nline three\n')
    try {
      const r = await run(['bash-output', '--file', tmpFile])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('line one')
      expect(r.stdout).toContain('line three')
    } finally {
      fs.unlinkSync(tmpFile)
    }
  }, 30000)

  it('bash-output --file --grep filters lines', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-test-${Date.now()}.txt`)
    fs.writeFileSync(tmpFile, 'test passed\ntest failed\ntest skipped\n')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', 'passed'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('passed')
      expect(r.stdout).not.toContain('failed')
    } finally {
      fs.unlinkSync(tmpFile)
    }
  }, 30000)

  it('bash-output --file --grep with -E prefix normalizes pattern', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-test-${Date.now()}.txt`)
    fs.writeFileSync(tmpFile, 'test passed\ntest failed\nerror here\n')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', '-E passed|failed'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('passed')
      expect(r.stdout).toContain('failed')
      expect(r.stdout).not.toContain('error')
    } finally {
      fs.unlinkSync(tmpFile)
    }
  }, 30000)

  it('bash-output --file --grep --max-matches caps matching lines', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-maxmatch-${Date.now()}.txt`)
    const lines = Array.from({ length: 10 }, (_, i) => `MATCH line ${i}`).join('\n')
    fs.writeFileSync(tmpFile, lines, 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', 'MATCH', '--max-matches', '3'])
      expect(r.status).toBe(0)
      // Provenance: CAPTURE. Real run of this bundle (bash-output --file --grep MATCH --max-matches 2 over four MATCH lines) printed the fenced body on stdout and the notice on stderr; before the fix the notice sat inside the fence as `&#91;token-goat: showing first ...`.
      const notice = '[token-goat: showing first 3 of 10 matching lines; raise --max-matches for more]'
      expect(r.stdout).not.toContain('showing first')
      expect(r.stdout).not.toContain('&#91;token-goat')
      expect(r.stderr).toContain(notice)
      expect(r.stdout).toContain('MATCH line 0')
      expect(r.stdout).toContain('MATCH line 2')
      expect(r.stdout).not.toContain('MATCH line 9')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --grep --max-matches 0 shows zero matching lines instead of unlimited', async () => {
    // Regression: --max-matches was bare-parsed and only applied `cap > 0`, so an explicit 0 silently fell through to "no cap" and printed every matching line.
    const tmpFile = path.join(os.tmpdir(), `tg-maxmatch-zero-${Date.now()}.txt`)
    const lines = Array.from({ length: 10 }, (_, i) => `MATCH line ${i}`).join('\n')
    fs.writeFileSync(tmpFile, lines, 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', 'MATCH', '--max-matches', '0'])
      expect(r.status).toBe(0)
      expect(r.stdout).not.toContain('MATCH line')
      expect(r.stdout).not.toContain('showing first')
      expect(r.stderr).toContain('[token-goat: showing first 0 of 10 matching lines')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --grep --max-matches abc errors instead of silently applying no cap', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-maxmatch-nan-${Date.now()}.txt`)
    const lines = Array.from({ length: 10 }, (_, i) => `MATCH line ${i}`).join('\n')
    fs.writeFileSync(tmpFile, lines, 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', 'MATCH', '--max-matches', 'abc'])
      expect(r.status).toBe(1)
      expect(r.stdout).not.toContain('MATCH line')
      expect(r.stderr).toContain('--max-matches')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --grep --max-matches -2 errors instead of silently applying no cap', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-maxmatch-neg-${Date.now()}.txt`)
    const lines = Array.from({ length: 10 }, (_, i) => `MATCH line ${i}`).join('\n')
    fs.writeFileSync(tmpFile, lines, 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', 'MATCH', '--max-matches', '-2'])
      expect(r.status).toBe(1)
      expect(r.stdout).not.toContain('MATCH line')
      expect(r.stderr).toContain('--max-matches')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --full returns every line with no elision (the blob store is lossless, so exactly one flag must expose it that way -- an elision marker elsewhere that points a reader at a cached id is only honest if this holds)', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-full-noelide-${Date.now()}.txt`)
    const lines = Array.from({ length: 200 }, (_, i) => `LINE ${i + 1}`).join('\n')
    fs.writeFileSync(tmpFile, lines, 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--full'])
      expect(r.status).toBe(0)
      expect(r.stdout).not.toContain('...(elided lines ')
      expect(r.stdout).toContain('LINE 1')
      expect(r.stdout).toContain('LINE 100')
      expect(r.stdout).toContain('LINE 200')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --grep clips an over-long matching line to a window centred on the match instead of shipping it whole (HAND-DERIVED: a matching line built by string repetition, independent of the clip implementation)', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-grep-longline-${Date.now()}.txt`)
    const longLine = 'X'.repeat(6000) + ' MATCH_TARGET'
    fs.writeFileSync(tmpFile, `short line\n${longLine}\nanother short\n`, 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', 'MATCH_TARGET'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('MATCH_TARGET')
      expect(r.stdout.length).toBeLessThan(longLine.length)
      expect(r.stdout).toMatch(/chars elided/)
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --grep alone (no --head/--tail) still applies default elision on a large match set', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-grep-only-elide-${Date.now()}.txt`)
    const lines = Array.from({ length: 200 }, (_, i) => `MATCH line ${i + 1}`).join('\n')
    fs.writeFileSync(tmpFile, lines, 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--grep', 'MATCH'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('...(elided lines ')
      expect(r.stdout).toContain('MATCH line 1')
      expect(r.stdout).toContain('MATCH line 200')
      expect(r.stdout).not.toContain('MATCH line 100')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --transcript keeps only assistant text from a JSONL transcript', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-transcript-${Date.now()}.jsonl`)
    const jsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'do it' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'HIDDEN' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'inspecting the file' }, { type: 'tool_use', name: 'Read' }] } }),
      'corrupt line not json',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'the answer is 42' }] } }),
    ].join('\n')
    fs.writeFileSync(tmpFile, jsonl + '\n', 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--transcript'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('inspecting the file')
      expect(r.stdout).toContain('the answer is 42')
      expect(r.stdout).not.toContain('HIDDEN')
      expect(r.stdout).not.toContain('do it')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output --file --transcript with --grep composes after transcript extraction', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-transcript-grep-${Date.now()}.jsonl`)
    const jsonl = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'alpha line' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'beta line' }] } }),
    ].join('\n')
    fs.writeFileSync(tmpFile, jsonl + '\n', 'utf8')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--transcript', '--grep', 'beta'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('beta line')
      expect(r.stdout).not.toContain('alpha line')
    } finally {
      fs.rmSync(tmpFile, { force: true })
    }
  }, 30000)

  it('bash-output with no id and no --file exits 1', async () => {
    const r = await run(['bash-output'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('provide an <id> or --file')
  }, 30000)

  it.skipIf(process.platform === 'win32')('bash-output --file rejects a FIFO (special file)', async () => {
    const tmpDir = os.tmpdir()
    const fifo = path.join(tmpDir, `tg-bo-fifo-${Date.now()}`)
    try {
      execSync(`mkfifo ${JSON.stringify(fifo)}`)
    } catch {
      return
    }
    try {
      const r = await run(['bash-output', '--file', fifo])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('special file')
    } finally {
      fs.rmSync(fifo, { force: true })
    }
  }, 30000)

  it.skipIf(process.platform === 'win32')('grep on a FIFO exits 1 with a named error instead of blocking', async () => {
    const tmpDir = os.tmpdir()
    const fifo = path.join(tmpDir, `tg-grep-fifo-${Date.now()}`)
    execSync(`mkfifo ${JSON.stringify(fifo)}`)
    try {
      const r = await run(['grep', 'needle', fifo])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('Not a regular file')
    } finally {
      fs.rmSync(fifo, { force: true })
    }
  }, 30000)

  it('bash-output --head and --tail together applies elision', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-test-${Date.now()}.txt`)
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`)
    fs.writeFileSync(tmpFile, lines.join('\n') + '\n')
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--head', '5', '--tail', '10'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('line 1')
      expect(r.stdout).toContain('line 5')
      expect(r.stdout).toContain('...(elided lines ')
      expect(r.stdout).toContain('line 200')
      expect(r.stdout).not.toContain('line 100')
    } finally {
      fs.unlinkSync(tmpFile)
    }
  }, 30000)

  it('bash-output --head and --tail does not apply elision when output size would not shrink', async () => {
    const tmpFile = path.join(os.tmpdir(), `tg-test-edge-${Date.now()}.txt`)
    const lines = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`)
    fs.writeFileSync(tmpFile, lines.join('\n'))
    try {
      const r = await run(['bash-output', '--file', tmpFile, '--head', '5', '--tail', '10'])
      expect(r.status).toBe(0)
      expect(r.stdout).not.toContain('...(elided lines ')
      expect(r.stdout).toContain('line 1')
      expect(r.stdout).toContain('line 16')
    } finally {
      fs.unlinkSync(tmpFile)
    }
  }, 30000)

  it('write-file --b64 writes decoded bytes', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-${Date.now()}.txt`)
    const content = 'hello ```world``` and """quotes""" and $VAR'
    const b64 = Buffer.from(content, 'utf8').toString('base64')
    try {
      const r = await run(['write-file', tmp, '--b64', b64])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp, 'utf8')).toBe(content)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file --from copies source bytes exactly', async () => {
    const src = path.join(os.tmpdir(), `tg-wf-src-${Date.now()}.txt`)
    const dst = path.join(os.tmpdir(), `tg-wf-dst-${Date.now()}.txt`)
    const content = '#!/bin/sh\necho `date`\n'
    fs.writeFileSync(src, content, 'utf8')
    try {
      const r = await run(['write-file', dst, '--from', src])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(dst, 'utf8')).toBe(content)
    } finally {
      fs.rmSync(src, { force: true })
      fs.rmSync(dst, { force: true })
    }
  })

  it('write-file --help exits 0', async () => {
    const r = await run(['write-file', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('write-file')
  })

  it('write-file stdin writes exact bytes', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-stdin-${Date.now()}.txt`)
    const content = 'stdin content with ```backticks``` and $VAR'
    try {
      const r = await run(['write-file', tmp], content)
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp, 'utf8')).toBe(content)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  // PROVENANCE HAND-DERIVED: the rule is stated in the task brief (a file that holds text is kept when no text arrives); the file contents are chosen here, independent of the code.
  it('write-file with no stdin bytes keeps a file that holds text and names the option that empties it', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-keep-${process.pid}-${Date.now()}.txt`)
    fs.writeFileSync(tmp, 'precious text\n')
    try {
      const r = await run(['write-file', tmp], '')
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--b64 ""')
      expect(fs.readFileSync(tmp, 'utf8')).toBe('precious text\n')
      const emptied = await run(['write-file', tmp, '--b64', ''])
      expect(emptied.status).toBe(0)
      expect(fs.readFileSync(tmp)).toHaveLength(0)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file with no stdin bytes still creates a new file and leaves an empty one empty', async () => {
    const fresh = path.join(os.tmpdir(), `tg-wf-fresh-${process.pid}-${Date.now()}.txt`)
    const hollow = path.join(os.tmpdir(), `tg-wf-hollow-${process.pid}-${Date.now()}.txt`)
    fs.writeFileSync(hollow, '')
    try {
      expect((await run(['write-file', fresh], '')).status).toBe(0)
      expect(fs.readFileSync(fresh)).toHaveLength(0)
      expect((await run(['write-file', hollow], '')).status).toBe(0)
      expect(fs.readFileSync(hollow)).toHaveLength(0)
    } finally {
      fs.rmSync(fresh, { force: true })
      fs.rmSync(hollow, { force: true })
    }
  })

  it('write-file --b64 empty payload writes empty file', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-empty-${Date.now()}.txt`)
    try {
      const r = await run(['write-file', tmp, '--b64', ''])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp)).toHaveLength(0)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file --b64 binary bytes round-trip', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-bin-${Date.now()}.bin`)
    const bytes = Buffer.from([0x00, 0xff, 0x80, 0x1f, 0xfe, 0xd8])
    const b64 = bytes.toString('base64')
    try {
      const r = await run(['write-file', tmp, '--b64', b64])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp)).toEqual(bytes)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file --b64 with invalid base64 exits 1 with helpful message', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-bad-${Date.now()}.txt`)
    try {
      const r = await run(['write-file', tmp, '--b64', 'not$valid!base64'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('non-base64')
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file --from missing source exits 1 with helpful message', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-dst-missing-${Date.now()}.txt`)
    const r = await run(['write-file', tmp, '--from', '/no/such/file/ever.txt'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('not found')
  })

  it('write-file overwrites existing file', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-overwrite-${Date.now()}.txt`)
    fs.writeFileSync(tmp, 'original content', 'utf8')
    const b64 = Buffer.from('new content', 'utf8').toString('base64')
    try {
      const r = await run(['write-file', tmp, '--b64', b64])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp, 'utf8')).toBe('new content')
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  describe('replace', () => {
    it('replace --help exits 0', async () => {
      const r = await run(['replace', '--help'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('replace')
    })

    it('replace --old-from/--new-from replaces a unique match', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-from-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'alpha beta gamma', 'utf8')
      fs.writeFileSync(oldFile, 'beta', 'utf8')
      fs.writeFileSync(newFile, 'delta', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', newFile])
        expect(r.status).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toBe('alpha delta gamma')
        expect(r.stdout).toContain(tmp)
        expect(r.stdout).toContain('replaced 1 occurrence')
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace --old-from with a missing source file names the failing flag, not a bare "source"', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-missing-old-${Date.now()}.txt`)
      const missingOld = path.join(os.tmpdir(), `tg-rpl-missing-old-src-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-missing-old-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'alpha beta gamma', 'utf8')
      fs.writeFileSync(newFile, 'delta', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-from', missingOld, '--new-from', newFile])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('--old-from file not found')
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace on a missing target file says "target file not found", never doubling the word "file"', async () => {
      // The label "target file" already ends in "file"; the ENOENT formatter used to append " file" unconditionally, producing "target file file not found". A label that ends in "file" must be used verbatim.
      const missingTarget = path.join(os.tmpdir(), `tg-rpl-missing-target-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-missing-target-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-missing-target-new-${Date.now()}.txt`)
      fs.writeFileSync(oldFile, 'beta', 'utf8')
      fs.writeFileSync(newFile, 'delta', 'utf8')
      try {
        const r = await run(['replace', missingTarget, '--old-from', oldFile, '--new-from', newFile])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain(`target file not found: "${missingTarget}"`)
        expect(r.stderr, 'the label already ends in "file" and must not be doubled').not.toContain('file file')
      } finally {
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace --new-from with a missing source file names the failing flag, not a bare "source"', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-missing-new-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-missing-new-src-${Date.now()}.txt`)
      const missingNew = path.join(os.tmpdir(), `tg-rpl-missing-new-dest-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'alpha beta gamma', 'utf8')
      fs.writeFileSync(oldFile, 'beta', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', missingNew])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('--new-from file not found')
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
      }
    })

    it('replace --old-b64/--new-b64 replaces a unique match', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-b64-${Date.now()}.txt`)
      const oldText = 'needle'
      const newText = 'thread'
      const oldB64 = Buffer.from(oldText, 'utf8').toString('base64')
      const newB64 = Buffer.from(newText, 'utf8').toString('base64')
      fs.writeFileSync(tmp, 'haystack needle haystack', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toBe('haystack thread haystack')
        expect(r.stdout).toContain(tmp)
        expect(r.stdout).toContain('replaced 1 occurrence')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace zero matches exits 1', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-zero-${Date.now()}.txt`)
      const oldText = 'needle'
      const newText = 'thread'
      const oldB64 = Buffer.from(oldText, 'utf8').toString('base64')
      const newB64 = Buffer.from(newText, 'utf8').toString('base64')
      fs.writeFileSync(tmp, 'haystack only', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('old string not found')
        expect(fs.readFileSync(tmp, 'utf8')).toBe('haystack only')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace zero matches reports a trailing-newline near-match diagnostic instead of a bare "not found"', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-trail-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-trail-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-trail-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'alpha\nbeta\ngamma', 'utf8')
      fs.writeFileSync(oldFile, 'beta\ngamma\n', 'utf8')
      fs.writeFileSync(newFile, 'BETA\nGAMMA', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', newFile])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('old string not found')
        expect(r.stderr).toContain('near-match')
        expect(r.stderr).toContain('trailing newline')
        expect(fs.readFileSync(tmp, 'utf8')).toBe('alpha\nbeta\ngamma')
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace auto-heals a CRLF-file/LF-old-text near-match instead of erroring (the reported case)', async () => {
      // Regression: replace used to diagnose "a near-match exists that differs only by line endings" and then still error out, forcing the caller to manually re-encode. It should instead perform the replacement, writing the new text back in CRLF (the file's EOL at that location) and leaving the rest of the file's CRLF endings untouched.
      const tmp = path.join(os.tmpdir(), `tg-rpl-crlf-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-crlf-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-crlf-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, Buffer.from('alpha\r\nbeta\r\ngamma\r\n', 'utf8'))
      fs.writeFileSync(oldFile, Buffer.from('beta\ngamma', 'utf8'))
      fs.writeFileSync(newFile, Buffer.from('BETA\nGAMMA', 'utf8'))
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', newFile])
        expect(r.status, r.stderr).toBe(0)
        expect(r.stdout).toContain('replaced 1 occurrence')
        expect(r.stdout).toContain('line-ending normalized')
        // Raw-byte assertion — a string comparison would silently normalize \r\n itself.
        const result = fs.readFileSync(tmp)
        expect(result.equals(Buffer.from('alpha\r\nBETA\r\nGAMMA\r\n', 'utf8'))).toBe(true)
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace auto-heals an LF-file/CRLF-old-text near-match instead of erroring (mirror case)', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-crlf-opp-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-crlf-opp-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-crlf-opp-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, Buffer.from('alpha\nbeta\ngamma\n', 'utf8'))
      fs.writeFileSync(oldFile, Buffer.from('beta\r\ngamma', 'utf8'))
      fs.writeFileSync(newFile, Buffer.from('BETA\r\nGAMMA', 'utf8'))
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', newFile])
        expect(r.status, r.stderr).toBe(0)
        expect(r.stdout).toContain('replaced 1 occurrence')
        expect(r.stdout).toContain('line-ending normalized')
        // Raw-byte assertion — the healed text must land as LF (the file's convention at that location), not the CRLF it was supplied in, and no stray \r must be introduced.
        const result = fs.readFileSync(tmp)
        expect(result.equals(Buffer.from('alpha\nBETA\nGAMMA\n', 'utf8'))).toBe(true)
        expect(result.includes(0x0d)).toBe(false)
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace reports how many places matched when the EOL-normalized match is ambiguous', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-crlf-ambig-${Date.now()}.txt`)
      fs.writeFileSync(tmp, Buffer.from('one\r\ntwo\r\none\r\ntwo\r\n', 'utf8'))
      const oldB64 = Buffer.from('one\ntwo', 'utf8').toString('base64')
      const newB64 = Buffer.from('ONE\nTWO', 'utf8').toString('base64')
      try {
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('old string not found')
        expect(r.stderr).toContain('2')
        expect(r.stderr).toContain('line endings')
        // Ambiguous — the file must be left untouched.
        expect(fs.readFileSync(tmp).equals(Buffer.from('one\r\ntwo\r\none\r\ntwo\r\n', 'utf8'))).toBe(true)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace EOL auto-heal preserves a literal $, $$ and $& in the new text', async () => {
      // Regression guard: String.replace/replaceAll treat $, $$ and $& as special replacement- pattern sequences even for a plain-string search. The auto-heal path must build the healed buffer via Buffer.concat, never String.replace, so a literal dollar sign in the caller-supplied new text survives untouched.
      const tmp = path.join(os.tmpdir(), `tg-rpl-crlf-dollar-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-crlf-dollar-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-crlf-dollar-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, Buffer.from('alpha\r\nbeta\r\ngamma\r\n', 'utf8'))
      fs.writeFileSync(oldFile, Buffer.from('beta\ngamma', 'utf8'))
      fs.writeFileSync(newFile, Buffer.from('cost is $5, $$, and $&', 'utf8'))
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', newFile])
        expect(r.status, r.stderr).toBe(0)
        const result = fs.readFileSync(tmp)
        expect(result.equals(Buffer.from('alpha\r\ncost is $5, $$, and $&\r\n', 'utf8'))).toBe(true)
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace multiple matches without --all exits 1', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-multi-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'red blue red blue red', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-b64', Buffer.from('red', 'utf8').toString('base64'), '--new-b64', Buffer.from('green', 'utf8').toString('base64')])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('appears 3 times')
        expect(r.stderr).toContain('--all')
        expect(fs.readFileSync(tmp, 'utf8')).toBe('red blue red blue red')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace --all replaces every occurrence', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-all-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'cat dog cat bird cat', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-b64', Buffer.from('cat', 'utf8').toString('base64'), '--new-b64', Buffer.from('fox', 'utf8').toString('base64'), '--all'])
        expect(r.status).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toBe('fox dog fox bird fox')
        expect(r.stdout).toContain('replaced 3 occurrences')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace does not corrupt non-UTF-8 bytes elsewhere in the file', async () => {
      // Regression test: the target file used to be read via fs.readFileSync(path, 'utf8') — a lossy decode that silently rewrites ANY invalid UTF-8 byte in the whole file to U+FFFD, then re-encodes on write, permanently corrupting it to ef bf bd — even though the edit itself only targets a small, unrelated span elsewhere in the file.
      const tmp = path.join(os.tmpdir(), `tg-rpl-nonutf8-${Date.now()}.txt`)
      const strayByte = 0xe9 // a lone byte that is not valid UTF-8 on its own when followed by ASCII
      const content = Buffer.concat([
        Buffer.from('START-', 'utf8'),
        Buffer.from([strayByte]),
        Buffer.from('-MIDDLE needle END', 'utf8'),
      ])
      const strayIndex = Buffer.from('START-', 'utf8').length
      fs.writeFileSync(tmp, content)
      try {
        const oldB64 = Buffer.from('needle', 'utf8').toString('base64')
        const newB64 = Buffer.from('thread', 'utf8').toString('base64')
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(0)
        expect(r.stdout).toContain('replaced 1 occurrence')

        const result = fs.readFileSync(tmp) // raw Buffer — no utf8 decode, so corruption would be visible
        // The stray non-UTF-8 byte, unrelated to the edit, must survive completely untouched.
        expect(result[strayIndex]).toBe(strayByte)
        // The intended, unrelated replacement must still have happened correctly.
        const expected = Buffer.concat([
          Buffer.from('START-', 'utf8'),
          Buffer.from([strayByte]),
          Buffer.from('-MIDDLE thread END', 'utf8'),
        ])
        expect(result.equals(expected)).toBe(true)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace preserves non-UTF-8 bytes supplied via --new-b64 in the replacement text', async () => {
      // Regression test: --old-b64/--new-b64 used to be decoded via decodeBase64Text, which base64- decodes the payload then calls .toString('utf8') on it; the byte-exact match/replace logic then re-encoded that string back to bytes via Buffer.from(text, 'utf8'). Any invalid-UTF-8 byte in the b64 payload itself (as opposed to elsewhere in the target file, covered above) got silently rewritten by that round-trip to the 3-byte U+FFFD sequence (ef bf bd) — so the replacement text the caller explicitly supplied byte-for-byte came out corrupted on disk.
      const tmp = path.join(os.tmpdir(), `tg-rpl-newb64-nonutf8-${Date.now()}.txt`)
      const strayByte = 0xe9 // valid Windows-1252/Latin-1 but invalid as a standalone UTF-8 byte
      const newRaw = Buffer.concat([Buffer.from('BE', 'utf8'), Buffer.from([strayByte]), Buffer.from('TA', 'utf8')])
      fs.writeFileSync(tmp, 'alpha NEEDLE gamma', 'utf8')
      try {
        const oldB64 = Buffer.from('NEEDLE', 'utf8').toString('base64')
        const newB64 = newRaw.toString('base64')
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(0)
        expect(r.stdout).toContain('replaced 1 occurrence')

        const result = fs.readFileSync(tmp) // raw Buffer — no utf8 decode, so corruption would be visible
        const expected = Buffer.concat([Buffer.from('alpha ', 'utf8'), newRaw, Buffer.from(' gamma', 'utf8')])
        expect(result.equals(expected)).toBe(true)
        // The stray byte itself must land at its exact expected position, unchanged.
        const strayIndex = Buffer.from('alpha BE', 'utf8').length
        expect(result[strayIndex]).toBe(strayByte)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace target file not found exits 1 with a mapFsError-style message', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-missing-${Date.now()}.txt`)
      const oldB64 = Buffer.from('old', 'utf8').toString('base64')
      const newB64 = Buffer.from('new', 'utf8').toString('base64')
      const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('not found')
    })

    // HAND-DERIVED: expected lines and bytes are computed from the input, not from the implementation.
    it('replace prints a receipt with the changed line, its counts, the line endings and the queue status', async () => {
      const file = path.join(indexableDir(), `rpl-receipt-lf-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(file, 'alpha\nbeta needle\ngamma\n', 'utf8')
      try {
        const r = await run(['replace', file, '--old-b64', replaceB64('needle'), '--new-b64', replaceB64('thread')])
        expect(r.status, r.stderr).toBe(0)
        // 'alpha\nbeta thread\ngamma\n' is 6 + 12 + 6 = 24 bytes.
        expect(r.stdout).toBe(`replaced 1 occurrence in ${file} at line 2 (+1 -1 lines, 24 bytes), line endings kept (LF), index queued\n`)
        expect(dirtyQueueText()).toContain(path.basename(file))
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: expected lines and bytes are computed from the input, not from the implementation.
    it('replace receipt on a CRLF file counts a multi-line span and reports CRLF kept', async () => {
      const file = path.join(indexableDir(), `rpl-receipt-crlf-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(file, Buffer.from('alpha\r\nbeta\r\ngamma\r\n', 'utf8'))
      try {
        const r = await run(['replace', file, '--old-b64', replaceB64('beta\r\ngamma'), '--new-b64', replaceB64('BETA\r\nGAMMA\r\nDELTA')])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(file).equals(Buffer.from('alpha\r\nBETA\r\nGAMMA\r\nDELTA\r\n', 'utf8'))).toBe(true)
        expect(r.stdout).toContain(' at lines 2, 3, 4 (+3 -2 lines, ')
        expect(r.stdout).toContain(', line endings kept (CRLF), index queued')
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: expected lines and bytes are computed from the input, not from the implementation.
    it('replace receipt reports CRLF -> mixed when LF text lands in a CRLF file', async () => {
      const file = path.join(indexableDir(), `rpl-receipt-mixed-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(file, Buffer.from('alpha\r\nbeta\r\n', 'utf8'))
      try {
        const r = await run(['replace', file, '--old-b64', replaceB64('beta'), '--new-b64', replaceB64('b1\nb2')])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(file).equals(Buffer.from('alpha\r\nb1\nb2\r\n', 'utf8'))).toBe(true)
        expect(r.stdout).toContain(' at lines 2, 3 (+2 -1 lines, ')
        expect(r.stdout).toContain(', line endings CRLF -> mixed, index queued')
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: 'a\nb\n' minus its line 2 leaves 'a\n', so no line is changed and the removed line was line 2.
    it('replace deleting the last whole line reports no changed line and names the removed line', async () => {
      const file = path.join(indexableDir(), `rpl-del-eof-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(file, 'a\nb\n', 'utf8')
      try {
        const r = await run(['replace', file, '--old-b64', replaceB64('b\n'), '--new-b64', replaceB64('')])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(file, 'utf8')).toBe('a\n')
        expect(r.stdout).toContain(' at line 2 (+0 -1 lines, ')
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: 'a\nb\nc\n' minus line 2 leaves 'a\nc\n'; the 'c' that moves up to line 2 was not changed.
    it('replace deleting a whole middle line does not report the line that moves into its place as changed', async () => {
      const file = path.join(indexableDir(), `rpl-del-mid-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(file, 'a\nb\nc\n', 'utf8')
      try {
        const r = await run(['replace', file, '--old-b64', replaceB64('b\n'), '--new-b64', replaceB64('')])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(file, 'utf8')).toBe('a\nc\n')
        expect(r.stdout).toContain(' at line 2 (+0 -1 lines, ')
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: 'a\rb\rc\r' is three lines ended by lone CRs with no LF, so its style is CR and 'b' is on line 2.
    it('replace on a lone-CR file reports line 2 for an edit on line 2 and names the CR style', async () => {
      const file = path.join(indexableDir(), `rpl-receipt-cr-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(file, Buffer.from('a\rb\rc\r', 'utf8'))
      try {
        const r = await run(['replace', file, '--old-b64', replaceB64('b'), '--new-b64', replaceB64('B')])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(file).equals(Buffer.from('a\rB\rc\r', 'utf8'))).toBe(true)
        expect(r.stdout).toContain(' at line 2 (+1 -1 lines, 6 bytes), line endings kept (CR)')
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: expected lines and bytes are computed from the input, not from the implementation.
    it('replace receipt caps the changed-line list at 20 and says how many more, and a temp file is not queued', async () => {
      const file = path.join(os.tmpdir(), `tg-rpl-receipt-cap-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(file, 'x\n'.repeat(25), 'utf8')
      try {
        const r = await run(['replace', file, '--all', '--old-b64', replaceB64('x'), '--new-b64', replaceB64('y')])
        expect(r.status, r.stderr).toBe(0)
        const first20 = Array.from({ length: 20 }, (_, i) => i + 1).join(', ')
        expect(r.stdout).toContain(` at lines ${first20}, +5 more (+25 -25 lines, 50 bytes)`)
        expect(r.stdout).toContain(', index not queued')
        expect(r.stdout.trimEnd().split('\n')).toHaveLength(1)
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: expected lines and bytes are computed from the input, not from the implementation.
    it('replace --dry-run prints the receipt and leaves the file bytes and the dirty queue untouched', async () => {
      const file = path.join(indexableDir(), `rpl-dryrun-${process.pid}-${Date.now()}.txt`)
      const original = Buffer.from('alpha\nbeta needle\ngamma\n', 'utf8')
      fs.writeFileSync(file, original)
      try {
        const r = await run(['replace', file, '--dry-run', '--old-b64', replaceB64('needle'), '--new-b64', replaceB64('thread')])
        expect(r.status, r.stderr).toBe(0)
        // 'alpha\nbeta thread\ngamma\n' is 24 bytes.
        expect(r.stdout).toBe(`would replace 1 occurrence in ${file} at line 2 (+1 -1 lines, 24 bytes), line endings kept (LF), index not queued\n`)
        expect(fs.readFileSync(file).equals(original)).toBe(true)
        // Other tests share this queue, so assert on this file's unique name rather than on the whole text.
        expect(dirtyQueueText()).not.toContain(path.basename(file))
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: the line, the byte count and the CRLF-only check are computed from the scratch input here, not from the implementation. Named cases: the LF-to-CRLF flip and the literal $&.
    it('replace on line 4 of a 6-line CRLF file keeps CRLF only and a literal $&, and --dry-run only previews', async () => {
      const file = path.join(indexableDir(), `rpl-doc-crlf-${process.pid}-${Date.now()}.txt`)
      const original = Buffer.from(['one', 'two', 'three', 'four OLDTEXT end', 'five', 'six'].map((l) => `${l}\r\n`).join(''), 'utf8')
      const replacement = 'NEW $& NEW'
      const expected = Buffer.from(['one', 'two', 'three', `four ${replacement} end`, 'five', 'six'].map((l) => `${l}\r\n`).join(''), 'utf8')
      fs.writeFileSync(file, original)
      try {
        const dry = await run(['replace', file, '--dry-run', '--old-b64', replaceB64('OLDTEXT'), '--new-b64', replaceB64(replacement)])
        expect(dry.status, dry.stderr).toBe(0)
        expect(dry.stdout.startsWith('would replace')).toBe(true)
        expect(dry.stdout).toContain('at line 4')
        expect(dry.stdout.trimEnd().split('\n')).toHaveLength(1)
        expect(fs.readFileSync(file).equals(original)).toBe(true)

        const r = await run(['replace', file, '--old-b64', replaceB64('OLDTEXT'), '--new-b64', replaceB64(replacement)])
        expect(r.status, r.stderr).toBe(0)
        expect(r.stdout).toContain('at line 4')
        expect(r.stdout).toContain('CRLF')
        expect(r.stdout).toContain(`${expected.length} bytes`)
        expect(r.stdout.trimEnd().split('\n')).toHaveLength(1)
        const written = fs.readFileSync(file)
        expect(written.equals(expected)).toBe(true)
        expect(written.toString('utf8').replace(/\r\n/g, '')).not.toMatch(/[\r\n]/)
        expect(written.toString('utf8')).toContain('NEW $& NEW')
      } finally {
        fs.rmSync(file, { force: true })
      }
    })

    // HAND-DERIVED: regression pin only, cmdReplace splices Buffers, so String.replace's $ patterns never apply here.
    it('replace keeps a literal $& and $$ in the new text on a plain match', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-dollar-plain-${process.pid}-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'price: PLACEHOLDER\n', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-b64', replaceB64('PLACEHOLDER'), '--new-b64', replaceB64('cost $5, $$, and $&')])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(tmp).equals(Buffer.from('price: cost $5, $$, and $&\n', 'utf8'))).toBe(true)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    // regression: cmdReplace read the whole file, computed the snippet replacement in memory, then rewrote the WHOLE file via atomicWriteBuffer. The snippet match only protects the matched region -- a concurrent write to any OTHER part of the file between the initial read and the final rename was silently lost (last-writer-wins over the entire file), even though the snippet match itself succeeded and reported no error. This forces that window open with the TOKEN_GOAT_TEST_REPLACE_DELAY_MS test-only seam (same pattern as config_commands.ts's TOKEN_GOAT_TEST_RMW_DELAY_MS), races a real concurrent write into it from this test process, and asserts replace aborts instead of clobbering the concurrent change.
    it('replace aborts with a clear error instead of silently clobbering a concurrent modification', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-race-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'alpha beta gamma', 'utf8')
      const oldB64 = Buffer.from('beta', 'utf8').toString('base64')
      const newB64 = Buffer.from('delta', 'utf8').toString('base64')
      const sentinel = `${tmp}.concurrent-write-landed`
      try {
        const child = spawn(process.execPath, [BUNDLE, 'replace', tmp, '--old-b64', oldB64, '--new-b64', newB64], {
          env: {
            ...process.env,
            TOKEN_GOAT_TEST_REPLACE_DELAY_MS: '30000',
            TOKEN_GOAT_TEST_REPLACE_DELAY_UNTIL: sentinel,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        let sawReady = false
        const readyPromise = new Promise<void>((resolveReady) => {
          child.stderr.on('data', (d: Buffer) => {
            const chunk = d.toString()
            stderr += chunk
            if (!sawReady && chunk.includes('TOKEN_GOAT_TEST_REPLACE_DELAY_READY')) {
              sawReady = true
              resolveReady()
            }
          })
        })
        child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })

        // Wait for the child's deterministic readiness signal (emitted right as its delay window opens), then land a concurrent write to an UNRELATED part of the file. The child holds the window open until the sentinel below appears, so the write is guaranteed to land after its initial read/stat and before its re-stat+rename no matter how loaded the machine is.
        await readyPromise
        fs.writeFileSync(tmp, 'alpha beta gamma -- concurrent edit', 'utf8')
        // Close the child's window on this event rather than on the clock: a fixed sleep let a contended worker's write land after the window had shut, so replace saw an unchanged file and exited 0 against an assertion expecting 1.
        fs.writeFileSync(sentinel, '', 'utf8')

        const exitCode: number | null = await new Promise((resolve, reject) => {
          child.on('error', reject)
          child.on('exit', resolve)
        })

        expect(exitCode).toBe(1)
        expect(stderr).toContain('changed on disk')
        expect(stderr).toContain('NOT applied')
        // The concurrent writer's content must survive untouched -- replace must not have overwritten it.
        expect(fs.readFileSync(tmp, 'utf8')).toBe('alpha beta gamma -- concurrent edit')
        void stdout
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(sentinel, { force: true })
      }
    }, 60_000)

    // regression: atomicWriteBuffer always created its temp file at 0o600 and renamed it over dest, so a `replace` against a committed executable (chmod +x hook script, binary) silently dropped the exec bit -- git would then record a 100755->100644 mode change.
    it.skipIf(process.platform === 'win32')('replace preserves the exec bit on a chmod +x target file', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-exec-${Date.now()}.txt`)
      fs.writeFileSync(tmp, '#!/bin/sh\necho old\n', 'utf8')
      fs.chmodSync(tmp, 0o755)
      try {
        const oldB64 = Buffer.from('old', 'utf8').toString('base64')
        const newB64 = Buffer.from('new', 'utf8').toString('base64')
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toContain('echo new')
        const mode = fs.statSync(tmp).mode
        expect(mode & 0o111).not.toBe(0)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace --normalize-newlines converts a CRLF old/new snippet to match an LF target', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-normeol-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-normeol-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-normeol-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'alpha\nbeta\ngamma\n', 'utf8')
      fs.writeFileSync(oldFile, 'beta\r\ngamma\r\n', 'utf8')
      fs.writeFileSync(newFile, 'BETA\r\nGAMMA\r\n', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', newFile, '--normalize-newlines'])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toBe('alpha\nBETA\nGAMMA\n')
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace auto-heals a CRLF old/new snippet against an LF target without requiring --normalize-newlines', async () => {
      // Superseded expectation: this used to assert that omitting --normalize-newlines left the near-match unresolved (the flag was required to opt in). The unique-normalized-match auto-heal now handles this by default, so the flag is no longer required for this case — --normalize-newlines still exists for the (rarer) case of forcing normalization proactively even when a byte-exact match would otherwise have been found.
      const tmp = path.join(os.tmpdir(), `tg-rpl-normeol-off-${Date.now()}.txt`)
      const oldFile = path.join(os.tmpdir(), `tg-rpl-normeol-off-old-${Date.now()}.txt`)
      const newFile = path.join(os.tmpdir(), `tg-rpl-normeol-off-new-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'alpha\nbeta\ngamma\n', 'utf8')
      fs.writeFileSync(oldFile, 'beta\r\ngamma\r\n', 'utf8')
      fs.writeFileSync(newFile, 'BETA\r\nGAMMA\r\n', 'utf8')
      try {
        const r = await run(['replace', tmp, '--old-from', oldFile, '--new-from', newFile])
        expect(r.status, r.stderr).toBe(0)
        expect(r.stdout).toContain('line-ending normalized')
        expect(fs.readFileSync(tmp).equals(Buffer.from('alpha\nBETA\nGAMMA\n', 'utf8'))).toBe(true)
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(oldFile, { force: true })
        fs.rmSync(newFile, { force: true })
      }
    })

    it('replace zero matches with no near-match reports a closest-matching line hint instead of a bare "not found"', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-closest-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'one\ntwo\nthree\nfour\nfive\n', 'utf8')
      const oldB64 = Buffer.from('two\nthree\nSIX', 'utf8').toString('base64')
      const newB64 = Buffer.from('replacement', 'utf8').toString('base64')
      try {
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('old string not found')
        expect(r.stderr).toContain('closest match at line 2')
        expect(fs.readFileSync(tmp, 'utf8')).toBe('one\ntwo\nthree\nfour\nfive\n')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('replace findClosestLineWindow handles CRLF file with LF search string accurately', async () => {
      const tmp = path.join(os.tmpdir(), `tg-rpl-closest-crlf-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n', 'utf8')
      const oldB64 = Buffer.from('two\nthree\nSIX', 'utf8').toString('base64')
      const newB64 = Buffer.from('replacement', 'utf8').toString('base64')
      try {
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('old string not found')
        expect(r.stderr).toContain('closest match at line 2')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })
  })

  describe('replace on a lone-CR file', () => {
    it('reports the closest-match line of a file written with lone carriage returns, not line 1', async () => {
      // HAND-DERIVED: five lines joined by a lone CR; the searched text matches lines 2 and 3 and misses on the third, so the closest window starts at line 2.
      const tmp = path.join(os.tmpdir(), `tg-rpl-closest-cr-${Date.now()}.txt`)
      fs.writeFileSync(tmp, 'one\rtwo\rthree\rfour\rfive\r', 'utf8')
      const oldB64 = Buffer.from('two\nthree\nSIX', 'utf8').toString('base64')
      const newB64 = Buffer.from('replacement', 'utf8').toString('base64')
      try {
        const r = await run(['replace', tmp, '--old-b64', oldB64, '--new-b64', newB64])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('closest match at line 2')
        expect(fs.readFileSync(tmp, 'utf8')).toBe('one\rtwo\rthree\rfour\rfive\r')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })
  })

  describe('insert-section', () => {
    it('insert-section --help exits 0', async () => {
      const r = await run(['insert-section', '--help'])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('insert-section')
    })

    it('insert-section --content-b64 inserts after an exact heading match', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-exact-${Date.now()}.md`)
      fs.writeFileSync(tmp, '# Doc\n\n## Lesson 1\nfirst\n\n## Lesson 2\nsecond\n', 'utf8')
      const contentB64 = Buffer.from('## Lesson 1.5\nnew content\n', 'utf8').toString('base64')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Lesson 1', '--content-b64', contentB64])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toBe(
          '# Doc\n\n## Lesson 1\nfirst\n\n## Lesson 1.5\nnew content\n\n## Lesson 2\nsecond\n',
        )
        expect(r.stdout).toContain('inserted after "Lesson 1"')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('insert-section resolves an unambiguous heading prefix and reports the redirect', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-prefix-${Date.now()}.md`)
      fs.writeFileSync(tmp, '# Doc\n\n## Lesson 16: a long heading with detail\nbody\n\n## Lesson 17\nother\n', 'utf8')
      const contentB64 = Buffer.from('## Lesson 16.5\nnew\n', 'utf8').toString('base64')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Lesson 16', '--content-b64', contentB64])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toBe(
          '# Doc\n\n## Lesson 16: a long heading with detail\nbody\n\n## Lesson 16.5\nnew\n\n## Lesson 17\nother\n',
        )
        expect(r.stdout).toContain('redirected from')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    // This used to assert that 'Nonexistent Heading' still listed 'Lesson 1' under "Did you mean" -- an oracle that encoded the unranked heading dump as correct. A query near no heading gets the listing command instead, and the file is still left untouched either way.
    it('insert-section on a heading resembling nothing exits 1 pointing at outline, without dumping every heading', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-notfound-${Date.now()}.md`)
      fs.writeFileSync(tmp, '# Doc\n\n## Lesson 1\nfirst\n\n## Lesson 2\nsecond\n', 'utf8')
      const contentB64 = Buffer.from('new\n', 'utf8').toString('base64')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Nonexistent Heading', '--content-b64', contentB64])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('not found')
        expect(r.stderr).not.toContain('Did you mean')
        expect(r.stderr).toContain('outline')
        // Two lines, not one line holding an escaped `\n`: the error printer escapes control characters, and it used to escape the break token-goat itself put between the two.
        expect(r.stderr.trimEnd().split(/\r?\n/).slice(-2)).toEqual([`token-goat: Section "Nonexistent Heading" not found in "${tmp}"`, `Try: token-goat outline "${tmp}"`])
        expect(fs.readFileSync(tmp, 'utf8')).toBe('# Doc\n\n## Lesson 1\nfirst\n\n## Lesson 2\nsecond\n')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    // The ranked suggestion still fires for a heading the query actually resembles, which is what keeps the negative assertion above a filter rather than a blanket removal of the hint.
    it('insert-section suggests the near-name heading for a misspelled --after', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-near-${Date.now()}.md`)
      fs.writeFileSync(tmp, '# Doc\n\n## Lesson 1\nfirst\n\n## Lesson 2\nsecond\n', 'utf8')
      const contentB64 = Buffer.from('new\n', 'utf8').toString('base64')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Leson 2', '--content-b64', contentB64])
        expect(r.status).toBe(1)
        // One line per candidate: the suggestion once reached stderr as one line with a literal backslash-n before each heading.
        expect(r.stderr).toContain('\nDid you mean:\n')
        expect(r.stderr).toMatch(/^ {2}- Lesson 2$/m)
        expect(r.stderr).not.toContain('\\n')
        expect(fs.readFileSync(tmp, 'utf8')).toBe('# Doc\n\n## Lesson 1\nfirst\n\n## Lesson 2\nsecond\n')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    // Regression: `section` refuses an ambiguous heading, but this write path silently inserted after the FIRST of two identical headings and reported success naming only the heading -- so a caller could not tell which one the text landed under, and a write to the wrong section is worse than a read from it. It must refuse, list the qualified retry forms, and leave the file byte-for-byte unchanged.
    it('insert-section refuses an ambiguous heading, lists qualified retries, and does not touch the file', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-ambig-${Date.now()}.md`)
      const original = '# Doc\n\n## Notes\nalpha\n\n## Other\nmid\n\n## Notes\nbeta\n'
      fs.writeFileSync(tmp, original, 'utf8')
      const contentB64 = Buffer.from('## Inserted\nx\n', 'utf8').toString('base64')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Notes', '--content-b64', contentB64])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('Ambiguous heading "Notes"')
        expect(r.stderr, 'must offer the qualified retry for the first match').toContain('--after "Notes#1"')
        expect(r.stderr, 'must offer the qualified retry for the second match').toContain('--after "Notes#2"')
        expect(fs.readFileSync(tmp, 'utf8'), 'an ambiguous insert must be a no-op on disk').toBe(original)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('insert-section --after "Heading#2" resolves the ambiguity to the second occurrence', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-ambig-pick-${Date.now()}.md`)
      fs.writeFileSync(tmp, '# Doc\n\n## Notes\nalpha\n\n## Notes\nbeta\n', 'utf8')
      const contentB64 = Buffer.from('## Inserted\nx\n', 'utf8').toString('base64')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Notes#2', '--content-b64', contentB64])
        expect(r.status, r.stderr).toBe(0)
        // Landed under the SECOND Notes (after beta), not the first.
        expect(fs.readFileSync(tmp, 'utf8')).toBe('# Doc\n\n## Notes\nalpha\n\n## Notes\nbeta\n\n## Inserted\nx\n')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })

    it('insert-section --content-from reads content from a file and normalizes CRLF to match an LF target', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-from-${Date.now()}.md`)
      const contentFile = path.join(os.tmpdir(), `tg-ins-from-content-${Date.now()}.md`)
      fs.writeFileSync(tmp, '## Lesson 1\nfirst\n', 'utf8')
      fs.writeFileSync(contentFile, '## Lesson 2\r\nsecond\r\n', 'utf8')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Lesson 1', '--content-from', contentFile])
        expect(r.status, r.stderr).toBe(0)
        expect(fs.readFileSync(tmp, 'utf8')).toBe('## Lesson 1\nfirst\n\n## Lesson 2\nsecond\n')
      } finally {
        fs.rmSync(tmp, { force: true })
        fs.rmSync(contentFile, { force: true })
      }
    })

    it('insert-section --content-from and --content-b64 together exits 1', async () => {
      const tmp = path.join(os.tmpdir(), `tg-ins-both-${Date.now()}.md`)
      fs.writeFileSync(tmp, '## Lesson 1\nfirst\n', 'utf8')
      try {
        const r = await run(['insert-section', tmp, '--after', 'Lesson 1', '--content-from', tmp, '--content-b64', 'dGVzdA=='])
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('cannot mix --content-from with --content-b64')
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })
  })

  // regression: same atomicWriteBuffer/atomicWriteCore mode-drop bug, exercised via write-file --from (the other caller that rewrites an existing destination file).
  it.skipIf(process.platform === 'win32')('write-file --from preserves the exec bit on a chmod +x destination file', async () => {
    const dst = path.join(os.tmpdir(), `tg-wf-exec-${Date.now()}.txt`)
    const src = path.join(os.tmpdir(), `tg-wf-exec-src-${Date.now()}.txt`)
    fs.writeFileSync(dst, '#!/bin/sh\necho old\n', 'utf8')
    fs.chmodSync(dst, 0o755)
    fs.writeFileSync(src, '#!/bin/sh\necho new\n', 'utf8')
    try {
      const r = await run(['write-file', dst, '--from', src])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(dst, 'utf8')).toBe('#!/bin/sh\necho new\n')
      const mode = fs.statSync(dst).mode
      expect(mode & 0o111).not.toBe(0)
    } finally {
      fs.rmSync(dst, { force: true })
      fs.rmSync(src, { force: true })
    }
  })

  it('write-file --from and --b64 together exits 1', async () => {
    const r = await run(['write-file', '/tmp/nope', '--from', '/tmp/a', '--b64', 'dGVzdA=='])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('cannot use --from and --b64 together')
  })

  it('write-file --from overwrites existing file atomically', async () => {
    const src = path.join(os.tmpdir(), `tg-wf-src-ow-${Date.now()}.txt`)
    const dst = path.join(os.tmpdir(), `tg-wf-dst-ow-${Date.now()}.txt`)
    fs.writeFileSync(src, 'source content', 'utf8')
    fs.writeFileSync(dst, 'old content', 'utf8')
    try {
      const r = await run(['write-file', dst, '--from', src])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(dst, 'utf8')).toBe('source content')
    } finally {
      fs.rmSync(src, { force: true })
      fs.rmSync(dst, { force: true })
    }
  })

  it('write-file --b64 accepts url-safe base64 (- and _)', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-urlsafe-${Date.now()}.bin`)
    // bytes that produce + and / in standard base64
    const bytes = Buffer.from([0xfb, 0xff, 0xfe])
    const urlSafe = bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
    try {
      const r = await run(['write-file', tmp, '--b64', urlSafe])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp)).toEqual(bytes)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file dest is a directory exits 1 with readable message', async () => {
    const r = await run(['write-file', os.tmpdir(), '--b64', 'dGVzdA=='])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('directory')
  })

  it('write-file --from where source is a directory exits 1 with "source" in message', async () => {
    const dst = path.join(os.tmpdir(), `tg-wf-dst-isdir-${Date.now()}.txt`)
    const r = await run(['write-file', dst, '--from', os.tmpdir()])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('source')
    expect(r.stderr).toContain('directory')
  })

  it('write-file non-existent dest directory exits 1 without .tmp in message', async () => {
    const r = await run(['write-file', '/nonexistent-dir-xyz/file.txt', '--b64', 'dGVzdA=='])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('nonexistent-dir-xyz')
    expect(r.stderr).not.toContain('.tmp.')
  })

  it('write-file --from self-overwrite preserves content', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-self-${Date.now()}.txt`)
    fs.writeFileSync(tmp, 'self-overwrite content', 'utf8')
    try {
      const r = await run(['write-file', tmp, '--from', tmp])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp, 'utf8')).toBe('self-overwrite content')
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file stdin empty write produces zero-byte file', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-stdin-empty-${Date.now()}.txt`)
    try {
      const r = await run(['write-file', tmp], '')
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp)).toHaveLength(0)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file --help mentions stdin', async () => {
    const r = await run(['write-file', '--help'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('stdin')
  })

  it('write-file empty dest exits 1 with helpful message', async () => {
    const r = await run(['write-file', '', '--b64', 'dGVzdA=='])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('empty')
  })

  it('write-file --b64 multi-line base64 (openssl-style) writes correctly', async () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-multiline-${Date.now()}.bin`)
    const content = 'hello world from multiline base64'
    // simulate openssl enc -base64 output: newline every 64 chars
    const flat = Buffer.from(content, 'utf8').toString('base64')
    const multiline = flat.match(/.{1,64}/g)!.join('\n')
    try {
      const r = await run(['write-file', tmp, '--b64', multiline])
      expect(r.status).toBe(0)
      expect(fs.readFileSync(tmp, 'utf8')).toBe(content)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file stdin size limit exits 1 with helpful message', () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-limit-${Date.now()}.bin`)
    // 2 MB of data with 1 MB limit
    const big = Buffer.alloc(2 * 1024 * 1024, 0x41)
    try {
      const env = { ...process.env, TOKEN_GOAT_MAX_STDIN_MB: '1' }
      const r = spawnSync(process.execPath, [BUNDLE, 'write-file', tmp], {
        input: big,
        encoding: 'buffer',
        env,
      })
      expect(r.status).toBe(1)
      expect(r.stderr.toString()).toContain('exceeds size limit')
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file stdin rejects invalid TOKEN_GOAT_MAX_STDIN_MB', () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-invalid-mb-${Date.now()}.txt`)
    const data = Buffer.from('test')
    try {
      const env = { ...process.env, TOKEN_GOAT_MAX_STDIN_MB: 'not-a-number' }
      const r = spawnSync(process.execPath, [BUNDLE, 'write-file', tmp], {
        input: data,
        encoding: 'buffer',
        env,
      })
      expect(r.status).toBe(1)
      expect(r.stderr.toString()).toContain('TOKEN_GOAT_MAX_STDIN_MB must be a positive integer')
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file stdin rejects zero or negative TOKEN_GOAT_MAX_STDIN_MB', () => {
    const tmp = path.join(os.tmpdir(), `tg-wf-zero-mb-${Date.now()}.txt`)
    const data = Buffer.from('test')
    try {
      const env = { ...process.env, TOKEN_GOAT_MAX_STDIN_MB: '0' }
      const r = spawnSync(process.execPath, [BUNDLE, 'write-file', tmp], {
        input: data,
        encoding: 'buffer',
        env,
      })
      expect(r.status).toBe(1)
      expect(r.stderr.toString()).toContain('TOKEN_GOAT_MAX_STDIN_MB must be a positive integer')
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('write-file --from empty string exits 1', async function () {
    const tmp = path.join(os.tmpdir(), `tg-wf-fromempty-${Date.now()}.txt`)
    const r = await run(['write-file', tmp, '--from', ''])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('--from path cannot be empty')
  })

  it('write-file retries past a transient lock on the destination instead of failing immediately (regression: cli.ts atomicWriteBuffer had no retry-on-EPERM/EBUSY, unlike every other atomic write path in util.ts)', async () => {
    const dest = path.join(os.tmpdir(), `tg-wf-lock-${Date.now()}.txt`)
    const src = path.join(os.tmpdir(), `tg-wf-lock-src-${Date.now()}.txt`)
    const holderScript = path.join(os.tmpdir(), `tg-wf-lock-holder-${Date.now()}.mjs`)
    fs.writeFileSync(dest, 'original')
    fs.writeFileSync(src, 'new content')
    // A second real process holding an open handle on `dest` reliably makes a concurrent rename onto it fail with EPERM on Windows -- exactly the transient AV-scanner/search-indexer lock atomicWriteCore already retries around. It has to be a genuinely separate process (not just another thread in this test process) because the CLI command below runs in its own spawned process; the holder's own setTimeout keeps running independently of this test's event loop.
    fs.writeFileSync(
      holderScript,
      "import { openSync } from 'node:fs'\n" +
        "const fd = openSync(process.argv[2], 'r+')\n" +
        "void fd\n" +
        "process.stdout.write('LOCKED\\n')\n" +
        "setTimeout(() => { process.exit(0) }, Number(process.argv[3]))\n",
    )

    const holdMs = 400
    const holder = spawn(process.execPath, [holderScript, dest, String(holdMs)], { stdio: ['ignore', 'pipe', 'ignore'] })

    try {
      // Deterministic handshake: don't start the real command until the holder has genuinely opened the handle, instead of guessing a fixed pre-delay.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('lock holder never signaled ready')), 5000)
        holder.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('LOCKED')) {
            clearTimeout(timer)
            resolve()
          }
        })
      })

      const r = spawnSync(process.execPath, [BUNDLE, 'write-file', dest, '--from', src], { encoding: 'utf8' })

      // stderr is part of the message: a status-1 first attempt is only diagnosable from the write's own error (EPERM after the retry budget, or something else).
      expect(r.status, r.stderr).toBe(0)
      expect(fs.readFileSync(dest, 'utf8')).toBe('new content')
    } finally {
      holder.kill()
      fs.rmSync(dest, { force: true })
      fs.rmSync(src, { force: true })
      fs.rmSync(holderScript, { force: true })
    }
  })

  it('write-file --b64 whitespace-only exits 1', async function () {
    const tmp = path.join(os.tmpdir(), `tg-wf-wsonly-${Date.now()}.txt`)
    const r = await run(['write-file', tmp, '--b64', '   '])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('whitespace')
  })

  it.skipIf(process.platform === 'win32')('write-file --from FIFO exits 1', async function () {
    const tmpDir = os.tmpdir()
    const fifo = path.join(tmpDir, `tg-wf-fifo-${Date.now()}.fifo`)
    execSync(`mkfifo ${fifo}`)
    try {
      const r = await run(['write-file', path.join(tmpDir, `tg-wf-fifo-out-${Date.now()}.txt`), '--from', fifo])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('special file')
    } finally {
      fs.rmSync(fifo, { force: true })
    }
  })

  it('write-file --b64 single-char payload (length%4===1) exits 1', async function () {
    const tmp = path.join(os.tmpdir(), `tg-wf-b64trunc-${Date.now()}.txt`)
    const r = await run(['write-file', tmp, '--b64', 'd'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('payload length is invalid')
  })

  it.skipIf(process.platform === 'win32')('write-file --from symlink-to-FIFO exits 1', async function () {
    const tmpDir = os.tmpdir()
    const fifo = path.join(tmpDir, `tg-wf-fifo2-${Date.now()}.fifo`)
    const link = path.join(tmpDir, `tg-wf-fifolink-${Date.now()}`)
    execSync(`mkfifo ${fifo}`)
    fs.symlinkSync(fifo, link)
    try {
      const r = await run(['write-file', path.join(tmpDir, `tg-wf-fifo2-out-${Date.now()}.txt`), '--from', link])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('special file')
    } finally {
      fs.rmSync(fifo, { force: true })
      fs.rmSync(link, { force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('replace and insert-section refuse a FIFO target instead of blocking on it', async function () {
    const fifo = path.join(os.tmpdir(), `tg-rep-fifo-${Date.now()}`)
    execSync(`mkfifo ${fifo}`)
    try {
      const rep = await run(['replace', fifo, '--old-b64', Buffer.from('a').toString('base64'), '--new-b64', Buffer.from('b').toString('base64')])
      expect(rep.status).toBe(1)
      expect(rep.stderr).toContain('special file')
      const ins = await run(['insert-section', fifo, '--after', 'Intro', '--content-b64', Buffer.from('x\n').toString('base64')])
      expect(ins.status).toBe(1)
      expect(ins.stderr).toContain('special file')
    } finally {
      fs.rmSync(fifo, { force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('write-file writes through a symlink at dest and keeps the link', async function () {
    const tmpDir = os.tmpdir()
    const target = path.join(tmpDir, `tg-wf-target-${Date.now()}.txt`)
    const link = path.join(tmpDir, `tg-wf-link-${Date.now()}.txt`)
    fs.writeFileSync(target, 'original', 'utf8')
    fs.symlinkSync(target, link)
    const b64 = Buffer.from('new content', 'utf8').toString('base64')
    try {
      const r = await run(['write-file', link, '--b64', b64])
      expect(r.status).toBe(0)
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
      expect(fs.readFileSync(link, 'utf8')).toBe('new content')
      expect(fs.readFileSync(target, 'utf8')).toBe('new content')
    } finally {
      fs.rmSync(link, { force: true })
      fs.rmSync(target, { force: true })
    }
  })
})


describe('skill-compact --path / skill-list --json (isolated data dir)', () => {
  // These drive the REAL built bundle. dataDir() is computed once at module load from LOCALAPPDATA (win32) / XDG_DATA_HOME (linux), so pointing both at a fresh temp dir isolates the skill cache from the user's real one - the exact pollution that masked the original bug. `skill-compact --path` bypasses name resolution, so no ~/.claude/skills override is needed.
  function runIsolated(args: string[], dataDir: string, extraEnv?: Record<string, string>): RunResult {
    const res = spawnSync(process.execPath, [BUNDLE, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: dataDir,
        USERPROFILE: dataDir,
        LOCALAPPDATA: dataDir,
        XDG_DATA_HOME: dataDir,
        ...extraEnv,
      },
    })
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
  }

  // Data dir layout under LOCALAPPDATA/XDG_DATA_HOME nests platform-specific subdirectories (e.g. dfk-helper/token-goat on Windows), so walk recursively for a cache filename instead of assuming a fixed depth.
  function findFileNamesRecursive(dir: string): string[] {
    if (!fs.existsSync(dir)) return []
    const names: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        names.push(...findFileNamesRecursive(full))
      } else {
        names.push(entry.name)
      }
    }
    return names
  }

  function makeSkill(): { dataDir: string; skillFile: string; cleanup: () => void } {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skillcli-'))
    const dataDir = path.join(base, 'data')
    const skillDir = path.join(base, 'skills', 'myskill')
    fs.mkdirSync(dataDir, { recursive: true })
    fs.mkdirSync(skillDir, { recursive: true })
    const skillFile = path.join(skillDir, 'SKILL.md')
    fs.writeFileSync(skillFile, 'Compact line\n<!-- COMPACT_END -->\nfull body details')
    return { dataDir, skillFile, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) }
  }

  it('caches a compact from --path and derives the name from the parent dir', () => {
    const { dataDir, skillFile, cleanup } = makeSkill()
    try {
      const r = runIsolated(['skill-compact', '--path', skillFile], dataDir)
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('Cached compact for skill "myskill"')
    } finally {
      cleanup()
    }
  }, 30000)

  // An empty cache used to render as a bare column header with zero rows, which is indistinguishable from a rendering failure or a lookup against the wrong cache root -- exactly the "empty backing store looks like a populated one" class this repo has fixed three times elsewhere. Say it plainly instead, matching `stats`'s own empty-store line.
  it('skill-list reports an empty cache instead of printing a bare header', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skilllist-empty-'))
    try {
      const r = runIsolated(['skill-list'], dataDir)
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout).toContain('No skills cached yet.')
      expect(r.stdout).not.toContain('Marker  Hits  Age  Status')
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // Regression for the acceptance test: after `skill-compact`, `skill-list` must show the skill. Pre-fix skill-compact wrote only a -compact file (no meta), and listSkills iterates metas, so the entry was invisible. skill-compact now also writes the body meta.
  it('skill-list --json surfaces the compacted skill with a skill_name field', () => {
    const { dataDir, skillFile, cleanup } = makeSkill()
    try {
      const compact = runIsolated(['skill-compact', '--path', skillFile], dataDir)
      expect(compact.status).toBe(0)

      const list = runIsolated(['skill-list', '--json'], dataDir)
      expect(list.status).toBe(0)
      const parsed = JSON.parse(list.stdout) as Array<{ name: string; skill_name: string }>
      const entry = parsed.find((e) => e.name === 'myskill')
      expect(entry).toBeDefined()
      expect(entry!.skill_name).toBe('myskill')
    } finally {
      cleanup()
    }
  }, 30000)

  // Partition-completeness regression: the --all summary used to report only the regenerated and skipped buckets, so markerless and unresolvable skills silently vanished from the count -- "Regenerated 0, skipped 1, total 3" read as complete while the skills actually needing operator action (adding a COMPACT_END marker) went unmentioned on the exact surface README and doctor point at for compact remediation.
  it('skill-compact --all names the markerless and unresolvable buckets instead of silently dropping them', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skillall-'))
    const dataDir = path.join(base, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    const env = { CLAUDE_CODE_SESSION_ID: 'allbuckets-sess' }
    const mkSkill = (dirName: string, content: string): string => {
      const d = path.join(base, 'skills', dirName)
      fs.mkdirSync(d, { recursive: true })
      const f = path.join(d, 'SKILL.md')
      fs.writeFileSync(f, content)
      return f
    }
    try {
      const marked = mkSkill('marked', 'Compact line\n<!-- COMPACT_END -->\nfull body details')
      const markerless = mkSkill('markerless', 'A body with no marker at all, just prose.')
      const doomed = mkSkill('doomed', 'Cached then deleted\n<!-- COMPACT_END -->\ndetails')
      for (const f of [marked, markerless, doomed]) {
        const r = runIsolated(['skill-compact', '--path', f], dataDir, env)
        expect(r.status, r.stderr).toBe(0)
      }
      fs.rmSync(path.dirname(doomed), { recursive: true, force: true })
      // A skill whose source file is gone is still read from its stored body (1083184c0), so it is unresolvable only once that body is gone too.
      const storedBodies = (fs.readdirSync(dataDir, { recursive: true }) as string[]).filter((f) => f.endsWith('.txt')).map((f) => path.join(dataDir, f))
      const doomedBodies = storedBodies.filter((f) => fs.readFileSync(f, 'utf8').includes('Cached then deleted'))
      expect(doomedBodies.length).toBeGreaterThan(0)
      for (const f of doomedBodies) fs.rmSync(f)
      const all = runIsolated(['skill-compact', '--all'], dataDir, env)
      expect(all.status, all.stderr).toBe(0)
      expect(all.stdout.trim().split('\n')).toEqual([
        'Regenerated 0, skipped 1 (fresh), no marker 1, unresolvable 1, total 3.',
        '1 cached skill has no COMPACT_END marker and cannot be compacted; run `token-goat skill-size` for per-skill marker recommendations.',
      ])
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  }, 30000)

  it('skill-compact with neither name nor --path exits 1', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skillcli-'))
    try {
      const r = runIsolated(['skill-compact'], path.join(base, 'data'))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('requires a <name> or --path')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  }, 30000)

  // Regression: `--path` passed `fs.existsSync` (true for directories too) then read the file separately with no try/catch -- a TOCTOU gap where a race (or, deterministically here, a path that exists-but-isn't-a-readable-file) throws a raw unwrapped Node error instead of a friendly CliError, defeating the whole point of the existsSync pre-check. A directory path exercises this deterministically: existsSync(dir) is true, but readFileSync(dir) throws EISDIR, which pre-fix propagated as the raw Node message instead of our own wording.
  it('skill-compact --path pointed at a directory reports a friendly read error, not a raw Node exception', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skillcli-'))
    const dataDir = path.join(base, 'data')
    const dirAsPath = path.join(base, 'not-a-file')
    fs.mkdirSync(dataDir, { recursive: true })
    fs.mkdirSync(dirAsPath, { recursive: true })
    try {
      const r = runIsolated(['skill-compact', '--path', dirAsPath], dataDir)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`failed to read skill file "${dirAsPath}"`)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  }, 30000)

  // Regression: `opts.path !== ''` alone let a whitespace-only --path (e.g. '   ') slip past the "was --path given" check and reach fs.existsSync, producing a confusing "skill file not found:    " message with literal embedded whitespace instead of the clean "--path cannot be empty" wording the codebase already uses for validateWritablePath / readFileBoundedRaw.
  it('skill-compact --path "   " reports "--path cannot be empty", not a raw not-found message', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skillcli-'))
    try {
      const r = runIsolated(['skill-compact', '--path', '   '], path.join(base, 'data'))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--path cannot be empty')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  }, 30000)

  // Regression: `name === ''` alone let a whitespace-only <name> slip past the "was a name given" check in the else branch, same class of bug as the --path case above.
  it('skill-compact "   " (whitespace-only name) reports "requires a <name> or --path"', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skillcli-'))
    try {
      const r = runIsolated(['skill-compact', '   '], path.join(base, 'data'))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('requires a <name> or --path')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  }, 30000)

  // Regression: cmdSkillDiff's `if (!name)` guard didn't trim, so a whitespace-only name slipped past into skill-cache lookups instead of producing the clean "requires a <name>" error.
  it('skill-diff "   " (whitespace-only name) reports "requires a <name>"', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skillcli-'))
    try {
      const r = runIsolated(['skill-diff', '   '], path.join(base, 'data'))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('requires a <name>')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  }, 30000)

  // Regression for SKILLCOMPACT-SESSIONID: cmdSkillCompact used to derive its cache-scoping session id from `Array.from(getSessionFiles().keys())[0]`, which is the first *file path* read this process (or 'default' when none were read - always true for a plain CLI invocation, since only the `hook` relay path loads persisted session state into that map). That silently ignored CLAUDE_CODE_SESSION_ID and always wrote the compact to a hardcoded 'default' bucket, so two different sessions compacting the same skill collided into one cache entry.
  it('skill-compact scopes the compact cache file to CLAUDE_CODE_SESSION_ID, not an arbitrary session', () => {
    const { dataDir, skillFile, cleanup } = makeSkill()
    try {
      const first = runIsolated(['skill-compact', '--path', skillFile], dataDir, {
        CLAUDE_CODE_SESSION_ID: 'sess-alpha',
      })
      expect(first.status).toBe(0)

      const second = runIsolated(['skill-compact', '--path', skillFile], dataDir, {
        CLAUDE_CODE_SESSION_ID: 'sess-beta',
      })
      expect(second.status).toBe(0)

      const fileNames = findFileNamesRecursive(dataDir)
      expect(fileNames).toContain('sess-alpha@myskill@compact')
      expect(fileNames).toContain('sess-beta@myskill@compact')
      expect(fileNames).not.toContain('default@myskill@compact')
    } finally {
      cleanup()
    }
  }, 30000)
})

// ── corrupt config.toml surfaces a warning at the CLI entry point (#249 regression) ──────────

describe('a corrupt config.toml warns on stderr instead of silently falling back like a missing file', () => {
  function runWithDataDir(args: string[], dataDir: string): RunResult {
    const res = spawnSync(process.execPath, [BUNDLE, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: dataDir,
        USERPROFILE: dataDir,
        LOCALAPPDATA: dataDir,
        XDG_DATA_HOME: dataDir,
      },
    })
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
  }

  function configTomlPath(dataDir: string): string {
    // Mirrors constants.ts's defaultDataDir(): on Windows, LOCALAPPDATA (set directly to dataDir by runWithDataDir) takes priority over the home-relative fallback. On macOS/Linux, XDG_DATA_HOME (also set to dataDir by runWithDataDir) takes priority over the home-relative fallback -- darwin now honors this override too, matching defaultDataDir()'s darwin branch fix (was previously HOME-only, always ignoring it).
    if (process.platform === 'win32') {
      return path.join(dataDir, 'dfk-helper', 'token-goat', 'config.toml')
    }
    return path.join(dataDir, 'token-goat', 'config.toml')
  }

  it('warns on stderr and points at `config validate` when config.toml exists but fails to parse', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfgwarn-'))
    try {
      const cfgPath = configTomlPath(dataDir)
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
      fs.writeFileSync(cfgPath, 'this is not [ valid toml ===\n', 'utf8')

      const r = runWithDataDir(['config', 'get', 'compact_assist.enabled'], dataDir)
      expect(r.stderr).toMatch(/config\.toml.*(failed to parse|parse)/i)
      expect(r.stderr).toMatch(/config validate/)
      // The command itself still succeeds using defaults -- a corrupt config warns, it doesn't block every other command from working.
      expect(r.stdout.trim()).toBe('true')
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('does not warn when config.toml is simply absent', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfgwarn-absent-'))
    try {
      const r = runWithDataDir(['config', 'get', 'compact_assist.enabled'], dataDir)
      expect(r.stderr).not.toMatch(/failed to parse/i)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('does not warn when config.toml is valid', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfgwarn-valid-'))
    try {
      const cfgPath = configTomlPath(dataDir)
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
      fs.writeFileSync(cfgPath, '[compact_assist]\nenabled = false\n', 'utf8')

      const r = runWithDataDir(['config', 'get', 'compact_assist.enabled'], dataDir)
      expect(r.stderr).not.toMatch(/failed to parse/i)
      expect(r.stdout.trim()).toBe('false')
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // Regression: cmdPack/cmdTokens/cmdBudget/cmdFailures registered their .action() directly instead of through the shared `guard()` wrapper, so they silently skipped this same config.toml-parse-error diagnostic that every other command already surfaces.
  it('also warns for commands that used to bypass guard() (pack/tokens/budget/failures)', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfgwarn-bypass-'))
    try {
      const cfgPath = configTomlPath(dataDir)
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
      fs.writeFileSync(cfgPath, 'this is not [ valid toml ===\n', 'utf8')

      const r = runWithDataDir(['tokens'], dataDir)
      expect(r.stderr).toMatch(/config\.toml.*(failed to parse|parse)/i)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
