/** A cut whose recall copy is refused prints the full output as it came; it must hide secrets like every other path of `run` does. Provenance: HAND-DERIVED (the token is a made-up ghp_ shape the built-in github pattern knows; the refusal causes come from storeBlob in src/disk_cache.ts: per-item byte cap, mkdir/write failure). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/bash_runner.js'
import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { configPath } from '../src/constants.js'

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
let scratch: string
let savedHome: string | undefined

function script(): string {
  const p = path.join(scratch, 'leak.js')
  fs.writeFileSync(p, `for (let i = 0; i < 300; i++) console.log('compiling...')\nconsole.log('token ${TOKEN}')\nconsole.log('build finished')\n`)
  return `"${process.execPath}" "${p}"`
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refused-copy-'))
  savedHome = process.env['TOKEN_GOAT_HOME']
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })
})

afterEach(() => {
  if (savedHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = savedHome
  try {
    fs.unlinkSync(configPath())
  } catch {
    // ok: may not exist
  }
  invalidateConfigCache()
  fs.rmSync(scratch, { recursive: true, force: true })
})

async function runLeak(): Promise<string> {
  let out = ''
  await run(script(), { filterName: 'generic', writeStdout: (x) => (out += x) })
  return out
}

describe('bash_runner.run: output printed when the recall copy is refused', () => {
  it('hides a known token when the copy is over the per-output cap', async () => {
    const cfg = defaultConfig()
    cfg.bash_compress.cache_max_bytes_per_output = 1024 // config.ts's validated floor for this field
    saveConfig(cfg)
    const out = await runLeak()
    expect(out).not.toMatch(/bash-output\s+\S+/)
    expect(out).not.toContain(TOKEN)
    expect(out).toContain('build finished')
    expect(out).toContain('compiling...')
  })

  it('hides a known token when the data folder cannot be written', async () => {
    const blocker = path.join(scratch, 'not-a-folder')
    fs.writeFileSync(blocker, 'x')
    process.env['TOKEN_GOAT_HOME'] = path.join(blocker, 'home')
    const out = await runLeak()
    expect(out).not.toMatch(/bash-output\s+\S+/)
    expect(out).not.toContain(TOKEN)
    expect(out).toContain('build finished')
    expect(out).toContain('compiling...')
  })
})
