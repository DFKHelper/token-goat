#!/usr/bin/env node
/** Pre-commit Rust format and clippy gate for native/tg-hook, resolving cargo.exe on Windows when PATH only exposes a cargo.cmd wrapper or rustup lives in CARGO_HOME. */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CRATE_DIR = path.join(ROOT, 'native', 'tg-hook')
const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo')

// A cmd or bat shim cannot be spawned without a shell on Windows, so a shim-only PATH runs it via the shell.
function resolveCargo() {
  if (process.platform !== 'win32') return { file: 'cargo', shell: false }
  const pathVal = Object.entries(process.env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? ''
  let shim = null
  for (const dir of pathVal.split(path.delimiter).filter(Boolean)) {
    if (existsSync(path.join(dir, 'cargo.exe'))) return { file: path.join(dir, 'cargo.exe'), shell: false }
    if (existsSync(path.join(dir, 'cargo.cmd')) || existsSync(path.join(dir, 'cargo.bat'))) {
      const candidate = path.join(cargoHome, 'bin', 'cargo.exe')
      if (existsSync(candidate)) return { file: candidate, shell: false }
      if (shim === null) shim = path.join(dir, existsSync(path.join(dir, 'cargo.cmd')) ? 'cargo.cmd' : 'cargo.bat')
    }
  }
  const fallback = path.join(cargoHome, 'bin', 'cargo.exe')
  if (existsSync(fallback)) return { file: fallback, shell: false }
  return shim === null ? { file: 'cargo', shell: false } : { file: `"${shim}"`, shell: true }
}

/** Per-step bound: `TG_CHECK_NATIVE_RUST_TIMEOUT_MS` when a positive integer, else `stepDefaultMs`. */
export function nativeRustTimeoutMs(stepDefaultMs, env = process.env) {
  const ms = Number(env.TG_CHECK_NATIVE_RUST_TIMEOUT_MS)
  return Number.isInteger(ms) && ms > 0 ? ms : stepDefaultMs
}

// Importing this module (the tests do) must not run cargo: only the script entry point runs the checks.
if (isMainModule(import.meta.url)) {
  const cargo = resolveCargo()
  for (const [args, defaultMs] of [
    [['fmt', '--', '--check'], 120_000],
    [['clippy', '--locked', '--all-targets', '--', '-D', 'warnings'], 1_200_000],
  ]) {
    const timeout = nativeRustTimeoutMs(defaultMs)
    const result = spawnSync(cargo.file, args, { cwd: CRATE_DIR, stdio: 'inherit', windowsHide: true, shell: cargo.shell, timeout, killSignal: 'SIGKILL' })
    if (result.error?.code === 'ETIMEDOUT') {
      process.stderr.write(`rust-lint: cargo ${args[0]} did not finish within ${timeout} ms and was killed; the check failed\n`)
      process.exit(1)
    }
    if (result.error) {
      process.stderr.write(`rust-lint: failed to start ${cargo.file}: ${result.error.message}\n`)
      process.exit(1)
    }
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
}
