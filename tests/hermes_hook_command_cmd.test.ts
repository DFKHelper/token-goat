import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type * as NativeHook from '../src/native_hook.js'

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { HERMES_HOOK_SCRIPT, hermesHookCommandFor } from '../src/bridges/hermes.js'
import {
  GUARD_VERSION,
  guardVersionOf,
  HookCommandRewriteError,
  parseGuardedCommand,
} from '../src/hook_guard.js'
import { UnquotablePathError } from '../src/process_util.js'

// The native client path is faked so each row controls the first word the emitted command names.
const fake = vi.hoisted(() => ({ bin: '/x/tg-hook' as string | undefined }))

vi.mock('../src/native_hook.js', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeHook>()
  return { ...actual, nativeHookBinary: (): string | undefined => fake.bin }
})

const isWindows = process.platform === 'win32'
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const realEntry = process.argv[1] ?? ''
const dirs: string[] = []
const SHIM = '/x/shim.cjs'
const MARKER = `tg-guard-v${GUARD_VERSION}`

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value })
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

// Approximates Hermes split, FORMAT-DERIVED from NousResearch/hermes-agent@b85ac0f5 shell_hooks.py:493,515.
function splitLikeHermes(command: string): string[] {
  const words: string[] = []
  let word = ''
  let inWord = false
  let i = 0
  while (i < command.length) {
    const ch = command.charAt(i)
    if (ch === "'") {
      const end = command.indexOf("'", i + 1)
      if (end < 0) throw new Error('unterminated single quote')
      word += command.slice(i + 1, end)
      inWord = true
      i = end + 1
    } else if (ch === '"') {
      let j = i + 1
      while (j < command.length && command.charAt(j) !== '"') {
        const esc = command.charAt(j + 1)
        const escapes = command.charAt(j) === '\\' && (esc === '"' || esc === '\\')
        word += escapes ? esc : command.charAt(j)
        j += escapes ? 2 : 1
      }
      if (j >= command.length) throw new Error('unterminated double quote')
      inWord = true
      i = j + 1
    } else if (ch === '\\') {
      word += command.charAt(i + 1)
      inWord = true
      i += 2
    } else if (ch === ' ') {
      if (inWord) words.push(word)
      word = ''
      inWord = false
      i += 1
    } else {
      word += ch
      inWord = true
      i += 1
    }
  }
  if (inWord) words.push(word)
  return words
}

afterEach(() => {
  if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
  process.argv[1] = realEntry
  fake.bin = '/x/tg-hook'
})

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('the Hermes hook command is argv words a shell-free spawn can run', () => {
  // Provenance: HAND-DERIVED expectations (native client first, marker last); the split is FORMAT-DERIVED.
  it('on linux the first word is the native executable, not the POSIX guard prefix', () => {
    setPlatform('linux')
    const argv = splitLikeHermes(hermesHookCommandFor(SHIM, 'pre_tool_use', { sync: false }))
    expect(argv[0]).toBe('/x/tg-hook')
  })

  it('ends with the guard marker as a trailing word', () => {
    setPlatform('linux')
    const argv = splitLikeHermes(hermesHookCommandFor(SHIM, 'pre_tool_use', { sync: false }))
    expect(argv.at(-1)).toBe(MARKER)
  })

  // Green at HEAD and after: win32 keeps the cmd guard, so its first word stays powershell.
  it('on win32 the first word stays powershell, the unchanged cmd guard', () => {
    setPlatform('win32')
    fake.bin = 'C:\\x\\tg-hook.exe'
    const argv = splitLikeHermes(hermesHookCommandFor('C:\\x\\shim.cjs', 'pre_tool_use', { sync: false }))
    expect(argv[0]).toBe('powershell')
  })

  // Green at HEAD and after: a double quote in the win32 shim path still refuses the cmd line.
  it('on win32 refuses a shim path holding a double quote rather than emitting a broken line', () => {
    setPlatform('win32')
    fake.bin = 'C:\\x\\tg-hook.exe'
    expect(() => hermesHookCommandFor('C:\\x\\sh"im.cjs', 'pre_tool_use', { sync: false })).toThrow(
      HookCommandRewriteError,
    )
  })

  // Green at HEAD and after: with no native entry the win32 fallback refuses a percent sign.
  it('on win32 refuses a shim path holding a percent sign when no native entry is set', () => {
    setPlatform('win32')
    process.argv[1] = ''
    fake.bin = 'C:\\x\\tg-hook.exe'
    expect(() => hermesHookCommandFor('C:\\x\\sh%im.cjs', 'pre_tool_use', { sync: false })).toThrow(
      UnquotablePathError,
    )
  })

  // Control: green at HEAD, pins that a POSIX double quote stays one literal word.
  it('on linux keeps a double quote in the shim path as one literal word', () => {
    setPlatform('linux')
    const argv = splitLikeHermes(hermesHookCommandFor('/x/sh"im.cjs', 'pre_tool_use', { sync: false }))
    expect(argv).toContain('/x/sh"im.cjs')
  })

  it('with an empty entry the marker stays the last word and the entry word stays empty', () => {
    setPlatform('linux')
    process.argv[1] = ''
    const argv = splitLikeHermes(hermesHookCommandFor(SHIM, 'pre_tool_use', { sync: false }))
    expect(argv.at(-2)).toBe('')
    expect(argv.at(-1)).toBe(MARKER)
  })

  // Control, green at HEAD: the shim takes its event and entry from argv[2] and argv[3], never the marker.
  it('the shim runs the entry with the event and ignores the trailing marker word', () => {
    const dir = tempDir('tg hermes shim ')
    const shim = join(dir, 'shim.cjs')
    const entry = join(dir, 'entry.cjs')
    const out = join(dir, 'argv.json')
    writeFileSync(shim, HERMES_HOOK_SCRIPT)
    const record = `require('node:fs').writeFileSync(${JSON.stringify(out)}, `
    writeFileSync(entry, `${record}JSON.stringify(process.argv.slice(2)))\n`)
    const shimArgs = [shim, 'pre_tool_use', entry, MARKER]
    const run = spawnSync(process.execPath, shimArgs, { input: '', encoding: 'utf8' })
    expect(run.error).toBeUndefined()
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(['hook', 'pre_tool_use'])
  })

  // POSIX-only: the stub is a /bin/sh script; the win32 first word is covered by the win32 row above.
  it.skipIf(isWindows)('a shell-free spawn from another cwd reaches the stub with each word intact', () => {
    const dir = tempDir('tg hermes ')
    const stub = join(dir, 'tg-hook')
    const shim = join(dir, 'sh"im shim.cjs')
    writeFileSync(stub, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n')
    chmodSync(stub, 0o755)
    writeFileSync(shim, '')
    fake.bin = stub
    const [command = '', ...args] = splitLikeHermes(hermesHookCommandFor(shim, 'pre_tool_use', { sync: false }))
    const run = spawnSync(command, args, { cwd: tmpdir(), encoding: 'utf8' })
    expect(run.error).toBeUndefined()
    expect(run.stdout.split('\n')).toContain(shim)
    expect(run.stdout.split('\n').at(-2)).toBe(MARKER)
  })
})

describe('the guard recognises the argv form by its trailing marker', () => {
  // Provenance: HAND-DERIVED; the argv form is written by hand, not produced by the emitter under test.
  const argvForm = [
    '"/x/tg-hook" --harness hermes --event pre_tool_use --entry "/x/entry.js" --',
    '"/usr/bin/node" "/x/shim.cjs" pre_tool_use "/x/entry.js"',
    MARKER,
  ].join(' ')

  it('guardVersionOf reads the marker of an argv-form command', () => {
    expect(guardVersionOf(argvForm)).toBe(GUARD_VERSION)
  })

  // Control: green at HEAD, pins that the argv form never parses as a malformed guard.
  it('parseGuardedCommand leaves the argv form to the plain word splitter, not malformed', () => {
    expect(parseGuardedCommand(argvForm)).toBeUndefined()
  })

  // Control: near misses on both sides of the marker stay unguarded.
  it('a marker glued to the previous word, or followed by another word, is not a guard', () => {
    expect(guardVersionOf(`/x/tg-hook xtg-guard-v${GUARD_VERSION}`)).toBeUndefined()
    expect(guardVersionOf(`/x/tg-hook ${MARKER} extra`)).toBeUndefined()
  })

  // Green at HEAD and after: the emitted command still declares the guard version.
  it('guardVersionOf reads the version the emitter writes', () => {
    setPlatform('linux')
    expect(guardVersionOf(hermesHookCommandFor(SHIM, 'pre_tool_use', { sync: false }))).toBe(GUARD_VERSION)
  })
})
