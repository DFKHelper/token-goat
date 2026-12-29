/** `token-goat read <missing path> 1-5` says the file could not be read, not that the spec is invalid. FIXTURE PROVENANCE: HAND-DERIVED. The paths are invented and absent from the scratch folder; the expected first line `Could not read: "<path>"` is the one the `::1-5` form already prints (src/could_not_read.ts). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { registerInspectCommands } from '../src/cli_cmd_inspect.js'

const { spyOnWrite } = await import('./setup/spy-stdio.js')

async function runRead(args: string[]): Promise<{ stderr: string; stdout: string; code: number | undefined }> {
  const program = new Command()
  program.exitOverride()
  const guard = ((fn: (...a: unknown[]) => unknown) => async (...a: unknown[]) => {
    await fn(...a)
  }) as never
  registerInspectCommands(program, guard, {} as never)
  const errChunks: string[] = []
  const outChunks: string[] = []
  const errSpy = spyOnWrite(process.stderr, errChunks)
  const outSpy = spyOnWrite(process.stdout, outChunks)
  const savedCode = process.exitCode
  process.exitCode = undefined
  try {
    await program.parseAsync(['read', ...args], { from: 'user' })
    const code = process.exitCode as number | undefined
    return { stderr: errChunks.join(''), stdout: outChunks.join(''), code }
  } finally {
    errSpy.mockRestore()
    outSpy.mockRestore()
    process.exitCode = savedCode
  }
}

describe('read with a missing path and a range', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-missing-range-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('reports the file as unreadable, with the same failing exit code', async () => {
    const missing = path.join(dir, 'src', 'gone.ts').split(path.sep).join('/')
    const spaced = await runRead([missing, '1-5'])
    const joined = await runRead([`${missing}::1-5`])

    expect(spaced.stderr).toContain('Could not read')
    expect(spaced.stderr).not.toContain('Invalid spec')
    expect(spaced.code).toBe(1)
    expect(spaced.code).toBe(joined.code)
    expect(joined.stderr).toContain('Could not read')
  })

  it('keeps a bare name that is no path on its own answer', async () => {
    const out = await runRead(['someSymbolName', '1-5'])
    expect(out.stderr).not.toContain('Could not read')
    expect(out.code).toBe(1)
  })
})
