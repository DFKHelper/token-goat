import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { runCliExitCode } from './helpers/run-cli.js'
import { spyOnWrite } from './setup/spy-stdio.js'

async function runMap(args: string[]): Promise<{ code: number | string | undefined; output: string }> {
  const cwd = process.cwd()
  const output: string[] = []
  const spy = spyOnWrite(process.stdout, output)
  try {
    const code = await runCliExitCode(args)
    return { code, output: output.join('') }
  } finally {
    spy.mockRestore()
    process.chdir(cwd)
  }
}

describe('map optional directory argument', () => {
  it('resolves the positional directory like --cwd', async () => {
    const subdir = path.join(process.cwd(), 'src')
    const positional = await runMap(['map', '--compact', subdir])
    const globalCwd = await runMap(['--cwd', subdir, 'map', '--compact'])

    expect(positional.code).toBe(0)
    expect(globalCwd.code).toBe(0)
    expect(positional.output).toBe(globalCwd.output)
  })
})
