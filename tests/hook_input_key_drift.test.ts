import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { closeAllDbs } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import { registerHook, runHook } from '../src/hook_registry.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { getGlobalDb } from '../src/stats.js'
import { readUnmappedInputKeys, MAX_UNMAPPED_INPUT_KEYS_PER_TOOL } from '../src/input_key_drift.js'
import { ISSUES_URL } from '../src/version.js'
import { checkUnmappedInputKeys } from '../src/cli_doctor.js'
import { dataDir, _resetDataDirCacheForTesting } from '../src/constants.js'
import type { Harness } from '../src/hooks_cli.js'

/** Input-key drift telemetry, driven through the real normalizePayload -> runHook path. Provenance tags: FORMAT-DERIVED or CAPTURE where a source is named, HAND-DERIVED for logic. Tool names are the ones this repo's host maps already route (not re-fetched from any host this run), and each key marked "renamed" is an invented stand-in for a future host rename, chosen to be no key any map in hooks_cli.ts knows. The Claude Code Read and Bash shapes are FORMAT-DERIVED from the tool_input of tests/fixtures/claude_code_2_1_281/read_file_missing.json and bash_failure.json (PROVENANCE.tsv rows). Two gemini-cli keys are FORMAT-DERIVED, both read this run: `dir_path` from google-gemini/gemini-cli at commit 1fe22af5f800d8c3024e9968d35bb75bd09e6b79, packages/core/src/tools/ls.ts line 38 (https://github.com/google-gemini/gemini-cli/blob/1fe22af5f800d8c3024e9968d35bb75bd09e6b79/packages/core/src/tools/ls.ts#L38); and `absolute_path` from packages/core/src/tools/read-file.ts line 26 at commit ac24fd27e4d6ad7c41c78f72d1d1efbe411c2615 (the tag name was not checked), where read_file still sent it. Every other key is HAND-DERIVED: the renamed keys are invented stand-ins, and the Write, Edit and cwd rows exercise logic, not a claim about any host's wire. */
const SECRET_PATH = '/home/zz_secret_user/zz_private_project/main.ts'

describe('host tool-input key drift', () => {
  const savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']

  // The lazily loaded detector lives in whatever module graph the last vi.resetModules left, with its own harness-name and db caches that clearModuleCaches cannot reach; so each row closes that graph's handles and resets the graph, and the next row's first detector load starts clean.
  const closeFreshGraphDbs = async (): Promise<void> => {
    closeAllDbs()
    ;(await import('../src/db.js')).closeAllDbs()
  }

  beforeEach(() => {
    clearModuleCaches()
  })

  afterEach(async () => {
    if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
    clearModuleCaches()
    await closeFreshGraphDbs()
    vi.resetModules()
  })

  async function fire(harness: Harness, override: string, toolName: string, toolInput: Record<string, unknown>): Promise<void> {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = override
    clearModuleCaches()
    // runHook returns before any bookkeeping when the event has no handler at all, as in production before the handlers register; one pass handler stands for them.
    registerHook('pre_tool_use', () => ({ hookType: 'pass' }), { toolName: 'TgTestDriftAnchor' })
    dropDriftObject()
    const payload = normalizePayload({ tool_name: toolName, tool_input: toolInput, session_id: 's1', cwd: '/w' }, harness)
    await runHook({
      eventName: 'pre_tool_use',
      toolName: payload['tool_name'] as string,
      toolInput: payload['tool_input'] as Record<string, unknown>,
      sessionId: 's1',
      agentId: undefined,
      raw: payload as Record<string, unknown>,
    })
  }

  const doctorLine = (): string => checkUnmappedInputKeys(path.join(dataDir(), 'global.db')).message

  const renamed: Array<[string, Harness, string, string, Record<string, unknown>]> = [
    // HAND-DERIVED rename: Claude Code's Read sends file_path; `absolute_path` is invented.
    ['claudecode', 'claude', 'Read', 'absolute_path', { absolute_path: SECRET_PATH }],
    // HAND-DERIVED rename: Codex edit_file maps to Edit; `target` is invented, caught by its path-shaped value.
    ['codex', 'codex', 'edit_file', 'target', { target: SECRET_PATH, old_string: 'a', new_string: 'b' }],
    // HAND-DERIVED rename: Copilot CLI `view` maps to Read; COPILOT_CLI_INPUT_KEY_MAP knows `path`, not `filename`.
    ['copilot_cli', 'copilot_cli', 'view', 'filename', { filename: SECRET_PATH }],
    // HAND-DERIVED rename: `file` is an invented stand-in for a key the VS Code read_file tool might rename; no VS Code source was read for this row.
    ['vscode', 'vscode', 'read_file', 'file', { file: SECRET_PATH }],
  ]

  for (const [host, harness, tool, key, input] of renamed) {
    it(`${host}: records a renamed path key and doctor warns with the exact line`, async () => {
      await fire(harness, host, tool, input)
      const rows = readUnmappedInputKeys()
      expect(rows.map((r) => [r.harness, r.key_name, r.hits])).toEqual([[host, key, 1]])
      const canonical = rows[0]?.tool_name as string
      expect(doctorLine()).toBe(
        `${host} sent "${canonical}" with unmapped path key "${key}" (1x) -- the host likely renamed that key, so read hints and image shrink are off for those calls; no config key maps it, so open an issue at ${ISSUES_URL} naming the host, tool and key above`,
      )
      expect(checkUnmappedInputKeys(path.join(dataDir(), 'global.db')).status).toBe('warn')
    })
  }

  // FORMAT-DERIVED: `dir_path` is a real gemini-cli key (provenance in the header), applied to a Claude Code Read payload to model a host adopting it.
  it('records the real gemini-cli key dir_path on a Read that carries no mapped key', async () => {
    await fire('claude', 'claudecode', 'Read', { dir_path: SECRET_PATH })
    expect(readUnmappedInputKeys().map((r) => r.key_name)).toEqual(['dir_path'])
  })

  // FORMAT-DERIVED (header): gemini-cli up to v0.1.6 sent read_file's path as `absolute_path`; the Gemini map now reads it, so it is not drift.
  it('reads absolute_path as the path on a Gemini read_file, so nothing is recorded', async () => {
    await fire('gemini', 'gemini', 'read_file', { absolute_path: SECRET_PATH })
    expect(readUnmappedInputKeys()).toEqual([])
  })

  // HAND-DERIVED: the expected file_path is the canonical key the Gemini map must write; the input payload here is not a captured host payload.
  it('maps the Gemini read_file absolute_path key to file_path on the normalized payload', () => {
    const payload = normalizePayload({ tool_name: 'read_file', tool_input: { absolute_path: SECRET_PATH }, session_id: 's1', cwd: '/w' }, 'gemini')
    expect((payload['tool_input'] as Record<string, unknown>)['file_path']).toBe(SECRET_PATH)
  })

  /** Replace whatever object is named unmapped_input_keys (the lazy table, or a view a test planted) with nothing. */
  function dropDriftObject(): void {
    const db = getGlobalDb()
    const row = db.prepare("SELECT type FROM sqlite_master WHERE name = 'unmapped_input_keys'").get() as { type: string } | undefined
    if (row) db.exec(`DROP ${row.type === 'view' ? 'VIEW' : 'TABLE'} unmapped_input_keys`)
  }

  const failureLog = (): string => path.join(dataDir(), 'stats-write-failed.log')
  function clearFailureLog(): void {
    fs.rmSync(failureLog(), { force: true })
    fs.rmSync(path.join(dataDir(), 'stats-write-failed.marker'), { force: true })
  }
  const driftEvent = (toolInput: Record<string, unknown>) =>
    ({ eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: 's1', agentId: undefined, raw: {} }) as const

  it('a failing write leaves the hook output byte-identical and logs the failure out of band', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    clearModuleCaches()
    registerHook('pre_tool_use', () => ({ hookType: 'pass' }), { toolName: 'TgTestDriftAnchor' })
    dropDriftObject()
    const clean = JSON.stringify(await runHook(driftEvent({ file_path: '/w/a.ts' })))
    getGlobalDb().exec('CREATE VIEW unmapped_input_keys AS SELECT 1 AS x')
    clearFailureLog()
    try {
      const drifted = JSON.stringify(await runHook(driftEvent({ absolute_path: SECRET_PATH })))
      expect(drifted).toBe(clean)
      expect(fs.readFileSync(failureLog(), 'utf-8')).toContain('recordStat write failed for kind=unmapped_input_key:')
    } finally {
      dropDriftObject()
    }
  })

  it('a detector module that fails to load leaves the hook output byte-identical and logs the failure', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    clearModuleCaches()
    registerHook('pre_tool_use', () => ({ hookType: 'pass' }), { toolName: 'TgTestDriftAnchor' })
    const clean = JSON.stringify(await runHook(driftEvent({ file_path: '/w/a.ts' })))
    clearFailureLog()
    vi.resetModules()
    vi.doMock('../src/input_key_drift.js', () => {
      throw new Error('zz_detector_load_failure')
    })
    try {
      const { runHook: freshRunHook, registerHook: freshRegister } = await import('../src/hook_registry.js')
      freshRegister('pre_tool_use', () => ({ hookType: 'pass' }), { toolName: 'TgTestDriftAnchor' })
      expect(JSON.stringify(await freshRunHook(driftEvent({ absolute_path: SECRET_PATH })))).toBe(clean)
      expect(fs.readFileSync(failureLog(), 'utf-8')).toContain('kind=unmapped_input_key_load:')
    } finally {
      vi.doUnmock('../src/input_key_drift.js')
      ;(await import('../src/db.js')).closeAllDbs()
      vi.resetModules()
    }
  })

  it('a path lookup that throws in the drift gate leaves the hook output byte-identical and logs it out of band', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    clearModuleCaches()
    registerHook('pre_tool_use', () => ({ hookType: 'pass' }), { toolName: 'TgTestDriftAnchor' })
    const clean = JSON.stringify(await runHook(driftEvent({ file_path: '/w/a.ts' })))
    clearFailureLog()
    vi.resetModules()
    vi.doMock('../src/hooks_common.js', async (importOriginal) => {
      const real = await importOriginal<Record<string, unknown>>()
      return {
        ...real,
        getFilePaths: () => {
          throw new Error('zz_get_file_paths_failure')
        },
      }
    })
    try {
      const { runHook: freshRunHook, registerHook: freshRegister } = await import('../src/hook_registry.js')
      freshRegister('pre_tool_use', () => ({ hookType: 'pass' }), { toolName: 'TgTestDriftAnchor' })
      expect(JSON.stringify(await freshRunHook(driftEvent({ absolute_path: SECRET_PATH })))).toBe(clean)
      expect(fs.readFileSync(failureLog(), 'utf-8')).toContain('kind=unmapped_input_key_load:')
    } finally {
      vi.doUnmock('../src/hooks_common.js')
      ;(await import('../src/db.js')).closeAllDbs()
      vi.resetModules()
    }
  })

  it('doctor warns, not ok, when the database cannot be read', () => {
    const dbFile = path.join(dataDir(), 'zz_corrupt_global.db')
    // dataDir() is only created by the first db open, which a shuffled order may not have made yet.
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(dbFile, 'this is not a sqlite database'.repeat(200))
    try {
      const result = checkUnmappedInputKeys(dbFile)
      expect(result.status).toBe('warn')
      expect(result.message).toContain('could not read the input-key histogram')
    } finally {
      closeAllDbs()
      fs.rmSync(dbFile, { force: true })
    }
  })

  it('does not throw on a null tool input and records nothing', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    clearModuleCaches()
    registerHook('pre_tool_use', () => ({ hookType: 'pass' }), { toolName: 'TgTestDriftAnchor' })
    dropDriftObject()
    await expect(runHook({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: null as never, sessionId: 's1', agentId: undefined, raw: {} })).resolves.toBeDefined()
    expect(readUnmappedInputKeys()).toEqual([])
  })

  // HAND-DERIVED: the cap and the repeat count are logic on invented zz_path_N keys, not a host wire shape.
  it('caps distinct keys per host and tool, still counting a key already kept', async () => {
    await fire('claude', 'claudecode', 'Read', {})
    for (let i = 0; i < MAX_UNMAPPED_INPUT_KEYS_PER_TOOL + 5; i++) {
      await runHook({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: { [`zz_path_${i}`]: SECRET_PATH }, sessionId: 's1', agentId: undefined, raw: {} })
    }
    await runHook({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: { zz_path_0: SECRET_PATH }, sessionId: 's1', agentId: undefined, raw: {} })
    const rows = readUnmappedInputKeys()
    expect(rows).toHaveLength(MAX_UNMAPPED_INPUT_KEYS_PER_TOOL)
    expect(rows.find((r) => r.key_name === 'zz_path_0')?.hits).toBe(2)
    expect(rows.some((r) => r.key_name === `zz_path_${MAX_UNMAPPED_INPUT_KEYS_PER_TOOL}`)).toBe(false)
  })

  // Read and Bash shapes are FORMAT-DERIVED (header); the cwd key and the Write and Edit content rows are HAND-DERIVED logic. No Grep, Glob or WebFetch shape has a source read this run, so none is asserted here.
  const pathless: Array<[string, string, Record<string, unknown>]> = [
    ['Bash with a cwd-like key', 'Bash', { command: 'ls', cwd: '/w/src' }],
    ['Read with its recognized key', 'Read', { file_path: '/w/a.ts' }],
    ['Write with content that looks like a path', 'Write', { file_path: '/w/a.ts', content: '/usr/bin/env' }],
    ['Edit with a multi-line patch', 'Edit', { command: '*** Begin Patch\n*** Update File: /w/a.ts\n*** End Patch' }],
  ]

  for (const [label, tool, input] of pathless) {
    it(`records nothing for ${label}`, async () => {
      await fire('claude', 'claudecode', tool, input)
      expect(readUnmappedInputKeys()).toEqual([])
      expect(doctorLine()).toBe('no pathless Read, Edit, Write or NotebookEdit call carried an unmapped path key')
    })
  }

  // HAND-DERIVED: the planted secret path and the absolute_path key are invented for the value-leak check.
  it('never stores the value of the key', async () => {
    await fire('claude', 'claudecode', 'Read', { absolute_path: SECRET_PATH })
    expect(readUnmappedInputKeys()).toHaveLength(1)
    const dump = JSON.stringify(getGlobalDb().prepare('SELECT * FROM unmapped_input_keys').all())
    expect(dump).not.toContain('zz_secret_user')
    expect(dump).not.toContain('zz_private_project')
    expect(doctorLine()).not.toContain('zz_secret_user')
  })

  // HAND-DERIVED: the absolute_path key on a Claude Read is an invented rename stand-in, used to count a repeat.
  it('counts a repeat on one row, per host, tool and key', async () => {
    await fire('claude', 'claudecode', 'Read', { absolute_path: SECRET_PATH })
    await runHook({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: { absolute_path: SECRET_PATH }, sessionId: 's1', agentId: undefined, raw: {} })
    expect(readUnmappedInputKeys().map((r) => r.hits)).toEqual([2])
  })

  // HAND-DERIVED: the hostile key name is invented to exercise the sanitizer.
  it('sanitizes a hostile key name before storing it', async () => {
    await fire('claude', 'claudecode', 'Read', { 'path\u001b[2J\nx': SECRET_PATH })
    const keys = readUnmappedInputKeys().map((r) => r.key_name)
    expect(keys).toEqual(['<non-identifier key>'])
  })

  // HAND-DERIVED: the path-shaped key name is invented to exercise the placeholder rule.
  it('stores a path-shaped key name as the placeholder, so no path fragment reaches the table or doctor', async () => {
    await fire('claude', 'claudecode', 'Read', { '/home/zz_alice/zz_notes.ts': SECRET_PATH })
    expect(readUnmappedInputKeys().map((r) => r.key_name)).toEqual(['<non-identifier key>'])
    const dump = JSON.stringify(getGlobalDb().prepare('SELECT * FROM unmapped_input_keys').all())
    expect(dump).not.toContain('home')
    expect(dump).not.toContain('zz_alice')
    expect(dump).not.toContain('zz_notes')
    expect(doctorLine()).toContain('"<non-identifier key>"')
    expect(doctorLine()).not.toContain('zz_alice')
  })

  // HAND-DERIVED: the two non-identifier keys are invented to check the shared placeholder count.
  it('counts two distinct non-identifier keys in one call once, on the shared placeholder', async () => {
    await fire('claude', 'claudecode', 'Read', { '/a/zz_one.ts': SECRET_PATH, '/b/zz_two.ts': SECRET_PATH })
    expect(readUnmappedInputKeys().map((r) => [r.key_name, r.hits])).toEqual([['<non-identifier key>', 1]])
  })

  describe('schema readiness cache', () => {
    const savedLocal = process.env['LOCALAPPDATA']
    const savedXdg = process.env['XDG_DATA_HOME']
    const roots: string[] = []
    const restoreEnv = (name: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    afterEach(async () => {
      vi.restoreAllMocks()
      await closeFreshGraphDbs()
      vi.resetModules()
      restoreEnv('LOCALAPPDATA', savedLocal)
      restoreEnv('XDG_DATA_HOME', savedXdg)
      _resetDataDirCacheForTesting()
      for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
    })
    const useRoot = async (): Promise<void> => {
      await closeFreshGraphDbs()
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-root-'))
      roots.push(root)
      process.env['LOCALAPPDATA'] = root
      process.env['XDG_DATA_HOME'] = root
      _resetDataDirCacheForTesting()
      clearModuleCaches()
      vi.resetModules()
    }
    // HAND-DERIVED: a spy on the driver's exec counts the CREATE statement for this table; no timing involved.
    const spySchemaSteps = async (): Promise<() => number> => {
      const { default: Driver } = await import('../src/sqlite_driver.js')
      const probe = new Driver(':memory:')
      const proto = Object.getPrototypeOf(probe) as { exec: (sql: string) => unknown }
      probe.close()
      const spy = vi.spyOn(proto, 'exec')
      return () => spy.mock.calls.filter((c) => String(c[0]).includes('CREATE TABLE IF NOT EXISTS unmapped_input_keys')).length
    }
    // No clearModuleCaches between calls, as in a resident server where the cache lives on.
    const again = (): Promise<unknown> => runHook(driftEvent({ absolute_path: SECRET_PATH }))

    it('runs the schema step once for repeated calls on one key and still counts every hit', async () => {
      await useRoot()
      const steps = await spySchemaSteps()
      await fire('claude', 'claudecode', 'Read', { absolute_path: SECRET_PATH })
      await again()
      await again()
      expect(readUnmappedInputKeys().map((r) => r.hits)).toEqual([3])
      expect(steps()).toBe(1)
    })

    it('still lands a write after the database is deleted between two calls', async () => {
      await useRoot()
      await fire('claude', 'claudecode', 'Read', { absolute_path: SECRET_PATH })
      await closeFreshGraphDbs()
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(dataDir(), `global.db${suffix}`), { force: true })
      await again()
      expect(readUnmappedInputKeys().map((r) => r.hits)).toEqual([1])
    })

    it('gives each of two data roots in one process its own table', async () => {
      await useRoot()
      await fire('claude', 'claudecode', 'Read', { absolute_path: SECRET_PATH })
      const first = dataDir()
      await useRoot()
      expect(dataDir()).not.toBe(first)
      await fire('claude', 'claudecode', 'Read', { absolute_path: SECRET_PATH })
      expect(readUnmappedInputKeys().map((r) => r.hits)).toEqual([1])
      expect(readUnmappedInputKeys(path.join(first, 'global.db')).map((r) => r.hits)).toEqual([1])
    })
  })
})
