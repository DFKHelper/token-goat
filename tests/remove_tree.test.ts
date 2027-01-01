import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import { removeTree } from './helpers/remove_tree.js'
import { tsxProcessArgs } from './helpers/tsx_process.js'

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'remove_tree_child.ts')

/** Resolves once the child has printed `marker` on stdout; rejects if its output ends first ('close', not 'exit': an exit can arrive before the last output). */
function waitForText(child: ChildProcess, marker: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let seen = ''
    const onData = (chunk: Buffer): void => {
      seen += chunk.toString('utf8')
      if (seen.includes(marker)) {
        child.stdout?.off('data', onData)
        resolve()
      }
    }
    child.stdout?.on('data', onData)
    child.once('close', () => reject(new Error(`child exited before printing "${marker}"`)))
  })
}

function tempFolder(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rm-tree-'))
}

describe('removeTree', () => {
  it('removes a folder that another process holds open once that process leaves', async () => {
    const root = tempFolder()
    const nested = path.join(root, 'a', 'b')
    fs.mkdirSync(nested, { recursive: true })
    fs.writeFileSync(path.join(nested, 'f.txt'), 'x')
    const holder = spawn(process.execPath, tsxProcessArgs(CHILD, 'hold'), { cwd: nested, stdio: ['pipe', 'pipe', 'ignore'] })
    let remover: ChildProcess | undefined
    try {
      await waitForText(holder, 'held')
      // Started only now: where a held folder can be removed at once (Linux, macOS), an earlier remover takes the folder from under the holder while it is still starting.
      remover = spawn(process.execPath, tsxProcessArgs(CHILD, 'remove', root), { stdio: ['ignore', 'pipe', 'ignore'] })
      // Both exits are awaited from here: where a held folder can be removed at once (Linux, macOS) the remover exits first.
      const exits = Promise.all([once(holder, 'exit'), once(remover, 'exit')])
      await waitForText(remover, 'start')
      holder.stdin?.on('error', () => undefined)
      holder.stdin?.write('leave\n')
      const [[holderCode], [removerCode]] = await exits
      expect(holderCode).toBe(0)
      expect(removerCode).toBe(0)
      expect(fs.existsSync(root)).toBe(false)
    } finally {
      holder.kill()
      remover?.kill()
      removeTree(root)
    }
  }, 60_000)

  it('retries a listed error and then removes the folder', () => {
    const root = tempFolder()
    fs.writeFileSync(path.join(root, 'f.txt'), 'x')
    const busy = (): never => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    const spy = vi.spyOn(fs, 'rmSync').mockImplementationOnce(busy).mockImplementationOnce(busy)
    try {
      removeTree(root)
      expect(spy).toHaveBeenCalledTimes(3)
      expect(fs.existsSync(root)).toBe(false)
    } finally {
      spy.mockRestore()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('throws an error that is not in the retry list at once', () => {
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw denied
    })
    try {
      expect(() => removeTree('unused-target')).toThrow(denied)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('treats a missing target as already removed', () => {
    const missing = path.join(tempFolder(), 'gone')
    fs.rmSync(path.dirname(missing), { recursive: true, force: true })
    expect(() => removeTree(missing)).not.toThrow()
  })
})
