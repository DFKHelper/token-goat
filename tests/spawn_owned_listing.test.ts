// The owned-process listing must not match its own shell. On macOS, which has no /proc, the listing reads `ps -E`, and ps reports a process's argv as its command line: a listing shell that is handed `TG_SHARGV_OWNER=<token>` as an argument would list itself (and each forked loop of itself) as an owned process, then find those gone when it reads their evidence. The spy records the argv the listing starts with, so the row runs on every platform without a real listing.
import type * as ChildProcess from 'node:child_process'

import { describe, expect, it, vi } from 'vitest'

import { ownedPids } from './helpers/spawn_owned.js'
import { OWNER_VAR } from './helpers/shell_argv.js'

const spawned = vi.hoisted(() => ({ argv: [] as (readonly string[])[] }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  const spawnSync = ((_cmd: string, args: readonly string[]) => {
    spawned.argv.push([...args])
    return { pid: 0, output: [], stdout: '', stderr: '', status: 0, signal: null, error: undefined }
  }) as unknown as typeof actual.spawnSync
  return { ...actual, spawnSync, default: { ...actual, spawnSync } }
})

describe('the owned-process listing', () => {
  it('starts its shell without the owner needle in any argument, so the listing cannot match itself', () => {
    spawned.argv.length = 0
    const token = 'listing-self-match-7f3a'
    expect(ownedPids('bash', token)).toEqual([])
    expect(spawned.argv.length, 'the listing ran once').toBe(1)
    const needle = `${OWNER_VAR}=${token}`
    const words = spawned.argv[0] ?? []
    expect(words.some((word) => word.includes(needle)), 'the listing shell argv carries the needle').toBe(false)
  })
})
