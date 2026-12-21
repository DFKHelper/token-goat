/** Lint gate as a child on Windows; fake cargo.cmd records args, no real cargo. Provenance: HAND-DERIVED. */
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { nativeRustTimeoutMs } from '../scripts/check-native-rust.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = path.join(ROOT, 'scripts', 'check-native-rust.mjs')

describe('nativeRustTimeoutMs', () => {
  it('reads the step bound from TG_CHECK_NATIVE_RUST_TIMEOUT_MS only when it is a positive integer', () => {
    expect(nativeRustTimeoutMs(120_000, {})).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '0' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '-1' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: 'NaN' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '1.5' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '300' })).toBe(300)
  })
})

describe.skipIf(process.platform !== 'win32')('check-native-rust.mjs with only a cargo.cmd on PATH', () => {
  it('runs the fmt and clippy steps through the cmd shim and exits 0', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-native-rust-'))
    try {
      const bin = path.join(root, 'bin')
      mkdirSync(bin)
      const calls = path.join(root, 'calls.txt')
      writeFileSync(path.join(bin, 'cargo.cmd'), ['@echo off', `echo %*>>"${calls}"`, ''].join('\r\n'))
      const env: NodeJS.ProcessEnv = { ...process.env, CARGO_HOME: path.join(root, 'no-cargo-home') }
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
      env.PATH = bin
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 })
      const out = `${r.stdout}${r.stderr}`
      expect(r.status, out).toBe(0)
      expect(existsSync(calls) ? readFileSync(calls, 'utf8') : '', 'no cargo call reached the cmd shim').toContain('fmt -- --check')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('ends a cargo step that never exits: the bound fails the gate with its message and exit 1', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-native-rust-hang-'))
    // Output goes to a file, not a pipe: a killed shim leaves its node child holding inherited handles.
    const out = openSync(path.join(root, 'out.txt'), 'w')
    const pidFile = path.join(root, 'stub.pid')
    try {
      const bin = path.join(root, 'bin')
      mkdirSync(bin)
      // The stub records its pid, then never answers. Its exit at 20 s is a backstop only a mutant without the bound reaches (exit 3, not 1).
      const stub = path.join(root, 'hang.cjs')
      writeFileSync(stub, "require('node:fs').writeFileSync(process.argv[2], String(process.pid))\nsetInterval(() => {}, 1000)\nsetTimeout(() => process.exit(3), 20_000)\n")
      writeFileSync(path.join(bin, 'cargo.cmd'), ['@echo off', `"${process.execPath}" "${stub}" "${pidFile}"`, ''].join('\r\n'))
      const env: NodeJS.ProcessEnv = { ...process.env, CARGO_HOME: path.join(root, 'no-cargo-home'), TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '3000' }
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
      env.PATH = bin
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, env, stdio: ['ignore', out, out], timeout: 120_000 })
      const text = readFileSync(path.join(root, 'out.txt'), 'utf8')
      expect(r.status, text).toBe(1)
      expect(text).toContain('cargo fmt did not finish within 3000 ms and was killed')
    } finally {
      // Ends the stub this test started, by the pid it wrote, so the temp dir can be removed on Windows. Cleanup runs even if endStub throws; the closure keeps that throw out of this finally block.
      const endStub = (): void => {
        if (!existsSync(pidFile)) return
        try {
          killIfCommandLine(
            Number(readFileSync(pidFile, 'utf8')),
            (commandLine) => commandLine.includes(path.join(root, 'hang.cjs')),
            { signal: 'SIGKILL', tree: true },
          )
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
        }
      }
      try {
        endStub()
      } finally {
        closeSync(out)
        rmSync(root, { recursive: true, force: true })
      }
    }
  })
})
