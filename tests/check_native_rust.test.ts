/** The Rust lint gate (scripts/check-native-rust.mjs) run as a child process on Windows, with only a cargo.cmd shim on PATH. Provenance: HAND-DERIVED. The shim is a fake cargo.cmd that records its arguments; no real cargo runs. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = path.join(ROOT, 'scripts', 'check-native-rust.mjs')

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
})
