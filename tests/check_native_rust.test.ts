/** Lint gate as a child on Windows; fake cargo.cmd records args, no real cargo. Provenance: HAND-DERIVED. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '2147483647' })).toBe(2147483647)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '2147483648' })).toBe(120_000)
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

// One file, two roles: `stub` records its pid and starts a `grandchild`; both hang until a 20 s backstop.
const TREE_SOURCE = [
  "const fs = require('node:fs')",
  "const { spawn } = require('node:child_process')",
  'const [, , role, first, second] = process.argv',
  "if (role === 'grandchild') fs.writeFileSync(first, String(process.pid))",
  "else { fs.writeFileSync(first, String(process.pid)); spawn(process.execPath, [__filename, 'grandchild', second], { stdio: 'ignore' }) }",
  'setInterval(() => {}, 1000)',
  'setTimeout(() => process.exit(3), 20_000)',
  '',
].join('\n')

describe('check-native-rust.mjs ends the whole cargo tree when a step times out', () => {
  // Only an integer above 1 counts as a pid: an empty file is not one, and 0 signals our own group.
  const readPid = (pidFile: string): number | undefined => {
    if (!existsSync(pidFile)) return undefined
    const text = readFileSync(pidFile, 'utf8')
    if (text.trim() === '') return undefined
    const pid = Number(text)
    return Number.isInteger(pid) && pid > 1 ? pid : undefined
  }
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM'
    }
  }
  const waitUntil = async (condition: () => boolean, deadlineMs: number): Promise<boolean> => {
    const deadline = Date.now() + deadlineMs
    while (!condition()) {
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setImmediate(resolve))
    }
    return true
  }
  // Ends a process this row started, by its recorded pid, only while its command line names the tree.
  const endRecorded = (pidFile: string, tree: string): void => {
    const pid = readPid(pidFile)
    if (pid === undefined) return
    try {
      killIfCommandLine(pid, (commandLine) => commandLine.includes(tree), { signal: 'SIGKILL', tree: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
    }
  }

  it('ends the cargo tree on a timeout: no grandchild of the cargo stub survives the bound', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-native-rust-tree-'))
    // Output goes to a file, not a pipe, so no inherited handle keeps a killed tree's pipes open.
    const out = openSync(path.join(root, 'out.txt'), 'w')
    const stubPidFile = path.join(root, 'stub.pid')
    const grandchildPidFile = path.join(root, 'grandchild.pid')
    const tree = path.join(root, 'cargo-tree.cjs')
    let child: ChildProcess | undefined
    try {
      const bin = path.join(root, 'bin')
      mkdirSync(bin)
      writeFileSync(tree, TREE_SOURCE)
      const launch = `"${process.execPath}" "${tree}" stub "${stubPidFile}" "${grandchildPidFile}"`
      if (process.platform === 'win32') {
        writeFileSync(path.join(bin, 'cargo.cmd'), ['@echo off', launch, ''].join('\r\n'))
      } else {
        writeFileSync(path.join(bin, 'cargo'), ['#!/bin/sh', `exec ${launch}`, ''].join('\n'))
        chmodSync(path.join(bin, 'cargo'), 0o755)
      }
      const env: NodeJS.ProcessEnv = { ...process.env, CARGO_HOME: path.join(root, 'no-cargo-home'), TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '1500' }
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
      env.PATH = bin
      const started = spawn(process.execPath, [SCRIPT], { cwd: ROOT, env, stdio: ['ignore', out, out] })
      child = started
      const status = await new Promise<number | null>((resolve, reject) => {
        started.on('error', reject)
        started.on('exit', (code) => resolve(code))
      })
      const text = readFileSync(path.join(root, 'out.txt'), 'utf8')
      expect(status, text).toBe(1)
      expect(text).toContain('cargo fmt did not finish within 1500 ms and was killed')
      const grandchild = (await waitUntil(() => readPid(grandchildPidFile) !== undefined, 2_000)) ? readPid(grandchildPidFile) : undefined
      if (grandchild === undefined) throw new Error('the grandchild wrote no pid, so the row cannot judge the kill')
      expect(await waitUntil(() => !isAlive(grandchild), 2_000), `grandchild ${grandchild} outlived the bound`).toBe(true)
    } finally {
      try {
        // Ends the cargo child this row started by its handle; endRecorded ends the recorded tree.
        if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } finally {
        try {
          endRecorded(grandchildPidFile, tree)
        } finally {
          try {
            endRecorded(stubPidFile, tree)
          } finally {
            closeSync(out)
            rmSync(root, { recursive: true, force: true })
          }
        }
      }
    }
  })
})
