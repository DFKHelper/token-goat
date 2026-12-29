/** Unit tests for D3 commands: config, project, compact-doc, fetch-image, history. config set→get round-trip is the mutation-verify target (break nested-set → test fails). All config tests use a vi.mock redirect of configPath() to an isolated temp file. All project/history tests use TOKEN_GOAT_HOME for disk_cache isolation. */

import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import type * as WebfetchModule from '../src/webfetch.js'
import type * as ImageShrinkModule from '../src/image_shrink.js'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUNDLE } from './helpers/bundle.js'
import { allowNetworkInDescribe } from './helpers/network_opt_out.js'

const performHttpFetchMock = vi.hoisted(() => vi.fn())
const shrinkImageMock = vi.hoisted(() => vi.fn())
const atomicWriteBytesMock = vi.hoisted(() => vi.fn())

// vi.mock is hoisted — stub image_shrink.js's shrinkImage so fetch-image extension-correction tests can force a format-changing shrink without needing a real decodable image. By default this delegates straight through to the real implementation, so any test that doesn't layer a mockImplementationOnce/mockResolvedValueOnce on top gets real behavior for free (which for the fake, non-image byte payloads used elsewhere in this file resolves to null / "not shrunk").
vi.mock('../src/image_shrink.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageShrinkModule>()
  // opts must be forwarded, not dropped -- a mock that always calls actual.shrinkImage(buf) with no second argument would silently discard whatever options cmdFetchImage passes (e.g. the sizeThresholdBytes: 0 the read-hook-parity fix below relies on), making every test in this file blind to a regression in that argument regardless of what the real call site passes.
  shrinkImageMock.mockImplementation((buf: Buffer, opts?: Parameters<typeof actual.shrinkImage>[1]) => actual.shrinkImage(buf, opts))
  return { ...actual, shrinkImage: shrinkImageMock }
})

// vi.mock is hoisted — redirect configPath() for config tests.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    configPath: () => _testConfigPath,
  }
})

// vi.mock is hoisted — stub webfetch.js's performHttpFetch so fetch-image tests can control the response without opening a real socket. Mirrors tests/webfetch.test.ts's dnsLookupMock convention: by default this delegates straight through to the real implementation, so any test that doesn't layer a mockImplementationOnce on top -- including the SSRF-rejection test below, which needs the real ssrfPinnedLookup to run -- gets real behavior for free.
vi.mock('../src/webfetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WebfetchModule>()
  performHttpFetchMock.mockImplementation(
    (url: string, opts: Parameters<typeof actual.performHttpFetch>[1]) => actual.performHttpFetch(url, opts),
  )
  return { ...actual, performHttpFetch: performHttpFetchMock }
})

import type * as UtilModule from '../src/util.js'

// vi.mock is hoisted — spy on util.js's atomicWriteBytes (delegating straight through to the real implementation) so the fetch-image atomic-write regression test can assert cmdFetchImage routes its disk write through the shared atomic helper instead of a bare fs.writeFileSync.
vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  atomicWriteBytesMock.mockImplementation(actual.atomicWriteBytes)
  return { ...actual, atomicWriteBytes: atomicWriteBytesMock }
})

const _testConfigPath = tempConfigPath('tg-cfgcmd-test.toml')

import { cmdConfig, cmdProject, cmdCompactDoc, cmdHistory, cmdFetchImage, isStaleBlockedRoot } from '../src/config_commands.js'
import { globalDbPath } from '../src/constants.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { getDb } from '../src/db.js'
import { recordKnownRoot } from '../src/known_roots.js'
import { compactPathFor, isCompactFresh } from '../src/doc_compact.js'
import { CONFIG_KEY_ENV_OVERRIDES, invalidateConfigCache, isAutoTriggerMultiplierExplicit, loadConfig, loadPersistedConfig, saveConfig, defaultConfig } from '../src/config.js'
import { storeBlob } from '../src/disk_cache.js'
import { BASH_OUTPUT_SUBDIR } from '../src/bash_output_cache.js'
import { WEB_OUTPUT_SUBDIR } from '../src/web_cache.js'
import { encodeGif, encodeJpeg } from '../src/image_codecs.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// ── Setup/teardown ──────────────────────────────────────────────────────────

let tmpHome: string
let prevHome: string | undefined
let stdoutLines: string[]
let stderrLines: string[]
let writeSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfgcmd-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  stdoutLines = []
  stderrLines = []
  writeSpy = spyOnWrite(process.stdout, stdoutLines)
  errSpy = spyOnWrite(process.stderr, stderrLines)
  invalidateConfigCache()
  try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
})

afterEach(() => {
  writeSpy.mockRestore()
  errSpy.mockRestore()
  invalidateConfigCache()
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch { /* ok */ }
})

afterAll(() => {
  try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
})

function captured(): string { return stdoutLines.join('') }
function capturedErr(): string { return stderrLines.join('') }

// ── config list ──────────────────────────────────────────────────────────────

describe('cmdConfig list', () => {
  it('emits flat key=value pairs covering known top-level sections', () => {
    cmdConfig({ action: 'list' })
    const out = captured()
    expect(out).toContain('compact_assist.enabled')
    expect(out).toContain('worker.blocked_roots')
  })

  it('--json outputs a valid object with expected top-level keys', () => {
    cmdConfig({ action: 'list', json: true })
    const parsed = JSON.parse(captured()) as Record<string, unknown>
    expect(typeof parsed['compact_assist']).toBe('object')
    expect(typeof parsed['worker']).toBe('object')
  })
})

/** Run `fn` with cwd pointed at a throwaway project directory containing `.token-goat.toml`, which is how both the `get` layer annotation and the `set` shadow warning are reached (`resolveConfigProjectRoot()` keys off cwd). Cleanup is best-effort: on Windows, rmSync of a directory that was the process cwd moments earlier intermittently throws EPERM while the handle is still settling. The directory lives under the suite's isolated temp root, so leaking one on that race costs nothing, whereas letting it throw fails the test for a reason unrelated to what it asserts. */
function inProjectDir<T>(toml: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-projcfg-'))
  const prevCwd = process.cwd()
  try {
    fs.writeFileSync(path.join(dir, '.token-goat.toml'), toml)
    process.chdir(dir)
    invalidateConfigCache()
    return fn(dir)
  } finally {
    process.chdir(prevCwd)
    invalidateConfigCache()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort -- see docstring
    }
  }
}

// ── config get ───────────────────────────────────────────────────────────────

describe('cmdConfig get', () => {
  it('returns the value for a known key', () => {
    cmdConfig({ action: 'get', key: 'compact_assist.enabled' })
    expect(captured()).toContain('true')
  })

  it('returns array as JSON for array-typed keys', () => {
    cmdConfig({ action: 'get', key: 'indexing.skip_files' })
    const out = captured().trim()
    const parsed = JSON.parse(out) as unknown[]
    // Pin the real default content, not just "is a non-empty array" -- that shape check alone would pass even if the returned array held the wrong section's values entirely.
    expect(parsed).toEqual(['coverage.json', 'coverage-final.json'])
  })

  it('throws with a key-not-found message for an unknown key, without also writing directly to stderr (regression: cmdConfig used to emitErr AND throw the same message, double-printing once the CLI guard() catch also prints the thrown error)', () => {
    expect(() => cmdConfig({ action: 'get', key: 'no_such_section.foo' })).toThrow('key not found')
    expect(capturedErr()).toBe('')
  })

  it('throws when key is missing', () => {
    expect(() => cmdConfig({ action: 'get' })).toThrow()
  })

  it('suggests a near-miss key ("did you mean") for a typo\'d known key', () => {
    expect(() => cmdConfig({ action: 'get', key: 'compact_assist.enabld' })).toThrow(/did you mean: compact_assist\.enabled/)
  })

  it('annotates a value that came from a project .token-goat.toml', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', () => {
      cmdConfig({ action: 'get', key: 'compact_assist.max_manifest_chars' })
      expect(captured()).toContain('500')
      expect(captured()).toContain('# from .token-goat.toml')
    })
  })

  it('leaves a globally-resolved value byte-identical even while a project .token-goat.toml exists for OTHER keys', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', () => {
      cmdConfig({ action: 'get', key: 'compact_assist.enabled' })
      // The project file is present but does not pin this key, so the annotation must not appear -- otherwise every key in a project with any config at all would be mislabeled as overridden.
      expect(captured().trim()).toBe('true')
    })
  })

  it('--json names the resolving layer in both directions', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', (dir) => {
      cmdConfig({ action: 'get', key: 'compact_assist.max_manifest_chars', json: true })
      const overridden = JSON.parse(captured()) as Record<string, unknown>
      expect(overridden['source']).toBe('project')
      expect(String(overridden['projectPath'])).toContain(path.basename(dir))
      stdoutLines.length = 0
      cmdConfig({ action: 'get', key: 'compact_assist.enabled', json: true })
      const global_ = JSON.parse(captured()) as Record<string, unknown>
      expect(global_['source']).toBe('global')
      expect('projectPath' in global_).toBe(false)
    })
  })
})

// ── config layer attribution ─────────────────────────────────────────────────

/** Every state of "which layer decided this key's effective value", asserted for `get` AND `list` in BOTH text and `--json`. The states are not independent: `raw project value != effective value` has two causes (validation rejected/clamped it, or an env var outranked it) and reporting one as the other sends the reader to edit the wrong thing, so the pair is pinned as producing different output rather than each being checked in isolation. `compact_assist.max_manifest_chars` is the project-layer probe precisely because it has NO entry in CONFIG_KEY_ENV_OVERRIDES -- no env var can confound it. `hints.min_file_lines_for_hint` is the env probe because it has one. */
describe('cmdConfig layer attribution', () => {
  /** Both commands' text output for one key, so a test can assert they agree in a single place instead of two tests that could later be updated apart. */
  function bothText(key: string): { get: string; listLine: string; listAll: string } {
    stdoutLines.length = 0
    cmdConfig({ action: 'get', key })
    const get = captured().trim()
    stdoutLines.length = 0
    cmdConfig({ action: 'list' })
    const listAll = captured()
    const listLine = listAll.split('\n').find((l) => l.startsWith(`${key} =`)) ?? ''
    return { get, listLine, listAll }
  }

  /** The `--json` twin of {@link bothText}: `get`'s payload and `list`'s `_sources` entry for the same key. */
  function bothJson(key: string): { get: Record<string, unknown>; listSource: Record<string, unknown> | undefined; listAll: Record<string, unknown> } {
    stdoutLines.length = 0
    cmdConfig({ action: 'get', key, json: true })
    const get = JSON.parse(captured()) as Record<string, unknown>
    stdoutLines.length = 0
    cmdConfig({ action: 'list', json: true })
    const listAll = JSON.parse(captured()) as Record<string, unknown>
    const sources = listAll['_sources'] as Record<string, Record<string, unknown>> | undefined
    return { get, listSource: sources?.[key], listAll }
  }

  it('state global: no project file at all leaves both commands unannotated', () => {
    const text = bothText('compact_assist.max_manifest_chars')
    expect(text.get).toBe('1600')
    expect(text.listLine).toBe('compact_assist.max_manifest_chars = 1600')
    const json = bothJson('compact_assist.max_manifest_chars')
    expect(json.get['source']).toBe('global')
    expect('projectPath' in json.get).toBe(false)
    // Absence from _sources is what "global" means in list --json; an entry here would mean list disagrees with get.
    expect(json.listSource).toBeUndefined()
  })

  it('state global: a project file setting only OTHER keys stays byte-identical for an untouched key', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', () => {
      const text = bothText('compact_assist.summary_budget_chars')
      expect(text.get).not.toContain('#')
      expect(text.listLine).not.toContain('#')
      const json = bothJson('compact_assist.summary_budget_chars')
      expect(json.get['source']).toBe('global')
      expect(json.listSource).toBeUndefined()
    })
  })

  it('state project: an in-bounds project value took effect, and get and list say so identically', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', (dir) => {
      const text = bothText('compact_assist.max_manifest_chars')
      expect(text.get).toBe('500  # from .token-goat.toml')
      expect(text.listLine).toBe('compact_assist.max_manifest_chars = 500  # from .token-goat.toml')
      const json = bothJson('compact_assist.max_manifest_chars')
      expect(json.get['source']).toBe('project')
      expect(String(json.get['projectPath'])).toContain(path.basename(dir))
      expect(json.listSource).toEqual({ source: 'project', projectPath: json.get['projectPath'] })
    })
  })

  it('state project: a project value that coincidentally equals the already-effective value is still project, not rejected', () => {
    // 1600 is what compact_assist.max_manifest_chars resolves to with no project file at all (see the global test above). Equality with the effective value is exactly the took-effect condition, so this must NOT be reported as rejected -- an "it differs, therefore something rejected it" reading would be fine here and wrong; this pins the direction.
    inProjectDir('[compact_assist]\nmax_manifest_chars = 1600\n', () => {
      expect(bothText('compact_assist.max_manifest_chars').get).toBe('1600  # from .token-goat.toml')
      expect(bothJson('compact_assist.max_manifest_chars').get['source']).toBe('project')
    })
  })

  it('state project-invalid: an out-of-bounds project value names both values and the violated range', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 43210\n', () => {
      const text = bothText('compact_assist.max_manifest_chars')
      // The three things the reader needs: the project file sets this key, that value is not what is in effect, and what is.
      expect(text.get).toBe('16000  # .token-goat.toml sets 43210 (outside the allowed range 0-16000), not in effect; using 16000')
      expect(text.listLine).toBe('compact_assist.max_manifest_chars = 16000  # .token-goat.toml sets 43210 (outside the allowed range 0-16000), not in effect; using 16000')
      const json = bothJson('compact_assist.max_manifest_chars')
      expect(json.get['source']).toBe('project_invalid')
      expect(json.get['projectValue']).toBe(43210)
      expect(json.get['reason']).toBe('outside the allowed range 0-16000')
      // Not overloaded onto source:'project' -- the value did not come from the project file as written.
      expect(json.get['source']).not.toBe('project')
      expect(json.listSource).toEqual({ source: 'project_invalid', projectPath: json.get['projectPath'], projectValue: 43210, reason: 'outside the allowed range 0-16000' })
    })
  })

  it('state project-invalid: a wrong-typed project value reports the type mismatch, not a range', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = "many"\n', () => {
      const text = bothText('compact_assist.max_manifest_chars')
      expect(text.get).toContain('expected a number, got a string')
      expect(text.get).not.toContain('allowed range')
      expect(bothJson('compact_assist.max_manifest_chars').get['reason']).toBe('expected a number, got a string')
    })
  })

  // HAND-DERIVED: which keys are locked is read off PROJECT_LOCKED_SECTIONS and PROJECT_LOCKED_KEYS in src/config_project.ts, and each default (mcp.confine_reads_to_project_root false, hints.fold_code_bodies true) off src/config_defaults.ts. loadConfig strips a locked key before merging, so whatever the project file says, the effective value is the global one. Dogfooded before the fix: `[mcp] confine_reads_to_project_root = false` printed `false  # from .token-goat.toml`, crediting the value to a file whose value was thrown away.
  it('state global: a locked key the project file sets to the effective value is not credited to the project file', () => {
    inProjectDir('[mcp]\nconfine_reads_to_project_root = false\n', () => {
      const text = bothText('mcp.confine_reads_to_project_root')
      expect(text.get).toBe('false')
      expect(text.listLine).toBe('mcp.confine_reads_to_project_root = false')
      const json = bothJson('mcp.confine_reads_to_project_root')
      expect(json.get['source']).toBe('global')
      expect(json.listSource).toBeUndefined()
    })
  })

  it('state global: the same holds for a locked key inside an unlocked section', () => {
    inProjectDir('[hints]\nfold_code_bodies = true\n', () => {
      expect(bothText('hints.fold_code_bodies').get).toBe('true')
      expect(bothJson('hints.fold_code_bodies').get['source']).toBe('global')
    })
  })

  it('state project-invalid: a locked key the project file sets to another value says why it was ignored', () => {
    inProjectDir('[mcp]\nconfine_reads_to_project_root = true\n', () => {
      const text = bothText('mcp.confine_reads_to_project_root')
      expect(text.get).toBe('false  # .token-goat.toml sets true (a security setting, which only the global config or the environment may set), not in effect; using false')
      const json = bothJson('mcp.confine_reads_to_project_root')
      expect(json.get['source']).toBe('project_invalid')
      expect(json.get['reason']).toBe('a security setting, which only the global config or the environment may set')
    })
    inProjectDir('[hints]\nfold_code_bodies = false\n', () => {
      expect(bothJson('hints.fold_code_bodies').get['reason']).toBe('a security setting, which only the global config or the environment may set')
    })
  })

  it('state env: a SET env var outranks a valid project value, and is reported as env rather than as a rejected project value', () => {
    expect(process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT']).toBeUndefined()
    process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT'] = '42'
    try {
      inProjectDir('[hints]\nmin_file_lines_for_hint = 33\n', () => {
        const text = bothText('hints.min_file_lines_for_hint')
        expect(text.get).toBe('42  # from $TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT')
        expect(text.listLine).toBe('hints.min_file_lines_for_hint = 42  # from $TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT')
        // The project value is 33 and the effective value is 42, so a difference-only rule would call this a rejected project value and send the reader to edit a file that is not the problem.
        expect(text.get).not.toContain('.token-goat.toml')
        expect(text.get).not.toContain('not in effect')
        const json = bothJson('hints.min_file_lines_for_hint')
        expect(json.get['source']).toBe('env')
        expect(json.get['envVar']).toBe('TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT')
        expect(json.listSource).toEqual({ source: 'env', envVar: 'TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT' })
      })
    } finally {
      delete process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT']
      invalidateConfigCache()
    }
  })

  /** Set `vars` for the duration of `fn`, restoring exactly (including previously-unset) afterwards. */
  function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
    const prev = new Map(Object.keys(vars).map((k) => [k, process.env[k]]))
    Object.assign(process.env, vars)
    invalidateConfigCache()
    try {
      return fn()
    } finally {
      for (const [k, v] of prev) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      invalidateConfigCache()
    }
  }

  // HAND-DERIVED: the expected pairs are the entries of CONFIG_KEY_ENV_OVERRIDES, the table loadConfig applies; the text form is one `key = NAME[, NAME]` line per key.
  it('config env lists each key with the environment names that override it, in text and json', () => {
    cmdConfig({ action: 'env', json: true })
    const map = JSON.parse(captured()) as Record<string, string[]>
    expect(map['hints.first_read_symbol_policy']).toContain('TOKEN_GOAT_FIRST_READ_SYMBOL_POLICY')
    expect(Object.keys(map).length).toBe(Object.values(CONFIG_KEY_ENV_OVERRIDES).filter((n) => n.length > 0).length)
    stdoutLines.length = 0
    cmdConfig({ action: 'env' })
    expect(captured()).toContain('hints.first_read_symbol_policy = TOKEN_GOAT_FIRST_READ_SYMBOL_POLICY')
  })

  // HAND-DERIVED: `DENY` is not in the table of values `config set` accepts. The loader used to lower-case it into `deny` while validate and get both called it ignored.
  it('an env enum value spelled in capitals is ignored by the loader, validate and get alike', () => {
    withEnv({ TOKEN_GOAT_FIRST_READ_SYMBOL_POLICY: 'DENY' }, () => {
      expect(loadConfig().hints.first_read_symbol_policy).toBe('warn')
      const get = bothText('hints.first_read_symbol_policy').get
      expect(get).toContain('$TOKEN_GOAT_FIRST_READ_SYMBOL_POLICY sets "DENY" (not one of: warn, deny, off)')
      expect(get).toContain('not in effect; using "warn"')
      stdoutLines.length = 0
      cmdConfig({ action: 'validate', json: true })
      const findings = (JSON.parse(captured()) as { findings: Array<{ kind: string; key: string }> }).findings
      expect(findings.some((x) => x.kind === 'env_value_ignored' && x.key === 'hints.first_read_symbol_policy')).toBe(true)
      process.exitCode = 0
    })
  })

  it('state env-invalid: an out-of-range env var is reported as clamped, not as being in effect', () => {
    // The exact asymmetry this pair closes: an env var and a project file that both supply an out-of-range value are the same situation, and reading back "# from $VAR" tells someone who set 99999999 that 99999999 is what they got.
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: '99999999' }, () => {
      const text = bothText('hints.min_file_lines_for_hint')
      expect(text.get).toBe('1000000  # $TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT sets 99999999 (outside the allowed range 0-1000000), not in effect; using 1000000')
      expect(text.listLine).toBe('hints.min_file_lines_for_hint = 1000000  # $TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT sets 99999999 (outside the allowed range 0-1000000), not in effect; using 1000000')
      const json = bothJson('hints.min_file_lines_for_hint')
      expect(json.get['source']).toBe('env_invalid')
      expect(json.get['envValue']).toBe(99999999)
      expect(json.get['reason']).toBe('outside the allowed range 0-1000000')
      // Not overloaded onto source:'env' -- the value in effect is not what the variable asked for.
      expect(json.get['source']).not.toBe('env')
      expect(json.listSource).toEqual({ source: 'env_invalid', envVar: 'TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT', envValue: 99999999, reason: 'outside the allowed range 0-1000000' })
    })
  })

  it('state env-invalid: an unparseable or empty env var is reported as contributing nothing', () => {
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: 'abc' }, () => {
      const text = bothText('hints.min_file_lines_for_hint')
      // envInt rejects a non-integer string outright and falls back, so the variable is set and yet supplies nothing at all -- previously indistinguishable from it having been applied.
      expect(text.get).toContain('$TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT sets "abc"')
      expect(text.get).toContain('expected a number, got a string')
      expect(text.get).toContain('not in effect')
      expect(bothJson('hints.min_file_lines_for_hint').get['source']).toBe('env_invalid')
    })
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: '   ' }, () => {
      expect(bothText('hints.min_file_lines_for_hint').get).toContain('(empty)')
      expect(bothJson('hints.min_file_lines_for_hint').get['reason']).toBe('empty')
    })
  })

  it('state env-invalid: a boolean env var set to a non-boolean word is reported, not silently dropped', () => {
    withEnv({ TOKEN_GOAT_COMPACT_ASSIST: 'maybe' }, () => {
      const text = bothText('compact_assist.enabled')
      expect(text.get).toContain('$TOKEN_GOAT_COMPACT_ASSIST sets "maybe"')
      expect(text.get).toContain('expected a boolean, got a string')
      expect(bothJson('compact_assist.enabled').get['source']).toBe('env_invalid')
    })
  })

  it('state env: an env var whose value parses to exactly what is already in effect is in-effect, not rejected', () => {
    // The in-effect condition is equality with the effective value, not "the variable changed something". Reporting this as rejected would be the mirror-image false alarm of the bug being fixed.
    const already = bothText('hints.min_file_lines_for_hint').get
    expect(already).not.toContain('#')
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: already }, () => {
      expect(bothText('hints.min_file_lines_for_hint').get).toBe(`${already}  # from $TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT`)
      expect(bothJson('hints.min_file_lines_for_hint').get['source']).toBe('env')
    })
    // Same value, spelled with surrounding whitespace the way a shell export easily produces: envInt trims before parsing, so this is still the in-effect state.
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: ` ${already} ` }, () => {
      expect(bothJson('hints.min_file_lines_for_hint').get['source']).toBe('env')
    })
  })

  it('state global: an unset env var leaves an env-overridable key byte-identical', () => {
    expect(process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT']).toBeUndefined()
    const text = bothText('hints.min_file_lines_for_hint')
    expect(text.get).not.toContain('#')
    expect(text.listLine).not.toContain('#')
    const json = bothJson('hints.min_file_lines_for_hint')
    expect(json.get['source']).toBe('global')
    expect(json.listSource).toBeUndefined()
  })

  it('config set names both values when a clamped env var still shadows the save', () => {
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: '99999999' }, () => {
      cmdConfig({ action: 'set', key: 'hints.min_file_lines_for_hint', value: '7' })
      expect(capturedErr()).toContain('TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT is currently set to 99999999')
      expect(capturedErr()).toContain('taking effect as 1000000')
      expect(capturedErr()).toContain('outside the allowed range 0-1000000')
    })
  })

  it('config validate reports a clamped env var, and stays clean when the env value is fine', () => {
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: '99999999' }, () => {
      cmdConfig({ action: 'validate', json: true })
      const findings = (JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }> }).findings
      const f = findings.find((x) => x.kind === 'env_value_ignored')
      expect(f?.key).toBe('hints.min_file_lines_for_hint')
      expect(f?.suggestion).toBe('$TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT is 99999999 (outside the allowed range 0-1000000); in effect: 1000000')
      expect(process.exitCode).toBe(1)
      process.exitCode = 0
    })
    stdoutLines.length = 0
    withEnv({ TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT: '42' }, () => {
      cmdConfig({ action: 'validate', json: true })
      const findings = (JSON.parse(captured()) as { findings: Array<{ kind: string }> }).findings
      // An in-range env var is not a finding -- flagging every env override would make the gate useless.
      expect(findings.some((x) => x.kind === 'env_value_ignored')).toBe(false)
    })
  })

  it('the two causes of "project raw value differs from effective value" produce different output', () => {
    // Both arms below have project raw != effective. If the implementation collapses them into one state, one of these two assertions must fail -- neither arm can pass with the other's rendering.
    const rejected = inProjectDir('[hints]\nmin_file_lines_for_hint = 99999999\n', () => bothText('hints.min_file_lines_for_hint').get)
    process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT'] = '42'
    let env: string
    try {
      env = inProjectDir('[hints]\nmin_file_lines_for_hint = 33\n', () => bothText('hints.min_file_lines_for_hint').get)
    } finally {
      delete process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT']
      invalidateConfigCache()
    }
    expect(rejected).toContain('.token-goat.toml sets 99999999')
    expect(rejected).not.toContain('TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT')
    expect(env).toContain('$TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT')
    expect(env).not.toContain('.token-goat.toml')
    expect(rejected).not.toBe(env)
  })

  it('state project-unparsed: a malformed project file is reported once by list and inline by get, and never as a per-key project override', () => {
    inProjectDir('[compact_assist\nmax_manifest_chars = 500\n', () => {
      const text = bothText('compact_assist.max_manifest_chars')
      expect(text.get).toContain('failed to parse')
      expect(text.get.startsWith('1600')).toBe(true)
      // A trailing `# ...` comment is a one-line suffix by construction; smol-toml's parse message is multi-line, and letting it through would make `VALUE=$(token-goat config get k)` capture several lines.
      expect(text.get.split('\n')).toHaveLength(1)
      // list states the file-level failure once in its footer; repeating it on every one of ~200 key lines would bury the per-key annotations it sits among.
      expect(text.listLine).toBe('compact_assist.max_manifest_chars = 1600')
      expect(text.listAll).toContain('failed to parse')
      const json = bothJson('compact_assist.max_manifest_chars')
      expect(json.get['source']).toBe('project_unparsed')
      // The one-lining above is presentation only: --json still carries the parser's full multi-line message, so nothing is actually lost.
      expect(String(json.get['parseError'])).toContain('\n')
      expect(json.listSource).toBeUndefined()
      expect((json.listAll['_project_override'] as Record<string, unknown>)['parse_error']).not.toBeNull()
    })
  })

  it('config validate reports a project value that will be ignored, and stays clean when the project value is fine', () => {
    // Without this, a rejected project value is only discoverable by happening to `config get` that exact key.
    inProjectDir('[compact_assist]\nmax_manifest_chars = 43210\n', () => {
      cmdConfig({ action: 'validate', json: true })
      const findings = (JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }>; ok: boolean }).findings
      const f = findings.find((x) => x.kind === 'project_value_ignored')
      expect(f?.key).toBe('compact_assist.max_manifest_chars')
      expect(f?.suggestion).toBe('43210 is outside the allowed range 0-16000; in effect: 16000')
      expect(process.exitCode).toBe(1)
      process.exitCode = 0
      stdoutLines.length = 0
      cmdConfig({ action: 'validate' })
      // The explanation is not a near-miss key name, so it must not be rendered as "did you mean: <sentence>?".
      expect(captured()).toContain('[project_value_ignored] compact_assist.max_manifest_chars (43210 is outside the allowed range 0-16000; in effect: 16000)')
      expect(captured()).not.toContain('did you mean: 43210')
    })
    stdoutLines.length = 0
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', () => {
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string }>; ok: boolean }
      // An in-bounds project value is not a finding -- flagging every project override would make the gate useless.
      expect(parsed.findings.some((x) => x.kind === 'project_value_ignored')).toBe(false)
    })
  })

  it('config validate does not report the retired stats.record_zero_savings key in a project file', () => {
    // HAND-DERIVED: the key was a valid project override until it was retired, so a checked-in .token-goat.toml may still carry it.
    inProjectDir('[stats]\nrecord_zero_savings = true\n', () => {
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string }>; ok: boolean }
      expect(parsed.findings).toEqual([])
      expect(parsed.ok).toBe(true)
    })
  })

  it('config validate reports an unknown project section or key as unknown, with the near-miss the global file gets', () => {
    // HAND-DERIVED: quiet_hour is one edit from the hints key quiet_hours and compact_asist one edit from the compact_assist section, worked out by hand from src/config_defaults.ts; foo matches no section at all.
    inProjectDir('[foo]\nbar = 1\n\n[hints]\nquiet_hour = "x"\n\n[compact_asist]\nmax_manifest_chars = 5\n', () => {
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }>; ok: boolean }
      expect(parsed.findings.map((f) => [f.kind, f.key])).toEqual([['project_unknown_section', 'foo'], ['project_unknown_key', 'hints.quiet_hour'], ['project_unknown_section', 'compact_asist']])
      expect(parsed.findings[1]?.suggestion).toBe('quiet_hours')
      expect(parsed.findings[2]?.suggestion).toBe('compact_assist')
      expect(parsed.ok).toBe(false)
      expect(process.exitCode).toBe(1)
      process.exitCode = 0
      stdoutLines.length = 0
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('[project_unknown_key] hints.quiet_hour (did you mean: quiet_hours?)')
      expect(captured()).toContain('[project_unknown_section] compact_asist (did you mean: compact_assist?)')
      expect(captured()).not.toContain('not usable')
      expect(captured()).toContain('config validate: 3 issues found')
    })
  })

  it('config set warns about a project value that is clamped, naming both values, because the project layer still displaces the save', () => {
    // _buildConfig merges the project raw tree OVER the global one and validates the merged result, so a clamped project value still wins over config.toml -- the save is as much a no-op as in the clean case. Staying silent here would be the mirror of the mislabel this whole change removes.
    inProjectDir('[compact_assist]\nmax_manifest_chars = 43210\n', () => {
      cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '77' })
      expect(capturedErr()).toContain('sets it to 43210')
      expect(capturedErr()).toContain('taking effect as 16000')
      expect(capturedErr()).toContain('outside the allowed range 0-16000')
    })
  })
})

// ── config set → get round-trip (mutation-verify target) ─────────────────────

describe('cmdConfig set', () => {
  it('refuses a fraction for a whole-number key, names the key, and saves nothing', () => {
    const before = fs.existsSync(_testConfigPath) ? fs.readFileSync(_testConfigPath, 'utf8') : ''
    expect(() => cmdConfig({ action: 'set', key: 'indexing.max_db_size_mb', value: '60.5' })).toThrow(/indexing\.max_db_size_mb/)
    expect(fs.existsSync(_testConfigPath) ? fs.readFileSync(_testConfigPath, 'utf8') : '').toBe(before)
  })

  it('accepts a whole value for a whole-number key and a fraction for a float key', () => {
    cmdConfig({ action: 'set', key: 'indexing.max_db_size_mb', value: '60.0' })
    cmdConfig({ action: 'set', key: 'compact_assist.auto_trigger_multiplier', value: '2.5' })
    invalidateConfigCache()
    expect(loadPersistedConfig().indexing.max_db_size_mb).toBe(60)
    expect(loadPersistedConfig().compact_assist.auto_trigger_multiplier).toBe(2.5)
  })

  it('config set writes a multiplier that equals the default when the key is absent', () => {
    fs.rmSync(_testConfigPath, { force: true })
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'compact_assist.auto_trigger_multiplier', value: '2' })
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toMatch(/auto_trigger_multiplier\s*=\s*2(\.0)?\s/)
    invalidateConfigCache()
    expect(isAutoTriggerMultiplierExplicit()).toBe(true)
  })

  it('warns that a project .token-goat.toml shadows the key it just saved', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', () => {
      cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '77' })
      expect(capturedErr()).toContain('.token-goat.toml')
      expect(capturedErr()).toContain('overrides it in this project')
    })
  })

  it('escapes a token-goat marker in the shadowing project path, so a directory name cannot speak in token-goat voice', () => {
    // HAND-DERIVED: a project directory the repo owner named to start with the marker; displaySafeText's escape of "[" is `&#91;`, read off src/paths.ts. Split literal so no guard scanning sources reads this file as carrying a raw marker.
    const marker = '[' + 'tg]'
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${marker} forged-`))
    const prevCwd = process.cwd()
    try {
      fs.writeFileSync(path.join(dir, '.token-goat.toml'), '[compact_assist]\nmax_manifest_chars = 500\n')
      process.chdir(dir)
      invalidateConfigCache()
      cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '77' })
      expect(capturedErr()).toContain('overrides it in this project')
      expect(capturedErr()).not.toContain(`${marker} forged-`)
      expect(capturedErr()).toContain('&#91;tg] forged-')
    } finally {
      process.chdir(prevCwd)
      invalidateConfigCache()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stays silent when a project .token-goat.toml exists but does not pin the key being set', () => {
    inProjectDir('[compact_assist]\nmax_manifest_chars = 500\n', () => {
      cmdConfig({ action: 'set', key: 'compact_assist.summary_budget_chars', value: '123' })
      // A project config that sets unrelated keys shadows nothing; warning here would train the reader to ignore the warning entirely.
      expect(capturedErr()).toBe('')
    })
  })

  it('does not blame an unset env var when a project .token-goat.toml is what shadows the key', () => {
    // The env-shadow guard keys off "effective value differs from what was just written", which is equally true of the project layer; it used to fall back to naming the first REGISTERED env var, so a project-file override told the reader to unset a variable that was never set.
    expect(process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT']).toBeUndefined()
    inProjectDir('[hints]\nmin_file_lines_for_hint = 33\n', () => {
      cmdConfig({action: 'set', key: 'hints.min_file_lines_for_hint', value: '77'})
      expect(capturedErr()).not.toContain('TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT')
      expect(capturedErr()).toContain('overrides it in this project')
    })
  })

  // HAND-DERIVED: mcp.confine_reads_to_project_root is in a locked section (PROJECT_LOCKED_SECTIONS, config_project.ts), so loadConfig drops it from a project file before merging and the file cannot override what was just saved.
  it('does not claim a project .token-goat.toml overrides a locked key it just saved', () => {
    inProjectDir('[mcp]\nconfine_reads_to_project_root = false\n', () => {
      cmdConfig({ action: 'set', key: 'mcp.confine_reads_to_project_root', value: 'true' })
      expect(capturedErr()).toBe('')
      invalidateConfigCache()
      expect(loadConfig().mcp.confine_reads_to_project_root).toBe(true)
    })
  })

  it('config validate accepts "fra,spa" written in a project .token-goat.toml', () => {
    inProjectDir('[image_shrink]\nocr_lang = "fra,spa"\n', () => {
      cmdConfig({ action: 'validate', json: true })
      expect((JSON.parse(captured()) as { findings: unknown[] }).findings).toEqual([])
    })
  })

  it('still warns about a genuinely set env var, naming it', () => {
    process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT'] = '42'
    try {
      cmdConfig({action: 'set', key: 'hints.min_file_lines_for_hint', value: '7'})
      expect(capturedErr()).toContain('TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT is currently set')
    } finally {
      delete process.env['TOKEN_GOAT_MIN_FILE_LINES_FOR_HINT']
      invalidateConfigCache()
    }
  })

  it('round-trip: set a value then get it back', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '99' })
    invalidateConfigCache()
    cmdConfig({ action: 'get', key: 'compact_assist.max_manifest_chars' })
    expect(captured()).toContain('99')
  })

  it('coerces boolean values correctly', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.enabled', value: 'false' })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.compact_assist.enabled).toBe(false)
  })

  it('throws on invalid boolean values', () => {
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.enabled', value: 'True' })).toThrow()
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.enabled', value: 'yes' })).toThrow()
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.enabled', value: 'maybe' })).toThrow()
  })

  it('coerces number values correctly', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.summary_budget_chars', value: '777' })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.compact_assist.summary_budget_chars).toBe(777)
  })

  it('rejects an empty or whitespace-only value for a numeric field instead of silently coercing it to 0 (regression: Number(\'\') === 0 is finite, so a blank --value slipped past the Number.isFinite guard)', () => {
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '' })).toThrow(/expected a number/)
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '   ' })).toThrow(/expected a number/)
  })

  it('still accepts an explicit "0" for a numeric field', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '0' })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.compact_assist.max_manifest_chars).toBe(0)
  })

  it('persists the change to disk (verifying nested-set actually writes)', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '42' })
    const raw = fs.readFileSync(_testConfigPath, 'utf8')
    expect(raw).toContain('max_manifest_chars')
  })

  it('rejects a JSON array of non-string elements for a string-list field instead of silently persisting it, only for it to validate to empty on next load (regression: coerce() only type-checked JSON-array elements when the field was a number list, so a string-list key set to a JSON array of numbers reported success here but validatedStrList later silently filtered it down to [])', () => {
    expect(() => cmdConfig({ action: 'set', key: 'indexing.skip_dirs', value: '[1,2,3]' })).toThrow(/expected a JSON array of strings/)
  })

  it('rejects malformed JSON array syntax with a friendly "expected a JSON array" message instead of a raw JSON.parse SyntaxError (regression: the JSON.parse(raw) call in coerce()\'s array branch had no try/catch, unlike every other rejection path in the same function)', () => {
    expect(() => cmdConfig({ action: 'set', key: 'hints.backoff_thresholds', value: '[1,2,' })).toThrow(/expected a JSON array/)
    expect(() => cmdConfig({ action: 'set', key: 'hints.backoff_thresholds', value: '[1,2,' })).not.toThrow(/Unexpected/)
  })

  it('still accepts a JSON array of strings for a string-list field', () => {
    cmdConfig({ action: 'set', key: 'indexing.skip_dirs', value: '["node_modules","dist"]' })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.indexing.skip_dirs).toEqual(['node_modules', 'dist'])
  })

  it('throws with a key-not-found message for an unknown key, without also writing directly to stderr (regression: double-print via emitErr + throw)', () => {
    expect(() => cmdConfig({ action: 'set', key: 'no_such.key', value: 'x' })).toThrow('key not found')
    expect(capturedErr()).toBe('')
  })

  it('suggests a near-miss key ("did you mean") for a typo\'d known key', () => {
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.enabld', value: 'true' })).toThrow(/did you mean: compact_assist\.enabled/)
  })

  it('throws when key is missing', () => {
    expect(() => cmdConfig({ action: 'set' })).toThrow()
  })

  it('throws when value is missing', () => {
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.enabled' })).toThrow()
  })

  it('--json returns the set value', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '7', json: true })
    const parsed = JSON.parse(captured()) as { key: string; value: unknown }
    expect(parsed.key).toBe('compact_assist.max_manifest_chars')
    expect(parsed.value).toBe(7)
  })

  it('restores default after mutation-verify test', () => {
    const def = defaultConfig()
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: String(def.compact_assist.max_manifest_chars) })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.compact_assist.max_manifest_chars).toBe(def.compact_assist.max_manifest_chars)
  })
})

// ── config set concurrent read-modify-write safety (Fix 6) ──────────────────
//
// cmdConfig's in-process tests above can't exercise the actual race: within one Node process, two synchronous cmdConfig() calls never interleave, so the load -> mutate -> save section always completes atomically regardless of locking. The race only exists across real OS processes racing on the same config.toml, so this spawns two real `token-goat config set` child processes against the built bundle, each setting a *different* key, kicked off back-to-back (no await between the two spawns) so their read-modify-write windows can overlap. Before the fix, the loser's write is silently dropped; after the fix, both keys survive.
describe('config set concurrent writes (regression: unlocked read-modify-write can drop a key)', () => {
  it('both keys survive when two `config set` calls race on different keys', async () => {
    // configPath() resolves off LOCALAPPDATA (Windows) / XDG_DATA_HOME (Linux/macOS) via DATA_DIR, not TOKEN_GOAT_HOME — see src/constants.ts's defaultDataDir(). Isolate both so this spawns against a fresh config.toml instead of the developer's real one.
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfg-race-'))
    const env = { ...process.env, LOCALAPPDATA: tmpDataDir, XDG_DATA_HOME: tmpDataDir }
    const configFile = process.platform === 'win32'
      ? path.join(tmpDataDir, 'dfk-helper', 'token-goat', 'config.toml')
      : path.join(tmpDataDir, 'token-goat', 'config.toml')

    const spawnOne = (key: string, value: string, extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BUNDLE, 'config', 'set', key, value], { env: { ...env, ...extraEnv } })
        let stderr = ''
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
        child.on('error', reject)
        child.on('close', (code) => resolve({ code, stderr }))
      })

    // Relying on bare `spawn` timing to make two full Node cold-starts collide inside the narrow synchronous load->save window is not reliable (observed 0/5 collisions in practice -- one process's whole set finishes before the other even starts reading). TOKEN_GOAT_TEST_RMW_DELAY_MS is a test-only seam in config_commands.ts's applySet that widens the slow process's load->save window so the fast process is guaranteed to run its own full load+mutate+save inside it, deterministically forcing the collision this test exists to catch instead of hoping for one.
    const slow = spawnOne('compact_assist.enabled', 'false', { TOKEN_GOAT_TEST_RMW_DELAY_MS: '500' })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const fast = spawnOne('bash_compress.enabled', 'false')
    const [r1, r2] = await Promise.all([slow, fast])

    expect(r1.code, r1.stderr).toBe(0)
    expect(r2.code, r2.stderr).toBe(0)

    const raw = fs.readFileSync(configFile, 'utf8')
    // Both writers' keys must be present -- neither should have clobbered the other.
    expect(raw).toMatch(/compact_assist[\s\S]*enabled\s*=\s*false/)
    expect(raw).toMatch(/bash_compress[\s\S]*enabled\s*=\s*false/)
  })

  // Regression for the withFileLock(lockPath, applySet) call omitting `waitMs`, which fell back to util.ts's LOCK_WAIT_MS default (2s) instead of the hardened budget applied to session_store.ts's analogous saveSessionState call site (LOCK_WAIT_MS_HARDENED, 15s). A lock holder taking longer than 2s but well under 15s (e.g. this test's own TOKEN_GOAT_TEST_RMW_DELAY_MS seam simulating machine load, not a crash) is entirely legitimate -- it must never be treated as abandoned. Before the fix, the waiter's withFileLock call above timed out at 2s, fell through to an unprotected `applySet()`, and raced the still-lock-holding slow process's eventual write: the slow process's snapshot (captured before the fast process's unprotected write landed) then silently clobbered it on save. After the fix, the waiter's much larger budget covers the full 3s hold, so it waits for the real lock release instead of falling back, and both keys survive.
  it('key set by the fast process survives a slow holder past the pre-fix 2s default wait (regression: missing waitMs falls back to an unprotected write)', async () => {
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfg-race-'))
    const env = { ...process.env, LOCALAPPDATA: tmpDataDir, XDG_DATA_HOME: tmpDataDir }
    const configFile = process.platform === 'win32'
      ? path.join(tmpDataDir, 'dfk-helper', 'token-goat', 'config.toml')
      : path.join(tmpDataDir, 'token-goat', 'config.toml')

    const spawnOne = (key: string, value: string, extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BUNDLE, 'config', 'set', key, value], { env: { ...env, ...extraEnv } })
        let stderr = ''
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
        child.on('error', reject)
        child.on('close', (code) => resolve({ code, stderr }))
      })

    const slow = spawnOne('compact_assist.enabled', 'false', { TOKEN_GOAT_TEST_RMW_DELAY_MS: '3000' })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const fast = spawnOne('bash_compress.enabled', 'false')
    const [r1, r2] = await Promise.all([slow, fast])

    expect(r1.code, r1.stderr).toBe(0)
    expect(r2.code, r2.stderr).toBe(0)

    const raw = fs.readFileSync(configFile, 'utf8')
    // Both writers' keys must be present -- pre-fix, the fast process's unprotected fallback write was clobbered by the slow process's later, lock-protected write.
    expect(raw).toMatch(/compact_assist[\s\S]*enabled\s*=\s*false/)
    expect(raw).toMatch(/bash_compress[\s\S]*enabled\s*=\s*false/)
  }, 20_000)
})

// ── config set input validation hardening (#M23, #M24, #M28) ────────────────

describe('cmdConfig set input validation hardening', () => {
  it('coerces a comma-separated number list into actual numbers, not strings (#M23)', () => {
    cmdConfig({ action: 'set', key: 'hints.backoff_thresholds', value: '1,3,10' })
    invalidateConfigCache()
    const cfg = loadConfig()
    // Pre-fix, the comma-split segments stayed strings and the load-time int-list validator silently filtered them all out, leaving an empty array instead of the intended values.
    expect(cfg.hints.backoff_thresholds).toEqual([1, 3, 10])
  })

  it('still coerces a comma-separated number list after the field was previously emptied to []', () => {
    cmdConfig({ action: 'set', key: 'hints.backoff_thresholds', value: '[]' })
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'hints.backoff_thresholds', value: '1,3,10' })
    invalidateConfigCache()
    const cfg = loadConfig()
    // Pre-fix, coerce() decided "is this a number list?" purely from existing.length > 0. Once the field was emptied to [], that check saw length 0 and treated the field as a plain string list, so the comma-split segments stayed strings and the load-time int-list validator silently filtered them all out to [] again.
    expect(cfg.hints.backoff_thresholds).toEqual([1, 3, 10])
  })

  it('rejects a JSON-array value with non-numeric elements on a number-list key instead of silently discarding it', () => {
    // Pre-fix, the JSON-array branch in coerce() returned JSON.parse(raw) unchecked, so `config set hints.backoff_thresholds '["a","b"]'` reported success and echoed the bad value, but the load-time int-list validator (validatedIntList) then silently filtered it down to [] on the very next load -- a value that "succeeded" but silently vanished.
    expect(() => cmdConfig({ action: 'set', key: 'hints.backoff_thresholds', value: '["a","b"]' })).toThrow()
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.hints.backoff_thresholds).not.toEqual([])
  })

  it('rejects setting an entire config section to a scalar value instead of corrupting it (#M24)', () => {
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist', value: 'oops' })).toThrow('section')
    expect(capturedErr()).toBe('')
    invalidateConfigCache()
    const cfg = loadConfig()
    // The section must still be a valid object with its documented fields intact, not silently replaced with the raw string (which would serialize every field as undefined).
    expect(typeof cfg.compact_assist).toBe('object')
    expect(cfg.compact_assist.max_manifest_chars).toBe(1600)
  })

  it('rejects a config set value above the documented max instead of silently clamping on disk (#M28)', () => {
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '20000' })).toThrow('outside the allowed range')
    expect(capturedErr()).toBe('')
    // The out-of-range value must never reach disk in the first place.
    expect(fs.existsSync(_testConfigPath)).toBe(false)
  })

  it('accepts a config set value exactly at the documented max instead of rejecting the boundary itself (regression: an off-by-one clamp would silently reject/alter the exact max, not just values past it)', () => {
    // compact_assist.max_manifest_chars bounds are {min: 0, max: 16000} -- 16000 itself must be a legal, unclamped value.
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '16000' })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.compact_assist.max_manifest_chars).toBe(16000)
  })

  it('accepts a cross-field clampTo value exactly equal to the field it must not exceed (regression: an off-by-one on the clampTo comparison would reject/alter the exact boundary, not just values past it)', () => {
    // bash_compress.cache_max_bytes_per_output has clampTo: 'bash_compress.cache_max_bytes' -- setting it to exactly the current cache_max_bytes value must be accepted unclamped, not rejected.
    cmdConfig({ action: 'set', key: 'bash_compress.cache_max_bytes', value: '20971520' })
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'bash_compress.cache_max_bytes_per_output', value: '20971520' })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.bash_compress.cache_max_bytes_per_output).toBe(20971520)
  })

  it('rejects a typo\'d compression.profile value instead of silently persisting it and falling back at runtime (#237)', () => {
    // Pre-fix, coerce() returned the raw string unchanged for any non-boolean/number/array field with no revalidation, so `config set compression.profile agressive` reported success and wrote the typo to disk. At runtime, bash_runner.ts's resolveProfile() and dispatch.ts's PROFILE_CAPS[profile] ?? 200 lookup would then silently fall back to the 'balanced' cap with no signal the setting had no effect.
    expect(() => cmdConfig({ action: 'set', key: 'compression.profile', value: 'agressive' })).toThrow('must be one of')
    expect(capturedErr()).toBe('')
    // The invalid value must never reach disk in the first place.
    expect(fs.existsSync(_testConfigPath)).toBe(false)
  })

  it('accepts every valid compression.profile value', () => {
    for (const value of ['auto', 'aggressive', 'balanced', 'minimal']) {
      expect(() => cmdConfig({ action: 'set', key: 'compression.profile', value })).not.toThrow()
      invalidateConfigCache()
      expect(loadConfig().compression.profile).toBe(value)
    }
  })

  it('rejects an unrecognized compact_assist.harness value the same way', () => {
    expect(() => cmdConfig({ action: 'set', key: 'compact_assist.harness', value: 'claudecodex' })).toThrow('must be one of')
    invalidateConfigCache()
    expect(loadConfig().compact_assist.harness).not.toBe('claudecodex')
  })
})

// ── config set warns when an active env var shadows the just-written value ──

describe('cmdConfig set warns when an active env var shadows the write', () => {
  function withEnv(key: string, value: string | undefined, fn: () => void): void {
    const orig = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    invalidateConfigCache()
    try {
      fn()
    } finally {
      if (orig === undefined) delete process.env[key]
      else process.env[key] = orig
      invalidateConfigCache()
    }
  }

  it('emits a stderr warning naming the env var when it forces a different value than what was just written', () => {
    withEnv('TOKEN_GOAT_BASH_COMPRESS', '0', () => {
      cmdConfig({ action: 'set', key: 'bash_compress.enabled', value: 'true' })
      expect(capturedErr()).toContain('warning')
      expect(capturedErr()).toContain('TOKEN_GOAT_BASH_COMPRESS')
      expect(capturedErr()).toContain('bash_compress.enabled')
    })
    // The write to disk must still have gone through despite the active env var — only the runtime effect is shadowed, not the persisted value.
    withEnv('TOKEN_GOAT_BASH_COMPRESS', undefined, () => {
      expect(loadConfig().bash_compress.enabled).toBe(true)
    })
  })

  it('does not warn when the key being set has no env-var override at all', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '55' })
    expect(capturedErr()).toBe('')
  })

  it('does not warn when an env var is active but its value matches what was just written', () => {
    withEnv('TOKEN_GOAT_BASH_COMPRESS', '1', () => {
      cmdConfig({ action: 'set', key: 'bash_compress.enabled', value: 'true' })
      expect(capturedErr()).toBe('')
    })
  })
})

// ── config set against a corrupt config.toml (#249 regression) ──────────────

// Removes every backup of the test config a test left behind. Backups never overwrite each other, so one left over would send the next backup to a later name.
const removeConfigBackups = (): void => {
  const dir = path.dirname(_testConfigPath)
  for (const n of fs.readdirSync(dir)) {
    if (n.startsWith(`${path.basename(_testConfigPath)}.bak`)) fs.rmSync(path.join(dir, n), { force: true })
  }
}

describe('cmdConfig set backs up a corrupt config.toml instead of silently clobbering it', () => {
  afterEach(removeConfigBackups)

  it('copies the unreadable original to config.toml.bak, warns on stderr, and still applies the requested set', () => {
    const corruptContent = 'this is not [ valid toml ===\n'
    fs.writeFileSync(_testConfigPath, corruptContent, 'utf8')
    invalidateConfigCache()

    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '77' })

    expect(capturedErr()).toContain('config.toml.bak')
    expect(capturedErr()).toMatch(/failed to parse|parse/i)

    const backupPath = `${_testConfigPath}.bak`
    expect(fs.existsSync(backupPath)).toBe(true)
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(corruptContent)

    invalidateConfigCache()
    expect(loadConfig().compact_assist.max_manifest_chars).toBe(77)

    try { fs.unlinkSync(backupPath) } catch { /* ok */ }
  })

  it('does not create a backup or warn when config.toml is simply absent (not corrupt)', () => {
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '33' })
    expect(capturedErr()).toBe('')
    expect(fs.existsSync(`${_testConfigPath}.bak`)).toBe(false)
  })

  it('does not create a backup or warn when config.toml is valid', () => {
    fs.writeFileSync(_testConfigPath, '[compact_assist]\nmax_manifest_chars = 5\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '9' })
    expect(capturedErr()).toBe('')
    expect(fs.existsSync(`${_testConfigPath}.bak`)).toBe(false)
  })
})

describe('config set says when a save drops comments from config.toml', () => {
  it('warns once for a file with comments, and not at all for a file without them', () => {
    fs.writeFileSync(_testConfigPath, '# my note about this machine\n[bash_compress]\nmax_lines = 100 # trimmed\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    const commentWarnings = (): string[] => capturedErr().split('\n').filter((l) => /comment/i.test(l))
    expect(commentWarnings()).toHaveLength(1)

    fs.writeFileSync(_testConfigPath, '[bash_compress]\nmax_lines = 100\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '300' })
    expect(commentWarnings()).toHaveLength(1)
  })
})

// ── config validate exit code (#249 regression) ──────────────────────────────

describe('cmdConfig validate sets a non-zero exit code on findings', () => {
  afterEach(() => {
    process.exitCode = undefined
  })

  it('leaves process.exitCode unset (success) when there are no findings', () => {
    process.exitCode = undefined
    cmdConfig({ action: 'validate' })
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true)
  })

  it('sets process.exitCode = 1 when an unknown section is found', () => {
    fs.writeFileSync(_testConfigPath, '[unknown_xyz]\nfoo = true\n', 'utf8')
    invalidateConfigCache()
    process.exitCode = undefined
    cmdConfig({ action: 'validate' })
    expect(process.exitCode).toBe(1)
  })

  it('sets process.exitCode = 1 when config.toml fails to parse, and reports a parse_error finding', () => {
    fs.writeFileSync(_testConfigPath, 'this is not [ valid toml ===\n', 'utf8')
    invalidateConfigCache()
    process.exitCode = undefined
    cmdConfig({ action: 'validate', json: true })
    expect(process.exitCode).toBe(1)
    const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string }>; ok: boolean }
    expect(parsed.ok).toBe(false)
    expect(parsed.findings.some((f) => f.kind === 'parse_error')).toBe(true)
  })

  it('sets process.exitCode = 1 with --json too, not just the human-readable path', () => {
    fs.writeFileSync(_testConfigPath, '[bogus_section]\nfoo = 1\n', 'utf8')
    invalidateConfigCache()
    process.exitCode = undefined
    cmdConfig({ action: 'validate', json: true })
    expect(process.exitCode).toBe(1)
  })
})

// ── mutate-then-save commands must not bake env overrides into disk (#M21) ───

describe('config set / project exclude / prune do not persist transient env overrides (#M21)', () => {
  function withBashCompressEnvOff(fn: () => void): void {
    const prevEnv = process.env['TOKEN_GOAT_BASH_COMPRESS']
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    invalidateConfigCache()
    try {
      fn()
    } finally {
      if (prevEnv === undefined) delete process.env['TOKEN_GOAT_BASH_COMPRESS']
      else process.env['TOKEN_GOAT_BASH_COMPRESS'] = prevEnv
      invalidateConfigCache()
    }
  }

  it('config set does not bake a TOKEN_GOAT_BASH_COMPRESS override into bash_compress.enabled on disk', () => {
    withBashCompressEnvOff(() => {
      cmdConfig({ action: 'set', key: 'compact_assist.max_manifest_chars', value: '50' })
    })
    // The env override is gone again now, so loadConfig() reflects disk only.
    expect(loadConfig().bash_compress.enabled).toBe(true)
  })

  it('project exclude does not bake a TOKEN_GOAT_BASH_COMPRESS override into bash_compress.enabled on disk', () => {
    withBashCompressEnvOff(() => {
      cmdProject({ action: 'exclude', pathArg: '/tmp/env-test-proj' })
    })
    expect(loadConfig().bash_compress.enabled).toBe(true)
  })

  it('project prune does not bake a TOKEN_GOAT_BASH_COMPRESS override into bash_compress.enabled on disk', () => {
    withBashCompressEnvOff(() => {
      cmdProject({ action: 'prune' })
    })
    expect(loadConfig().bash_compress.enabled).toBe(true)
  })
})

// ── config validate ──────────────────────────────────────────────────────────

describe('cmdConfig validate', () => {
  it('reports no issues for an absent config (defaults only)', () => {
    cmdConfig({ action: 'validate' })
    expect(captured()).toContain('no issues found')
  })

  it('detects an unknown top-level section', () => {
    fs.writeFileSync(_testConfigPath, '[unknown_xyz]\nfoo = true\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'validate' })
    const out = captured()
    expect(out).toContain('unknown_section')
    expect(out).toContain('unknown_xyz')
  })

  it('detects an unknown key within a known section', () => {
    fs.writeFileSync(_testConfigPath, '[compact_assist]\nno_such_key_xyz = true\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'validate' })
    const out = captured()
    expect(out).toContain('unknown_key')
    expect(out).toContain('no_such_key_xyz')
  })

  // HAND-DERIVED: `[stats] record_zero_savings = false` is the section a pre-11c73905 full-snapshot save wrote into every config.toml (the key's default was false), worked out from that save path, not from running validate.
  describe('the retired stats.record_zero_savings key', () => {
    const OLD_SAVE = '[stats]\nrecord_zero_savings = false\n\n[hints]\nmin_file_lines_for_hint = 7\n'

    it('is no longer a config key: get and set both refuse it', () => {
      expect(() => cmdConfig({ action: 'get', key: 'stats.record_zero_savings' })).toThrow('key not found')
      expect(() => cmdConfig({ action: 'set', key: 'stats.record_zero_savings', value: 'true' })).toThrow()
      expect('stats' in (loadConfig() as unknown as Record<string, unknown>)).toBe(false)
    })

    it('still loads from an old config.toml, with the other keys in it intact', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      expect(loadConfig().hints.min_file_lines_for_hint).toBe(7)
    })

    it('gives validate nothing to report and leaves the exit code clean', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      process.exitCode = undefined
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('no issues found')
      expect(process.exitCode).toBeUndefined()
    })

    it('still flags a real typo next to it in the same section', () => {
      fs.writeFileSync(_testConfigPath, '[stats]\nrecord_zero_savings = false\nbogus_key = 1\n', 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('stats')
      expect(captured()).toContain('1 issue found')
      process.exitCode = undefined
    })

    it('drops out of config.toml on the next save', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'set', key: 'hints.min_file_lines_for_hint', value: '9' })
      const saved = fs.readFileSync(_testConfigPath, 'utf8')
      expect(saved).not.toContain('record_zero_savings')
      expect(saved).toContain('min_file_lines_for_hint = 9')
    })
  })

  // HAND-DERIVED: an old full-snapshot save wrote each of these keys; none has a reader, so the loader must still accept the file while `config set` says why the key is gone.
  describe('the retired skill_preservation and hints keys with no reader', () => {
    const OLD_SAVE = '[skill_preservation]\nmax_cache_bytes = 1\ncompress_bodies = false\nenabled = false\n\n[hints]\njson_sidecar = true\nmin_file_lines_for_hint = 7\n'

    it('config set names the key as retired', () => {
      expect(() => cmdConfig({ action: 'set', key: 'skill_preservation.max_cache_bytes', value: '1' })).toThrow('retired')
      expect(() => cmdConfig({ action: 'set', key: 'hints.json_sidecar', value: 'true' })).toThrow('retired')
    })

    it('still loads from an old config.toml with the live keys intact', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      expect(loadConfig().skill_preservation.enabled).toBe(false)
      expect(loadConfig().hints.min_file_lines_for_hint).toBe(7)
    })

    it('gives validate nothing to report', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      process.exitCode = undefined
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('no issues found')
      expect(process.exitCode).toBeUndefined()
    })

    it('drops out of config.toml on the next save', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'set', key: 'hints.min_file_lines_for_hint', value: '9' })
      const saved = fs.readFileSync(_testConfigPath, 'utf8')
      expect(saved).not.toContain('max_cache_bytes')
      expect(saved).not.toContain('json_sidecar')
      expect(saved).toContain('min_file_lines_for_hint = 9')
    })
  })

  // HAND-DERIVED: `[image_shrink] ocr_enabled = true` is what every full-snapshot save wrote while the key existed (its default was true); the hook OCR it switched was removed in 0b292b91, so the key now switches nothing. Unlike [stats], [image_shrink] stays a live section, so validate's known-section path is the one that has to skip it.
  describe('the retired image_shrink.ocr_enabled key', () => {
    const OLD_SAVE = '[image_shrink]\nocr_enabled = false\njpeg_quality = 61\n\n[hints]\nmin_file_lines_for_hint = 7\n'

    it('is no longer a config key: get and set both refuse it', () => {
      expect(() => cmdConfig({ action: 'get', key: 'image_shrink.ocr_enabled' })).toThrow('key not found')
      expect(() => cmdConfig({ action: 'set', key: 'image_shrink.ocr_enabled', value: 'false' })).toThrow()
      expect('ocr_enabled' in (loadConfig().image_shrink as unknown as Record<string, unknown>)).toBe(false)
    })

    it('still loads from an old config.toml, with the other keys in it intact', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      expect(loadConfig().image_shrink.jpeg_quality).toBe(61)
      expect(loadConfig().hints.min_file_lines_for_hint).toBe(7)
    })

    it('gives validate nothing to report and leaves the exit code clean', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      process.exitCode = undefined
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('no issues found')
      expect(process.exitCode).toBeUndefined()
    })

    it('gives validate nothing to report in a project file either', () => {
      inProjectDir('[image_shrink]\nocr_enabled = false\n', () => {
        cmdConfig({ action: 'validate', json: true })
        const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string }>; ok: boolean }
        expect(parsed.findings).toEqual([])
        expect(parsed.ok).toBe(true)
      })
    })

    it('still flags a real typo next to it in the same section', () => {
      fs.writeFileSync(_testConfigPath, '[image_shrink]\nocr_enabled = false\nocr_enabeld = 1\n', 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('ocr_enabeld')
      expect(captured()).toContain('1 issue found')
      process.exitCode = undefined
    })

    it('drops out of config.toml on the next save', () => {
      fs.writeFileSync(_testConfigPath, OLD_SAVE, 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'set', key: 'hints.min_file_lines_for_hint', value: '9' })
      const saved = fs.readFileSync(_testConfigPath, 'utf8')
      expect(saved).not.toContain('ocr_enabled')
      expect(saved).toContain('jpeg_quality = 61')
      expect(saved).toContain('min_file_lines_for_hint = 9')
    })
  })

  it('suggests a close match for an unknown section', () => {
    fs.writeFileSync(_testConfigPath, '[compact_assit]\nenabled = true\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'validate' })
    expect(captured()).toContain('compact_assist')
  })

  it('--json returns findings array', () => {
    fs.writeFileSync(_testConfigPath, '[bogus_section]\nfoo = 1\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'validate', json: true })
    const parsed = JSON.parse(captured()) as { findings: unknown[]; ok: boolean }
    expect(Array.isArray(parsed.findings)).toBe(true)
    expect(parsed.ok).toBe(false)
  })

  // HAND-DERIVED: 500 sits below the 1000-token floor that `config set overflow_guard.max_tokens 500` refuses with "out of range", so the loader raises it to 1000; the file still says 500.
  describe('a config.toml value the loader rejects or clamps', () => {
    afterEach(() => { process.exitCode = undefined })

    it('is reported as value_ignored, naming the cause and the value in effect', () => {
      fs.writeFileSync(_testConfigPath, '[overflow_guard]\nmax_tokens = 500\n', 'utf8')
      invalidateConfigCache()
      expect(loadConfig().overflow_guard.max_tokens).toBe(1000)
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }>; ok: boolean }
      expect(parsed.findings).toEqual([{ kind: 'value_ignored', key: 'overflow_guard.max_tokens', suggestion: '500 is outside the allowed range 1000-1000000; in effect: 1000' }])
      expect(parsed.ok).toBe(false)
      expect(process.exitCode).toBe(1)
    })

    it('reads the same way in the text report', () => {
      fs.writeFileSync(_testConfigPath, '[overflow_guard]\nmax_tokens = 500\n', 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('[value_ignored] overflow_guard.max_tokens (500 is outside the allowed range 1000-1000000; in effect: 1000)')
      expect(captured()).toContain('config validate: 1 issue found')
    })

    it('is still reported when an env var overrides the key, with the env value as the one in effect', () => {
      fs.writeFileSync(_testConfigPath, '[overflow_guard]\nmax_tokens = 500\n', 'utf8')
      invalidateConfigCache()
      process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS'] = '5000'
      try {
        cmdConfig({ action: 'validate', json: true })
      } finally {
        delete process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS']
        invalidateConfigCache()
      }
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }> }
      expect(parsed.findings).toEqual([{ kind: 'value_ignored', key: 'overflow_guard.max_tokens', suggestion: '500 is outside the allowed range 1000-1000000; in effect: 5000' }])
    })

    // HAND-DERIVED: 20 MiB per output against the default 16 MiB total; the loader caps the per-output value at the total.
    it('reports a per-output cache limit above the total as capped by it', () => {
      fs.writeFileSync(_testConfigPath, '[bash_compress]\ncache_max_bytes_per_output = 20971520\n', 'utf8')
      invalidateConfigCache()
      expect(loadConfig().bash_compress.cache_max_bytes_per_output).toBe(16 * 1024 * 1024)
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }> }
      expect(parsed.findings).toHaveLength(1)
      expect(parsed.findings[0]?.kind).toBe('value_ignored')
      expect(parsed.findings[0]?.key).toBe('bash_compress.cache_max_bytes_per_output')
      expect(parsed.findings[0]?.suggestion).toContain('above bash_compress.cache_max_bytes, which caps it')
    })

    it('names a value of the wrong type', () => {
      fs.writeFileSync(_testConfigPath, '[overflow_guard]\nmax_tokens = "lots"\n', 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }> }
      expect(parsed.findings).toEqual([{ kind: 'value_ignored', key: 'overflow_guard.max_tokens', suggestion: '"lots" is expected a number, got a string; in effect: 25000' }])
    })

    // `config set` saves every field of loadPersistedConfig(), so this is the file a first `config set` leaves behind.
    it('reports nothing for a config.toml holding every default, as a full save writes it', () => {
      saveConfig(loadPersistedConfig())
      invalidateConfigCache()
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: unknown[]; ok: boolean }
      expect(parsed.findings).toEqual([])
      expect(parsed.ok).toBe(true)
    })

    it('reports nothing for a stale default the loader replaces on purpose', () => {
      fs.writeFileSync(_testConfigPath, '[hints]\nlarge_read_redirect_bytes = 45000\n', 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('config validate: no issues found')
    })

    it('reports nothing for an in-range value', () => {
      fs.writeFileSync(_testConfigPath, '[overflow_guard]\nmax_tokens = 5000\n', 'utf8')
      invalidateConfigCache()
      cmdConfig({ action: 'validate' })
      expect(captured()).toContain('config validate: no issues found')
    })
  })
})

// ── config unknown action ────────────────────────────────────────────────────

describe('cmdConfig unknown action', () => {
  it('throws on an unknown action, without also writing directly to stderr (regression: double-print via emitErr + throw)', () => {
    expect(() => cmdConfig({ action: 'bogus_action' })).toThrow('unknown action')
    expect(capturedErr()).toBe('')
  })
})

// ── project list ─────────────────────────────────────────────────────────────

describe('cmdProject list', () => {
  it('lists blocked roots from config', () => {
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = ['/some/excluded/path']
    saveConfig(cfg)
    invalidateConfigCache()
    cmdProject({ action: 'list' })
    const out = captured()
    expect(out).toContain('/some/excluded/path')
  })

  it('--json includes blocked_roots array', () => {
    cmdProject({ action: 'list', json: true })
    const parsed = JSON.parse(captured()) as { blocked_roots: string[] }
    expect(Array.isArray(parsed.blocked_roots)).toBe(true)
  })
})

// ── project exclude ───────────────────────────────────────────────────────────

describe('cmdProject exclude', () => {
  it('appends the path to blocked_roots', () => {
    cmdProject({ action: 'exclude', pathArg: '/tmp/fake-proj' })
    invalidateConfigCache()
    const cfg = loadConfig()
    expect(cfg.worker.blocked_roots.some((r) => r.includes('fake-proj'))).toBe(true)
  })

  it('is idempotent — does not duplicate', () => {
    cmdProject({ action: 'exclude', pathArg: '/tmp/fake-proj' })
    invalidateConfigCache()
    cmdProject({ action: 'exclude', pathArg: '/tmp/fake-proj' })
    invalidateConfigCache()
    const cfg = loadConfig()
    const count = cfg.worker.blocked_roots.filter((r) => r.includes('fake-proj')).length
    expect(count).toBe(1)
  })

  it('is idempotent on a case-insensitive filesystem even when the re-excluded path differs only in casing (regression: the dedup check was a bare string-equality .includes(), not folded through foldPath/normalizePath like every other blocked_roots consumer, e.g. isUnderBlockedRoot)', () => {
    const prevCaseEnv = process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS
    process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = '1'
    try {
      cmdProject({ action: 'exclude', pathArg: '/tmp/Fold-Case-Proj' })
      invalidateConfigCache()
      cmdProject({ action: 'exclude', pathArg: '/tmp/fold-case-proj' })
      invalidateConfigCache()
      const cfg = loadConfig()
      const count = cfg.worker.blocked_roots.filter((r) => r.toLowerCase().includes('fold-case-proj')).length
      expect(count).toBe(1)
    } finally {
      if (prevCaseEnv === undefined) delete process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS
      else process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = prevCaseEnv
    }
  })

  it('throws when path is missing', () => {
    expect(() => cmdProject({ action: 'exclude' })).toThrow()
  })
})

// ── project prune ─────────────────────────────────────────────────────────────

describe('cmdProject prune', () => {
  it('removes non-existent roots and keeps existing ones', () => {
    const real = tmpHome
    const fake = path.join(tmpHome, 'tg-gone-excluded')
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = [real, fake]
    saveConfig(cfg)
    invalidateConfigCache()
    cmdProject({ action: 'prune' })
    invalidateConfigCache()
    const after = loadConfig()
    expect(after.worker.blocked_roots).toContain(real)
    expect(after.worker.blocked_roots).not.toContain(fake)
  })

  it('--json includes pruned count', () => {
    cmdProject({ action: 'prune', json: true })
    const parsed = JSON.parse(captured()) as { pruned: number; blocked_roots: string[] }
    expect(typeof parsed.pruned).toBe('number')
    expect(Array.isArray(parsed.blocked_roots)).toBe(true)
  })

  it('--dry-run reports what would be pruned without touching the config file', () => {
    const real = tmpHome
    const fake = path.join(tmpHome, 'tg-gone-excluded')
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = [real, fake]
    saveConfig(cfg)
    invalidateConfigCache()

    cmdProject({ action: 'prune', dryRun: true })

    invalidateConfigCache()
    const after = loadConfig()
    expect(after.worker.blocked_roots).toContain(real)
    expect(after.worker.blocked_roots).toContain(fake)
  })

  /** A file deleted under a root that still exists is the largest category of dead index rows, and the only thing that ever reclaimed it was the worker daemon's own sweep, on a 24-hour cadence: `project prune` never called sweepKnownRoots and answered "Nothing to do" against an index that had plenty to do. Measured on a real index of 14,062 rows across 38 registered roots at the time this was written: 3 dead rows the command declined to reclaim. Provenance: HAND-DERIVED. The fixture indexes a real file into a real temp root, registers that root the way the edit hook does, then deletes the file -- so the expectation (one row before, none after) is computed from the inputs, not read off the pruner. */
  it('reclaims a file row whose file was deleted under a root that still exists', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prune-live-'))
    // recordKnownRoot registers what findProject resolves, and findProject needs a marker: without one the root is never registered and the sweep has nothing to walk, which is a silent pass rather than a failure.
    fs.mkdirSync(path.join(root, '.git'))
    const file = path.join(root, 'gone.ts')
    fs.writeFileSync(file, 'export function soonGone(): number { return 1 }' + String.fromCharCode(10), 'utf-8')
    indexFileSync(file)
    recordKnownRoot(file)
    const countRow = (): number =>
      (getDb(globalDbPath()).prepare('SELECT COUNT(*) AS c FROM files WHERE path = ?').get(normalizePath(file)) as { c: number }).c
    expect(countRow(), 'the fixture must actually index, or this asserts on an empty set').toBe(1)

    fs.rmSync(file)
    cmdProject({ action: 'prune', dryRun: true, json: true })
    const preview = JSON.parse(captured()) as { wouldPruneDeadFileRows: number }
    expect(preview.wouldPruneDeadFileRows, 'the preview must see the dead row').toBeGreaterThanOrEqual(1)
    expect(countRow(), 'a dry run must not delete anything').toBe(1)

    stdoutLines.length = 0
    cmdProject({ action: 'prune', json: true })
    const done = JSON.parse(captured()) as { prunedDeadFileRows: number }
    expect(done.prunedDeadFileRows).toBeGreaterThanOrEqual(1)
    expect(countRow(), 'the real run must reclaim the dead row').toBe(0)

    fs.rmSync(root, { recursive: true, force: true })
  })

  it('--dry-run --json reports the would-be-pruned entries without persisting', () => {
    const real = tmpHome
    const fake = path.join(tmpHome, 'tg-gone-excluded')
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = [real, fake]
    saveConfig(cfg)
    invalidateConfigCache()

    cmdProject({ action: 'prune', dryRun: true, json: true })
    const parsed = JSON.parse(captured()) as { dryRun: boolean; wouldPrune: number; stale: string[]; blocked_roots: string[] }
    expect(parsed.dryRun).toBe(true)
    expect(parsed.wouldPrune).toBe(1)
    expect(parsed.stale).toEqual([fake])
    expect(parsed.blocked_roots).toEqual([real, fake])

    invalidateConfigCache()
    const after = loadConfig()
    expect(after.worker.blocked_roots).toContain(fake)
  })
})

// ── project exclude and prune against an unparsed config.toml ───────────────

describe('project exclude and prune leave an unparsed config.toml as it is', () => {
  const corrupt = 'this is not [ valid toml ===\ncompact_assist.enabled = false\n'
  afterEach(removeConfigBackups)

  it('project exclude refuses, backs the file up, and leaves it byte-identical', () => {
    fs.writeFileSync(_testConfigPath, corrupt, 'utf8')
    invalidateConfigCache()
    expect(() => cmdProject({ action: 'exclude', pathArg: path.join(tmpHome, 'private') })).toThrow(/failed to parse/)
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toBe(corrupt)
    expect(fs.readFileSync(`${_testConfigPath}.bak`, 'utf8')).toBe(corrupt)
  })

  it('project prune refuses the same way when it would remove a root', () => {
    fs.writeFileSync(_testConfigPath, corrupt, 'utf8')
    invalidateConfigCache()
    expect(() => cmdProject({ action: 'prune' })).toThrow(/failed to parse/)
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toBe(corrupt)
  })

  it('a second unparsed config gets its own backup and the first backup survives', () => {
    const second = 'another broken = [\n'
    fs.writeFileSync(_testConfigPath, corrupt, 'utf8')
    invalidateConfigCache()
    expect(() => cmdProject({ action: 'prune' })).toThrow(/failed to parse/)
    fs.writeFileSync(_testConfigPath, second, 'utf8')
    invalidateConfigCache()
    expect(() => cmdProject({ action: 'prune' })).toThrow(/failed to parse/)
    const dir = path.dirname(_testConfigPath)
    const contents = fs.readdirSync(dir)
      .filter((n) => n.startsWith(`${path.basename(_testConfigPath)}.bak`))
      .map((n) => fs.readFileSync(path.join(dir, n), 'utf8'))
    expect(contents).toHaveLength(2)
    expect(contents).toContain(corrupt)
    expect(contents).toContain(second)
  })

  it('project prune with nothing to remove does not rewrite config.toml', () => {
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = [tmpHome]
    saveConfig(cfg)
    fs.appendFileSync(_testConfigPath, '# written by hand\n', 'utf8')
    invalidateConfigCache()
    cmdProject({ action: 'prune' })
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toContain('# written by hand')
  })

  it('project prune names each root it removes', () => {
    const gone = path.join(tmpHome, 'tg-no-such-root', 'gone')
    fs.mkdirSync(path.dirname(gone), { recursive: true })
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = [tmpHome, gone]
    saveConfig(cfg)
    invalidateConfigCache()
    cmdProject({ action: 'prune' })
    expect(captured()).toContain(gone)
  })

  it('project prune keeps an exclusion under a mount place and names why and how to remove it', () => {
    const away = '/mnt/tg-away-disk/private'
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = [tmpHome, away]
    saveConfig(cfg)
    invalidateConfigCache()
    cmdProject({ action: 'prune' })
    expect(loadPersistedConfig().worker.blocked_roots).toContain(away)
    const out = captured()
    expect(out).toContain(`kept: ${away}`)
    expect(out).toContain('config set worker.blocked_roots')
  })
})

// HAND-DERIVED: the loader reads image_shrink.ocr_lang by splitting on + , ; and blanks, lower-casing each part and joining with + (config.ts validatedOcrLang), so each spelling below is computed from that rule, not read off the command's output.
describe('config set and validate judge a value the way the loader reads it', () => {
  afterEach(() => { process.exitCode = undefined })

  it.each([
    ['fra,spa', 'fra+spa'],
    ['fra;spa', 'fra+spa'],
    ['fra spa', 'fra+spa'],
    ['FRA, Spa', 'fra+spa'],
    ['  fra  ', 'fra'],
    ['fra+spa', 'fra+spa'],
  ])('config set image_shrink.ocr_lang %j saves the loader spelling %j', (given, kept) => {
    cmdConfig({ action: 'set', key: 'image_shrink.ocr_lang', value: given })
    expect(captured()).toContain(`image_shrink.ocr_lang = "${kept}"`)
    invalidateConfigCache()
    expect(loadPersistedConfig().image_shrink.ocr_lang).toBe(kept)
    expect(loadConfig().image_shrink.ocr_lang).toBe(kept)
  })

  it('config set still refuses an ocr_lang no language is in', () => {
    expect(() => cmdConfig({ action: 'set', key: 'image_shrink.ocr_lang', value: 'zz,qq' })).toThrow(/not valid/)
  })

  it.each([['1e3', 1000], ['7.0', 7], [' 7 ', 7], ['0x10', 16]])('config set hints.min_file_lines_for_hint %j keeps the whole number %j', (given, kept) => {
    cmdConfig({ action: 'set', key: 'hints.min_file_lines_for_hint', value: given })
    invalidateConfigCache()
    expect(loadConfig().hints.min_file_lines_for_hint).toBe(kept)
  })

  it('config set still refuses a fraction for a whole-number key', () => {
    expect(() => cmdConfig({ action: 'set', key: 'hints.min_file_lines_for_hint', value: '7.5' })).toThrow(/not kept as set/)
  })

  it('config validate accepts the environment spelling "fra,spa" and exits 0', () => {
    process.env['TOKEN_GOAT_OCR_LANG'] = 'fra,spa'
    try {
      invalidateConfigCache()
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: unknown[]; ok: boolean }
      expect(parsed.findings).toEqual([])
      expect(process.exitCode ?? 0).toBe(0)
    } finally {
      delete process.env['TOKEN_GOAT_OCR_LANG']
      invalidateConfigCache()
    }
  })

  it('config validate still reports an environment ocr_lang no language is in', () => {
    process.env['TOKEN_GOAT_OCR_LANG'] = 'zz,qq'
    try {
      invalidateConfigCache()
      cmdConfig({ action: 'validate', json: true })
      const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string }> }
      expect(parsed.findings.map((f) => `${f.kind}:${f.key}`)).toEqual(['env_value_ignored:image_shrink.ocr_lang'])
      expect(process.exitCode).toBe(1)
    } finally {
      delete process.env['TOKEN_GOAT_OCR_LANG']
      invalidateConfigCache()
    }
  })

  it('config validate accepts "fra,spa" written in config.toml', () => {
    fs.writeFileSync(_testConfigPath, '[image_shrink]\nocr_lang = "fra,spa"\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'validate', json: true })
    expect((JSON.parse(captured()) as { findings: unknown[] }).findings).toEqual([])
  })

  // The loader keeps only a value of the key's own kind and falls back to the default for any other, so each pair below runs as the default while the file says otherwise.
  it.each([
    ['a number for an on/off key', 'compact_assist', 'enabled = 1', 'compact_assist.enabled', 'expected a boolean, got a number'],
    ['a number for a list', 'worker', 'blocked_roots = 5', 'worker.blocked_roots', 'expected a list, got a number'],
    ['a number for text', 'worker', 'priority = 5', 'worker.priority', 'expected a string, got a number'],
    ['text for a list', 'worker', 'blocked_roots = "C:/private"', 'worker.blocked_roots', 'expected a list, got a string'],
    ['a list for text', 'screenshot', 'chrome_path = ["a"]', 'screenshot.chrome_path', 'expected a string, got a list'],
    ['text for a number', 'hints', 'min_file_lines_for_hint = "7"', 'hints.min_file_lines_for_hint', 'expected a number, got a string'],
    ['on/off for a number', 'hints', 'min_file_lines_for_hint = true', 'hints.min_file_lines_for_hint', 'expected a number, got a boolean'],
    ['text for an on/off key', 'compact_assist', 'enabled = "yes"', 'compact_assist.enabled', 'expected a boolean, got a string'],
  ])('config validate reports %s and exits 1', (_name, section, line, key, why) => {
    fs.writeFileSync(_testConfigPath, `[${section}]\n${line}\n`, 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'validate', json: true })
    const parsed = JSON.parse(captured()) as { findings: Array<{ kind: string; key: string; suggestion?: string }>; ok: boolean }
    const f = parsed.findings.find((x) => x.key === key)
    expect(f?.kind).toBe('value_ignored')
    expect(f?.suggestion).toContain(why)
    expect(parsed.ok).toBe(false)
    expect(process.exitCode).toBe(1)
  })

  it('config validate stays clean for a number written for a number key', () => {
    fs.writeFileSync(_testConfigPath, '[hints]\nmin_file_lines_for_hint = 7\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'validate', json: true })
    expect((JSON.parse(captured()) as { findings: unknown[] }).findings).toEqual([])
  })
})

describe('isStaleBlockedRoot', () => {
  const gone = path.join(path.parse(process.cwd()).root, 'tg-gone-root', 'proj')
  const drive = path.parse(gone).root
  it('treats a root missing from a present drive as stale', () => {
    expect(isStaleBlockedRoot(gone, (p) => p === drive || p === path.dirname(gone))).toBe(true)
  })
  it('keeps a root whose drive is missing, since an unplugged drive looks the same', () => {
    expect(isStaleBlockedRoot(gone, () => false)).toBe(false)
  })
  it('keeps a root that exists', () => {
    expect(isStaleBlockedRoot(gone, () => true)).toBe(false)
  })
  // HAND-DERIVED: the mount places are the ones the brief names (Linux /mnt, /media, /run/media; macOS /Volumes); an unmounted disk leaves its mount point's parent present and the folder missing.
  it.each(['/mnt/d/private', '/media/me/usb/private', '/run/media/me/usb/private', '/Volumes/Backup/private'])('keeps %s even when its parent folder exists', (root) => {
    expect(isStaleBlockedRoot(root, (p) => p !== root)).toBe(false)
  })
  it('still prunes a missing folder under an existing plain parent', () => {
    expect(isStaleBlockedRoot('/home/me/gone', (p) => p === '/home/me' || p === '/')).toBe(true)
  })
  it('keeps a missing folder whose parent is missing as well', () => {
    expect(isStaleBlockedRoot('/home/me/gone/deeper', (p) => p === '/home/me' || p === '/')).toBe(false)
  })
  it('keeps a missing Windows drive and prunes a missing folder on a present drive', () => {
    expect(isStaleBlockedRoot('E:\\private', () => false)).toBe(false)
    expect(isStaleBlockedRoot('E:\\private', (p) => p === 'E:\\')).toBe(true)
  })
})

// Regression: `project prune`'s help text has always described "prune = remove stale entries", but the implementation only ever touched cfg.worker.blocked_roots -- it never purged already- indexed rows for files under the OS system temp directory (scratch checkouts, ad hoc debugging copies). These cover the retroactive-cleanup half now wired in alongside the existing blocked_roots pruning.
describe('cmdProject prune retroactively removes indexed system-temp files', () => {
  let tempDir: string
  let nonTempDir: string

  function symbolCount(key: string): number {
    const db = getDb(globalDbPath())
    const row = db.prepare('SELECT COUNT(*) AS n FROM symbols WHERE file_path = ?').get(key) as { n: number }
    return row.n
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cmdproject-prune-'))
    nonTempDir = fs.mkdtempSync(path.join(process.cwd(), 'tg-cmdproject-prune-nontemp-'))
  })

  afterEach(() => {
    const db = getDb(globalDbPath())
    for (const d of [tempDir, nonTempDir]) {
      const prefix = normalizePath(d)
      try { db.prepare('DELETE FROM symbols WHERE file_path LIKE ?').run(`${prefix}%`) } catch { /* ok */ }
      try { db.prepare('DELETE FROM files WHERE path LIKE ?').run(`${prefix}%`) } catch { /* ok */ }
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* ok */ }
    try { fs.rmSync(nonTempDir, { recursive: true, force: true }) } catch { /* ok */ }
  })

  it('non-json prune purges indexed rows under system temp and keeps real-project rows', () => {
    const tempFile = path.join(tempDir, 'scratch.ts')
    fs.writeFileSync(tempFile, 'export const scratchSym = 1\n')
    const tempKey = normalizePath(tempFile)
    indexFileSync(tempKey, globalDbPath())

    const realFile = path.join(nonTempDir, 'real.ts')
    fs.writeFileSync(realFile, 'export const realSym = 1\n')
    const realKey = normalizePath(realFile)
    indexFileSync(realKey, globalDbPath())

    // Each fixture file declares exactly one export -- pin the exact symbol count instead of just ">0", so a regression that indexed the same file's symbol twice (still non-empty) is caught too.
    expect(symbolCount(tempKey)).toBe(1)
    expect(symbolCount(realKey)).toBe(1)

    cmdProject({ action: 'prune' })

    expect(symbolCount(tempKey)).toBe(0)
    expect(symbolCount(realKey)).toBe(1)
  })

  it('--json reports a prunedTempFiles count', () => {
    const tempFile = path.join(tempDir, 'scratch2.ts')
    fs.writeFileSync(tempFile, 'export const scratchSym2 = 1\n')
    const tempKey = normalizePath(tempFile)
    indexFileSync(tempKey, globalDbPath())

    cmdProject({ action: 'prune', json: true })
    const parsed = JSON.parse(captured()) as { pruned: number; blocked_roots: string[]; prunedTempFiles: number }
    // Exactly one temp file was indexed in this test's scope -- pin the exact count instead of just ">0", so a regression that double-counted or over-pruned unrelated files is caught.
    expect(parsed.prunedTempFiles).toBe(1)
    expect(symbolCount(tempKey)).toBe(0)
  })

  it('--dry-run reports staleTempFiles without deleting them', () => {
    const tempFile = path.join(tempDir, 'scratch3.ts')
    fs.writeFileSync(tempFile, 'export const scratchSym3 = 1\n')
    const tempKey = normalizePath(tempFile)
    indexFileSync(tempKey, globalDbPath())

    cmdProject({ action: 'prune', dryRun: true, json: true })
    const parsed = JSON.parse(captured()) as { wouldPruneTempFiles: number; staleTempFiles: string[] }
    expect(parsed.wouldPruneTempFiles).toBe(1)
    expect(parsed.staleTempFiles).toContain(tempKey)
    expect(symbolCount(tempKey)).toBe(1)
  })
})

// ── compact-doc ──────────────────────────────────────────────────────────────

describe('cmdCompactDoc', () => {
  it('emits a compact for a markdown file with a COMPACT_END marker', () => {
    const md = path.join(tmpHome, 'test.md')
    fs.writeFileSync(md, '# Title\n\n<!-- COMPACT_END -->\n\n## Section\n\nAnother paragraph here. More text here.\n', 'utf8')
    cmdCompactDoc({ filePath: md })
    // The message embeds tmpHome's own randomly-generated path, so an exact-string pin isn't possible here -- pin the real structural content instead of just ">0" so a regression that dropped the sidecar-path confirmation text (still non-empty) is caught too.
    expect(captured()).toMatch(/^Compact sidecar built at .+\(source: .+\)\. Use --show to print it, --force to rebuild\.\n$/)
  })

  it('throws when file does not exist', () => {
    expect(() => cmdCompactDoc({ filePath: '/no/such/file.md' })).toThrow('compact-doc')
    expect(capturedErr()).toBe('')
  })

  it('--heading filters to a specific section', () => {
    const md = path.join(tmpHome, 'multi.md')
    fs.writeFileSync(md, '# Title\n\nIntro text.\n\n## Install\n\nRun npm install to set up.\n\n## Usage\n\nRun it to use.\n', 'utf8')
    cmdCompactDoc({ filePath: md, heading: 'Install' })
    const out = captured()
    expect(out.toLowerCase()).toContain('install')
    expect(out.toLowerCase()).not.toContain('usage')
  })

  // HAND-DERIVED: a document with no heading line has nothing the extractive pass keeps, so it must not be stored as an empty compact.
  it('refuses a document without headings, stores nothing and names the reason', () => {
    const md = path.join(tmpHome, 'plain.md')
    fs.writeFileSync(md, 'Just a paragraph.\nAnd another line.\n', 'utf8')
    expect(() => cmdCompactDoc({ filePath: md })).toThrow(/no headings/)
    expect(fs.existsSync(compactPathFor(md))).toBe(false)
    expect(captured()).toBe('')
  })

  it('still builds a compact for a document that has a heading', () => {
    const md = path.join(tmpHome, 'headed.md')
    fs.writeFileSync(md, 'Intro line.\n\n# Title\nBody line.\n', 'utf8')
    cmdCompactDoc({ filePath: md })
    expect(fs.existsSync(compactPathFor(md))).toBe(true)
  })

  it('--json wraps the compact', () => {
    const md = path.join(tmpHome, 'j.md')
    fs.writeFileSync(md, '# Doc\n\nIntro text.\n\n<!-- COMPACT_END -->\n\nBody text here.\n', 'utf8')
    cmdCompactDoc({ filePath: md, json: true })
    const parsed = JSON.parse(captured()) as { path: string; compact: string }
    expect(typeof parsed.compact).toBe('string')
    // Pin the exact deterministic compact text (everything up to and including the COMPACT_END marker) instead of just ">0", so a regression that truncated too early/late or dropped the marker itself (still non-empty) is caught too.
    expect(parsed.compact).toBe('# Doc\nIntro text.\n<!-- COMPACT_END -->\n')
  })
})

// ── compact-doc: extractive sidecar pipeline (--force/--sentences/--show) ─────

describe('cmdCompactDoc extractive sidecar pipeline', () => {
  function writeDoc(name: string): string {
    const md = path.join(tmpHome, name)
    fs.writeFileSync(
      md,
      '# Title\nLine 1\nLine 2\nLine 3\nLine 4\n\n## Section 2\nOther 1\nOther 2\nOther 3\n',
      'utf8',
    )
    return md
  }

  it('builds a sidecar on disk and prints a short confirmation (no full body) by default', () => {
    const md = writeDoc('default.md')
    const compactPath = compactPathFor(md)

    cmdCompactDoc({ filePath: md })

    expect(fs.existsSync(compactPath)).toBe(true)
    expect(isCompactFresh(compactPath, md)).toBe(true)
    const out = captured()
    expect(out).toContain(compactPath)
    expect(out).not.toContain('Line 3')
  })

  it('--show prints the built sidecar content to stdout', () => {
    const md = writeDoc('show.md')
    cmdCompactDoc({ filePath: md, show: true })

    const out = captured()
    expect(out).toContain('# Title')
    expect(out).toContain('## Section 2')
  })

  it('--sentences controls how many lines per section are kept', () => {
    const md1 = writeDoc('sentences1.md')
    cmdCompactDoc({ filePath: md1, show: true, sentences: '1' })
    const out1 = captured()

    stdoutLines.length = 0
    const md2 = writeDoc('sentences4.md')
    cmdCompactDoc({ filePath: md2, show: true, sentences: '4' })
    const out2 = captured()

    expect(out1).toContain('Line 1')
    expect(out1).not.toContain('Line 2')
    expect(out2).toContain('Line 1')
    expect(out2).toContain('Line 4')
  })

  it(
    '--sentences forces a rebuild even when a fresh cache already exists from a prior call ' +
      'with a different --sentences value (regression: opts.sentences was only applied inside ' +
      'the `opts.force === true || !fresh` branch, so a fresh cache silently ignored an ' +
      'explicit --sentences and returned the stale sentence count instead of rebuilding)',
    () => {
      const md = writeDoc('sentences-refresh.md')
      cmdCompactDoc({ filePath: md, show: true, sentences: '1' })
      const out1 = captured()
      expect(out1).toContain('Line 1')
      expect(out1).not.toContain('Line 2')

      stdoutLines.length = 0
      cmdCompactDoc({ filePath: md, show: true, sentences: '4' })
      const out2 = captured()
      expect(out2).toContain('Line 1')
      expect(out2).toContain('Line 4')
    },
  )

  it('rejects a non-positive --sentences value', () => {
    const md = writeDoc('bad-sentences.md')
    expect(() => cmdCompactDoc({ filePath: md, sentences: '0' })).toThrow('--sentences')
    expect(capturedErr()).toBe('')
  })

  it('rejects a non-numeric --sentences value', () => {
    const md = writeDoc('nan-sentences.md')
    expect(() => cmdCompactDoc({ filePath: md, sentences: 'abc' })).toThrow('--sentences')
    expect(capturedErr()).toBe('')
  })

  // #232 regression: the old `Number.parseInt(opts.sentences, 10)` accepted trailing garbage ("3x" -> 3) and exponential notation ("1e1" -> 1) instead of rejecting them.
  it('rejects trailing garbage in --sentences instead of silently truncating', () => {
    const md = writeDoc('garbage-sentences.md')
    expect(() => cmdCompactDoc({ filePath: md, sentences: '3x' })).toThrow('--sentences')
    expect(capturedErr()).toBe('')
  })

  it('rejects exponential notation in --sentences instead of silently truncating', () => {
    const md = writeDoc('exp-sentences.md')
    expect(() => cmdCompactDoc({ filePath: md, sentences: '1e1' })).toThrow('--sentences')
    expect(capturedErr()).toBe('')
  })

  it('reuses a fresh sidecar without --force (rebuilt: false)', () => {
    const md = writeDoc('reuse.md')
    cmdCompactDoc({ filePath: md, json: true })
    const first = JSON.parse(captured()) as { rebuilt: boolean; compact: string }
    expect(first.rebuilt).toBe(true)

    stdoutLines.length = 0
    cmdCompactDoc({ filePath: md, json: true })
    const second = JSON.parse(captured()) as { rebuilt: boolean; compact: string }
    expect(second.rebuilt).toBe(false)
    expect(second.compact).toBe(first.compact)
  })

  it('--force rebuilds even when a fresh sidecar already exists', () => {
    const md = writeDoc('force.md')
    cmdCompactDoc({ filePath: md, json: true })
    const first = JSON.parse(captured()) as { rebuilt: boolean }
    expect(first.rebuilt).toBe(true)

    stdoutLines.length = 0
    cmdCompactDoc({ filePath: md, json: true, force: true })
    const second = JSON.parse(captured()) as { rebuilt: boolean }
    expect(second.rebuilt).toBe(true)
  })

  it('--json includes path, compactPath, rebuilt, and compact fields', () => {
    const md = writeDoc('json-shape.md')
    cmdCompactDoc({ filePath: md, json: true })
    const parsed = JSON.parse(captured()) as {
      path: string
      compactPath: string
      rebuilt: boolean
      compact: string
    }
    expect(parsed.path).toBe(path.resolve(md))
    expect(parsed.compactPath).toBe(compactPathFor(md))
    expect(parsed.rebuilt).toBe(true)
    // Pin the exact deterministic extractive-sidecar output instead of just ">0", so a regression in the sentence-selection/truncation logic (still non-empty) is caught too.
    expect(parsed.compact).toBe('# Title\nLine 1\nLine 2\n\n## Section 2\nOther 1\nOther 2\n')
  })
})

// ── fetch-image (fetchBuffer redirect cap) ────────────────────────────────────

describe('cmdFetchImage security hardening (regression: fetchBuffer now routes through webfetch.ts\'s SSRF/size/redirect-capped performHttpFetch instead of a bare, unguarded http.get)', () => {
  allowNetworkInDescribe()
  it('rejects a loopback/private-IP URL with a clear SSRF error, using the real (unmocked) SSRF check', async () => {
    const out = path.join(tmpHome, 'ssrf-blocked.png')
    await expect(cmdFetchImage({ url: 'http://127.0.0.1:1/image.png', out })).rejects.toThrow(/blocked by ssrf safety check/i)
    expect(capturedErr()).toBe('')
    expect(fs.existsSync(out)).toBe(false)
  })

  it('still fetches a normal public URL (network mocked) and writes the returned bytes to disk', async () => {
    const fakeBytes = makeSolidColorPng(2, 2, 40, 160, 40)
    // Shrink declines, so the returned bytes are what lands on disk.
    shrinkImageMock.mockResolvedValueOnce(null)
    performHttpFetchMock.mockImplementationOnce(
      async (url: string, opts: { maxSizeBytes: number; timeoutSec: number; redirectsLeft: number }) => {
        expect(url).toBe('http://example.test/image.png')
        // Pin the real named constants (FETCH_IMAGE_MAX_SIZE_BYTES/FETCH_IMAGE_TIMEOUT_SEC) instead of just ">0", so a typo (e.g. dropping a `* 1024` factor, still non-zero) is caught too.
        expect(opts.maxSizeBytes).toBe(50 * 1024 * 1024)
        expect(opts.timeoutSec).toBe(30)
        expect(opts.redirectsLeft).toBe(5)
        return { status: 200, statusText: 'OK', headers: {}, body: fakeBytes }
      },
    )
    const out = path.join(tmpHome, 'happy-path.png')
    await cmdFetchImage({ url: 'http://example.test/image.png', out })
    expect(fs.readFileSync(out)).toEqual(fakeBytes)
  })

  it('rejects with the HTTP status when performHttpFetch resolves a non-2xx response', async () => {
    performHttpFetchMock.mockImplementationOnce(async () => ({
      status: 404,
      statusText: 'Not Found',
      headers: {},
      body: Buffer.alloc(0),
    }))
    const out = path.join(tmpHome, 'not-found.png')
    await expect(cmdFetchImage({ url: 'http://example.test/missing.png', out })).rejects.toThrow(/HTTP 404/)
    expect(capturedErr()).toBe('')
  })

  // HAND-DERIVED: a signed URL carries its access material after the `?`, and this error text reaches the model.
  it('names the URL without its query in the HTTP status error', async () => {
    performHttpFetchMock.mockImplementationOnce(async () => ({ status: 403, statusText: 'Forbidden', headers: {}, body: Buffer.alloc(0) }))
    const out = path.join(tmpHome, 'signed.png')
    const err = await cmdFetchImage({ url: 'http://example.test/signed.png?sig=SECRETQUERYVALUE', out }).then(() => null, (e: unknown) => e as Error)
    expect(err?.message).toMatch(/HTTP 403 for http:\/\/example\.test\/signed\.png/)
    expect(err?.message).not.toContain('SECRETQUERYVALUE')
  })

  it('propagates a too-many-redirects rejection from performHttpFetch instead of swallowing it', async () => {
    performHttpFetchMock.mockImplementationOnce(async () => {
      throw new Error('Too many redirects fetching http://redirect-loop.example.test/start')
    })
    const out = path.join(tmpHome, 'redirect-loop.png')
    await expect(cmdFetchImage({ url: 'http://redirect-loop.example.test/start', out })).rejects.toThrow(/too many redirects/i)
    expect(capturedErr()).toBe('')
  })

  // Regression: with no --out, the default destination was always `.bin` regardless of the response's actual content-type, so e.g. a JPEG response landed under a name that hid its real format. The default extension should come from the content-type header instead.
  it('derives the default (no --out) extension from the response content-type header', async () => {
    performHttpFetchMock.mockImplementationOnce(async () => ({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'image/jpeg' },
      body: encodeJpeg(2, 2, new Uint8Array(2 * 2 * 4).fill(200), 80),
    }))
    // Shrink declines so the extension can only come from the content-type; a real re-encode may pick another container.
    shrinkImageMock.mockResolvedValueOnce(null)
    await cmdFetchImage({ url: 'http://example.test/photo.jpg', json: true })
    const parsed = JSON.parse(captured()) as { out: string }
    expect(parsed.out.endsWith('.jpg')).toBe(true)
    expect(fs.existsSync(parsed.out)).toBe(true)
  })

  // HAND-DERIVED: a server that labels an image application/octet-stream, or sends no type at all, says nothing about the format, so the name comes from the bytes.
  it.each([
    ['application/octet-stream', { 'content-type': 'application/octet-stream' }],
    ['no content-type', {}],
  ])('names the default file from the bytes when the reply says %s', async (_label, headers) => {
    performHttpFetchMock.mockImplementationOnce(async () => ({
      status: 200,
      statusText: 'OK',
      headers,
      body: makeSolidColorPng(2, 2, 10, 20, 30),
    }))
    shrinkImageMock.mockResolvedValueOnce(null)
    await cmdFetchImage({ url: 'http://example.test/blob', json: true })
    const parsed = JSON.parse(captured()) as { out: string }
    expect(parsed.out.endsWith('.png')).toBe(true)
    expect(fs.existsSync(parsed.out)).toBe(true)
  })

  // Regression: same root bug as screenshot.ts's takeScreenshot -- shrinkImage may re-encode the fetched bytes to a different container format (JPEG/WebP), but the shrunk bytes were written verbatim under the originally-requested (or default) extension, mislabeling the file's real format.
  it('refuses a format-changing shrink whose corrected name already holds another file, and leaves that file unchanged', async () => {
    performHttpFetchMock.mockImplementationOnce(async () => ({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'image/png' },
      body: makeSolidColorPng(2, 2, 90, 90, 90),
    }))
    shrinkImageMock.mockResolvedValueOnce({
      data: Buffer.from('fake-jpeg-bytes'),
      format: 'jpeg',
      shrunkBytes: 15,
      width: 10,
      height: 10,
    })
    const unrelated = path.join(tmpHome, 'collide-logo.jpg')
    fs.writeFileSync(unrelated, 'unrelated logo')
    await expect(cmdFetchImage({ url: 'http://example.test/image.png', out: path.join(tmpHome, 'collide-logo.png') })).rejects.toThrow(/collide-logo\.jpg.*already exists/)
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('unrelated logo')
  })

  it('renames the destination extension to match a format-changing shrink', async () => {
    performHttpFetchMock.mockImplementationOnce(async () => ({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'image/png' },
      body: makeSolidColorPng(2, 2, 90, 90, 90),
    }))
    shrinkImageMock.mockResolvedValueOnce({
      data: Buffer.from('fake-jpeg-bytes'),
      format: 'jpeg',
      shrunkBytes: 15,
      width: 10,
      height: 10,
    })
    const requestedOut = path.join(tmpHome, 'shrink-format-change.png')
    await cmdFetchImage({ url: 'http://example.test/image.png', out: requestedOut })
    const expectedOut = path.join(tmpHome, 'shrink-format-change.jpg')
    expect(fs.existsSync(expectedOut)).toBe(true)
    expect(fs.existsSync(requestedOut)).toBe(false)
    expect(fs.readFileSync(expectedOut).toString()).toBe('fake-jpeg-bytes')
    expect(captured()).toContain(expectedOut)
  })

  // Regression: cmdFetchImage wrote the fetched/shrunk bytes to the destination path via a bare fs.writeFileSync instead of the atomic temp-file+rename helper every other disk-cache write path in this codebase uses (webfetch.ts's cachePath/shrunkPath, screenshot.ts's takeScreenshot). A direct writeFileSync truncates the destination in place, so a concurrent reader of the same --out path (e.g. two overlapping `fetch-image` invocations targeting the same file, or a hook reading the file while a second fetch is mid-write) can observe a truncated/partial file instead of either the old or the new complete content.
  it('writes the fetched image to disk via the atomic write helper, not a direct truncating write', async () => {
    const fakeBytes = makeSolidColorPng(2, 2, 10, 20, 30)
    performHttpFetchMock.mockImplementationOnce(async () => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      body: fakeBytes,
    }))
    const out = path.join(tmpHome, 'atomic-write-check.png')

    await cmdFetchImage({ url: 'http://example.test/atomic.png', out })

    expect(fs.readFileSync(out)).toEqual(fakeBytes)
    expect(atomicWriteBytesMock).toHaveBeenCalledWith(out, fakeBytes)
    // No temp-file sibling should be left behind by the atomic write.
    const dir = path.dirname(out)
    const leftoverTmp = fs.readdirSync(dir).filter((f) => f.includes('.tmp'))
    expect(leftoverTmp).toEqual([])
  })

  // Regression: cmdFetchImage called shrinkImage(buf) with no options, which falls back inside shrinkImage to a 512KiB byte-size threshold and no dimension qualifier -- so a fetched image small in bytes but huge in pixels (a flat-colour PNG well under 512KiB, far past the dimension shrink target) was delivered unshrunk, while the identical bytes read from disk hit the pre-read hook (image_shrink.ts::preReadImageHandler), which passes sizeThresholdBytes: 0 and shrinks it. HAND-DERIVED fixture: `solidColorPng` below builds a real, spec-valid PNG (uncompressed row filter, zlib-deflated per the PNG spec) directly, independent of image_shrink.ts's own encoder, rather than importing anything from the code under test.
  it('shrinks a fetched image that is small in bytes but far over the dimension target, matching the read-hook qualifier', async () => {
    const bigDim = 4000 // > DEFAULT_MAX_DIMENSION (1568), but the solid fill keeps bytes tiny
    const solidColorPng = makeSolidColorPng(bigDim, bigDim, 120, 60, 200)
    expect(solidColorPng.length).toBeLessThan(512 * 1024) // must stay under the byte threshold cmdFetchImage used to gate on
    performHttpFetchMock.mockImplementationOnce(async () => ({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'image/png' },
      body: solidColorPng,
    }))
    const out = path.join(tmpHome, 'small-bytes-huge-dimensions.png')
    await cmdFetchImage({ url: 'http://example.test/huge-dimension.png', out })
    const written = fs.readFileSync(out)
    expect(written.length).toBeLessThan(solidColorPng.length)
  })
})

/** A 1x1 lossless WebP reduced to its container and VP8L header, which is all the probe reads. HAND-DERIVED from the layout only: RIFF size is the file length minus 8, and the VP8L header is signature 0x2f then 14-bit width-1, 14-bit height-1, alpha bit and 3-bit version. */
function webpHeaderOnly1x1(): Buffer {
  const chunk = Buffer.concat([Buffer.from('VP8L'), Buffer.from([5, 0, 0, 0]), Buffer.from([0x2f, 0, 0, 0, 0]), Buffer.from([0])])
  const riff = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), chunk])
  riff.writeUInt32LE(riff.length - 8, 4)
  return riff
}

describe('cmdFetchImage writes only a recognised image', () => {
  allowNetworkInDescribe()
  const rgba2x2 = new Uint8Array(2 * 2 * 4).fill(200)
  const smallImages: Array<[string, string, Buffer]> = [
    ['PNG', '.png', makeSolidColorPng(2, 2, 200, 30, 30)],
    ['JPEG', '.jpg', encodeJpeg(2, 2, rgba2x2, 80)],
    ['WebP', '.webp', webpHeaderOnly1x1()],
    ['GIF', '.gif', encodeGif(2, 2, rgba2x2)],
  ]
  const refusals: Array<[string, Buffer]> = [
    ['an HTML page', Buffer.from('<!doctype html><html><body>hi</body></html>')],
    ['an empty body', Buffer.alloc(0)],
    ['a script served as image/png', Buffer.from('<script>fetch("http://evil.example/x")</script>')],
    ['an SVG document', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>')],
  ]

  it.each(smallImages)('writes a small %s byte for byte when shrinking declines it', async (_label, ext, bytes) => {
    performHttpFetchMock.mockImplementationOnce(async () => ({ status: 200, statusText: 'OK', headers: {}, body: bytes }))
    shrinkImageMock.mockResolvedValueOnce(null)
    const out = path.join(tmpHome, `small-declined${ext}`)
    await cmdFetchImage({ url: 'http://example.test/small', out })
    expect(fs.readFileSync(out)).toEqual(bytes)
  })

  it.each(refusals)('refuses %s with a not-an-image error and writes nothing', async (_label, body) => {
    performHttpFetchMock.mockImplementationOnce(async () => ({ status: 200, statusText: 'OK', headers: { 'content-type': 'image/png' }, body }))
    const out = path.join(tmpHome, 'refused-reply.png')
    await expect(cmdFetchImage({ url: 'http://example.test/reply', out })).rejects.toThrow(/not an image/)
    expect(fs.existsSync(out)).toBe(false)
  })

  it('refuses an HTML reply before shrinking, so the raw body is never written under the image name', async () => {
    performHttpFetchMock.mockImplementationOnce(async () => ({ status: 200, statusText: 'OK', headers: { 'content-type': 'image/png' }, body: Buffer.from('<html>x</html>') }))
    shrinkImageMock.mockClear()
    const out = path.join(tmpHome, 'html-before-shrink.png')
    await expect(cmdFetchImage({ url: 'http://example.test/html', out })).rejects.toThrow(/not an image/)
    expect(shrinkImageMock).not.toHaveBeenCalled()
    expect(fs.existsSync(out)).toBe(false)
  })

  it.each(['page.html', 'run.sh', 'no-extension'])('refuses an --out named %s before any network request', async (name) => {
    performHttpFetchMock.mockClear()
    const out = path.join(tmpHome, name)
    await expect(cmdFetchImage({ url: 'http://example.test/ext', out })).rejects.toThrow(/image extension such as \.png/)
    expect(performHttpFetchMock).not.toHaveBeenCalled()
    expect(fs.existsSync(out)).toBe(false)
  })
})

/** Builds a minimal, spec-valid, uncompressed-per-row PNG (8-bit RGB) filled with one solid color, entirely independent of image_shrink.ts's own PNG encoder -- used to give cmdFetchImage a real, small-byte, large-dimension image without needing a decodable committed binary fixture. */
function makeSolidColorPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff
    for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const typeBuf = Buffer.from(type, 'ascii')
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
    return Buffer.concat([len, typeBuf, data, crcBuf])
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowBytes = 1 + width * 3
  const raw = Buffer.alloc(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const off = y * rowBytes
    raw[off] = 0
    for (let x = 0; x < width; x++) {
      const p = off + 1 + x * 3
      raw[p] = r
      raw[p + 1] = g
      raw[p + 2] = b
    }
  }
  const idatData = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idatData), chunk('IEND', Buffer.alloc(0))])
}

// ── history ───────────────────────────────────────────────────────────────────

describe('cmdHistory', () => {
  it('reports empty when no blobs exist', () => {
    cmdHistory({})
    expect(captured()).toContain('No history entries found')
  })

  it('shows bash entries when bash blobs are present', () => {
    storeBlob(BASH_OUTPUT_SUBDIR, 'abc123', { command: 'npm run build', storedAt: Date.now(), exitCode: 0, sizeBytes: 100 })
    cmdHistory({})
    expect(captured()).toContain('npm run build')
  })

  it('shows web entries when web blobs are present', () => {
    storeBlob(WEB_OUTPUT_SUBDIR, 'web001', { url: 'https://example.com/api', content: 'body text' })
    cmdHistory({})
    expect(captured()).toContain('https://example.com/api')
  })

  it('--limit restricts output count', () => {
    for (let i = 0; i < 5; i++) {
      storeBlob(BASH_OUTPUT_SUBDIR, `cmd${i}`, { command: `echo ${i}`, storedAt: Date.now() + i, exitCode: 0, sizeBytes: 10 })
    }
    cmdHistory({ limit: '2' })
    const lines = captured().split('\n').filter((l) => l.includes('bash'))
    expect(lines.length).toBeLessThanOrEqual(2)
  })

  it('rejects a non-numeric --limit instead of silently returning empty output', () => {
    storeBlob(BASH_OUTPUT_SUBDIR, 'abc123', { command: 'npm run build', storedAt: Date.now(), exitCode: 0, sizeBytes: 100 })
    // Pre-fix, Number.parseInt('abc', 10) produced NaN, Math.max(1, NaN) stayed NaN, and Array.prototype.slice(0, NaN) returns [] — so an invalid --limit silently printed "No history entries found" even though entries existed, instead of raising a clear error.
    expect(() => cmdHistory({ limit: 'abc' })).toThrow('--limit')
    expect(capturedErr()).toBe('')
  })

  // #232 regression: trailing garbage ("30x" -> 30 via Number.parseInt), exponential notation ("1e3" -> 1), and a negative value (silently clamped up to 1 by the old Math.max(1, n)) must all be rejected instead of silently coerced.
  it('rejects trailing garbage in --limit instead of silently truncating', () => {
    expect(() => cmdHistory({ limit: '30x' })).toThrow('--limit')
    expect(capturedErr()).toBe('')
  })

  it('rejects exponential notation in --limit instead of silently truncating', () => {
    expect(() => cmdHistory({ limit: '1e3' })).toThrow('--limit')
    expect(capturedErr()).toBe('')
  })

  // A --limit of 0 would slice the merged bash/web list down to zero entries and print "No history entries found" -- an absolute claim about the cache's contents -- even when entries genuinely exist. Reject explicitly instead of silently rendering that false-clean result, matching runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode.
  it('rejects --limit 0 instead of silently reporting an empty history', () => {
    storeBlob(BASH_OUTPUT_SUBDIR, 'real1', { command: 'npm run build', storedAt: Date.now(), exitCode: 0, sizeBytes: 100 })
    expect(() => cmdHistory({ limit: '0' })).toThrow('--limit')
    expect(capturedErr()).toBe('')
  })

  it('rejects a negative --limit instead of silently clamping to 1', () => {
    expect(() => cmdHistory({ limit: '-5' })).toThrow('--limit')
    expect(capturedErr()).toBe('')
  })

  it('--json emits an array', () => {
    storeBlob(BASH_OUTPUT_SUBDIR, 'xyz', { command: 'ls', storedAt: Date.now(), exitCode: 0, sizeBytes: 10 })
    cmdHistory({ json: true })
    const arr = JSON.parse(captured()) as unknown[]
    expect(Array.isArray(arr)).toBe(true)
    // Exactly one blob was stored in this test's isolated tmpHome -- pin the exact count instead of just ">0", so a regression that double-listed the same entry is caught too.
    expect(arr.length).toBe(1)
  })
})
