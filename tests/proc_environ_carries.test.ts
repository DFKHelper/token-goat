import { describe, it, expect } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { environCarries } from './helpers/proc_environ_carries.js'

/** An environ read that fails with the given errno code, as a pid that vanished between readdir and open does. */
function failingRead(code: string): () => string {
  return () => {
    throw Object.assign(new Error(`${code}: simulated`), { code })
  }
}

describe('environCarries', () => {
  it.each(['ENOENT', 'ESRCH', 'EACCES', 'EPERM'])('reports a pid whose environ read fails with %s as not carrying the token', (code) => {
    expect(environCarries(1, 'TG_IGH_OWNER=x', failingRead(code))).toBe(false)
  })

  it('rethrows an environ read failure it does not know to be a vanished or unreadable pid', () => {
    expect(() => environCarries(1, 'TG_IGH_OWNER=x', failingRead('EIO'))).toThrow(/EIO/)
  })

  it.skipIf(process.platform !== 'linux')('sees the token in a live child environ, and not once the child has exited', async () => {
    const token = `TG_IGH_OWNER=${randomBytes(8).toString('hex')}`
    const child: ChildProcess = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 600000)'], {
      env: { ...process.env, TG_IGH_OWNER: token.slice('TG_IGH_OWNER='.length) },
      stdio: 'ignore',
    })
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve())
        child.once('error', reject)
      })
      const pid = child.pid as number
      expect(environCarries(pid, token)).toBe(true)
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      child.kill('SIGKILL')
      await exited
      expect(environCarries(pid, token)).toBe(false)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  })
})
