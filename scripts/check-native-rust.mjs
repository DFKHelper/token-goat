#!/usr/bin/env node
/** Pre-commit Rust format and clippy gate for native/tg-hook, resolving cargo.exe on Windows when PATH only exposes a cargo.cmd wrapper or rustup lives in CARGO_HOME. */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, writeSync } from 'node:fs'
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
  // Above 2^31-1 ms Node sets a timer to 1 ms, so such a bound falls back to the default.
  return Number.isInteger(ms) && ms > 0 && ms <= 2147483647 ? ms : stepDefaultMs
}

// taskkill walks the tree from its root, so it must run while the root (the cmd shim on win32) is alive. Path by absolute System32 location, as src/process_tree.ts does: a bare name would resolve from the crate dir first.
const TASKKILL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

// Ends the cargo tree rooted at pid: taskkill on win32, the process group of a detached child on POSIX.
function endTree(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return
  if (process.platform === 'win32') {
    const result = spawnSync(TASKKILL, ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 15_000, killSignal: 'SIGKILL' })
    if (result.status !== 0) writeSync(2, `rust-lint: taskkill exited ${result.status} for cargo tree ${pid}\n`)
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

// Runs one cargo step; a timeout ends the whole tree before it resolves { timedOut: true }. startTimer arms the bound; it defaults to setTimeout, and a caller that must not fire the bound before its own readiness point (a test) supplies its own.
export function runBounded(file, args, { cwd, shell, timeout, startTimer = setTimeout }) {
  return new Promise((resolve) => {
    let child
    const onSignal = (signal) => {
      endTree(child.pid)
      process.exit(128 + os.constants.signals[signal])
    }
    const done = (result) => {
      clearTimeout(timer)
      for (const signal of FORWARDED_SIGNALS) process.off(signal, onSignal)
      resolve(result)
    }
    // Armed before spawn, so a signal that lands inside the spawn call still ends the tree.
    for (const signal of FORWARDED_SIGNALS) process.on(signal, onSignal)
    try {
      // owner: this script; dies when cargo exits, the bound ends its tree, or a forwarded signal does.
      child = spawn(file, args, { cwd, stdio: 'inherit', windowsHide: true, shell, detached: process.platform !== 'win32' })
    } catch (err) {
      for (const signal of FORWARDED_SIGNALS) process.off(signal, onSignal)
      throw err
    }
    const timer = startTimer(() => {
      endTree(child.pid)
      done({ timedOut: true })
    }, timeout)
    child.on('error', (error) => done({ error }))
    child.on('exit', (status, signal) => done({ status, signal }))
  })
}

// Importing this module (the tests do) must not run cargo: only the script entry point runs the checks.
if (isMainModule(import.meta.url)) {
  const cargo = resolveCargo()
  for (const [args, defaultMs] of [
    [['fmt', '--', '--check'], 120_000],
    [['clippy', '--locked', '--all-targets', '--', '-D', 'warnings'], 1_200_000],
  ]) {
    const timeout = nativeRustTimeoutMs(defaultMs)
    const result = await runBounded(cargo.file, args, { cwd: CRATE_DIR, shell: cargo.shell, timeout })
    if (result.timedOut) {
      writeSync(2, `rust-lint: cargo ${args[0]} did not finish within ${timeout} ms and was killed; the check failed\n`)
      process.exit(1)
    }
    if (result.error) {
      writeSync(2, `rust-lint: failed to start ${cargo.file}: ${result.error.message}\n`)
      process.exit(1)
    }
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
}
