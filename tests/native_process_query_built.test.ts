/** Provenance: the argv `--process-info-v1 <pid>` is read off src/native_process_query.ts (nativeProcessInfo), and `doctor --repair` reads worker.pid through src/cli_doctor_repair.ts; both are run here from the built bundle, so the asserted spawns are the shipping path's own (FORMAT-DERIVED from that source, not copied from a captured run). */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { BUNDLE } from './helpers/bundle.js'

/** A preload that records every spawnSync the bundle makes (file and argv) to the file named by TG_SPAWN_LOG, then runs the real call. */
const PRELOAD = [
  "import { createRequire, syncBuiltinESMExports } from 'node:module'",
  "import { appendFileSync } from 'node:fs'",
  "const cp = createRequire(import.meta.url)('node:child_process')",
  'const real = cp.spawnSync',
  'cp.spawnSync = function (file, args, options) {',
  "  appendFileSync(process.env.TG_SPAWN_LOG, JSON.stringify({ file: String(file), args: Array.isArray(args) ? args.map(String) : [] }) + '\\n')",
  '  return real.call(this, file, args, options)',
  '}',
  'syncBuiltinESMExports()',
].join('\n')

describe.runIf(process.platform === 'win32')('built bundle: doctor --repair asks tg-hook before PowerShell', () => {
  let home = ''
  let child: ReturnType<typeof spawn> | undefined

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'tg-native-built-'))
  })

  afterEach(() => {
    child?.kill('SIGKILL')
    child = undefined
    rmSync(home, { recursive: true, force: true })
  })

  // Runs the built bundle's doctor --repair against a probe child; `config` is that child's own config.toml, when given.
  function probe(config: string | undefined): { nativeAsks: number; shellAsks: number; spawns: string } {
    child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true })
    const pid = child.pid ?? -1
    expect(pid, 'the probe child started').toBeGreaterThan(0)
    // The daemon's pid file lives in the data dir (TOKEN_GOAT_DATA_DIR, src/constants.ts platformDataDir), not in TOKEN_GOAT_HOME.
    const dataDir = path.join(home, 'data')
    mkdirSync(dataDir)
    writeFileSync(path.join(dataDir, 'worker.pid'), String(pid))
    if (config !== undefined) writeFileSync(path.join(dataDir, 'config.toml'), config, 'utf8')
    const preloadPath = path.join(home, 'spawn-log-preload.mjs')
    const logPath = path.join(home, 'spawn.log')
    writeFileSync(preloadPath, PRELOAD)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TOKEN_GOAT_HOME: home,
      TOKEN_GOAT_DATA_DIR: dataDir,
      LOCALAPPDATA: path.join(home, 'local'),
      XDG_DATA_HOME: path.join(home, 'xdg'),
      TG_SPAWN_LOG: logPath,
    }
    // The shipping default: the suite's forced lookup and install-form override are removed, so the child's settings decide.
    delete env['TG_NATIVE_LOOKUPS']
    delete env['TOKEN_GOAT_NATIVE_HOOKS']
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(preloadPath).href, BUNDLE, 'doctor', '--repair'], {
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
      env,
    })
    expect(run.error, 'the built bundle started').toBeUndefined()
    const calls = readFileSync(logPath, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as { file: string; args: string[] })
    const nativeAsks = calls.filter((call) => call.args[0] === '--process-info-v1' && call.args[1] === String(pid))
    const shellAsks = calls.filter((call) => /powershell|pwsh/i.test(call.file) && call.args.some((arg) => arg.includes(String(pid))))
    return { nativeAsks: nativeAsks.length, shellAsks: shellAsks.length, spawns: calls.map((call) => call.file).join(', ') }
  }

  it('asks tg-hook about the worker pid and never asks PowerShell about it', () => {
    const run = probe(undefined)
    expect(run.nativeAsks, `tg-hook was not asked about the probe pid; spawns: ${run.spawns}`).toBeGreaterThan(0)
    expect(run.shellAsks, 'PowerShell was asked about the pid tg-hook should have answered').toBe(0)
  })

  it('with hooks.native = "off" in its own config, tg-hook is not asked and PowerShell answers the pid', () => {
    const run = probe('[hooks]\nnative = "off"\n')
    expect(run.nativeAsks, `tg-hook was asked with hooks.native off; spawns: ${run.spawns}`).toBe(0)
    expect(run.shellAsks, 'PowerShell was asked about the pid once tg-hook was switched off').toBeGreaterThan(0)
  })
})
