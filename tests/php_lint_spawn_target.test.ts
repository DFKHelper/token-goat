import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { runPhpLintProcess } from '../src/cli_structured.js'
import { BUNDLE } from './helpers/bundle.js'
import { removeTree } from './helpers/remove_tree.js'

// HAND-DERIVED: the stand-in "php" is a copy of node, a harmless program that answers `-l` with the line "bad option: -l" and runs nothing; seeing that line in the output (or not) says whether the copy was started.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-php-target-'))
afterAll(() => removeTree(SCRATCH))
const EXE = process.platform === 'win32' ? 'php.exe' : 'php'

describe('php-lint starts only the PHP it can find on PATH', () => {
  it.skipIf(process.platform !== 'win32')('a php.exe sitting in the working folder is never run', () => {
    const cwd = path.join(SCRATCH, 'project')
    fs.mkdirSync(cwd, { recursive: true })
    fs.copyFileSync(process.execPath, path.join(cwd, EXE))
    fs.writeFileSync(path.join(cwd, 'a.php'), '<?php echo 1;')
    const emptyPath = path.join(SCRATCH, 'empty-path')
    fs.mkdirSync(emptyPath)
    const marker = path.join(SCRATCH, 'planted.marker')
    const preload = path.join(SCRATCH, 'preload.cjs')
    fs.writeFileSync(preload, `if (require('node:path').basename(process.execPath).toLowerCase() === 'php.exe') require('node:fs').writeFileSync(${JSON.stringify(marker.split(path.sep).join('/'))}, 'ran')\n`)
    const r = spawnSync(process.execPath, [BUNDLE, 'php-lint', cwd], {
      cwd,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath')), PATH: emptyPath, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${preload.split(path.sep).join('/')}`.trim() },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    })
    expect(fs.existsSync(marker)).toBe(false)
    expect(r.stderr.toString()).toContain('PHP runtime unavailable')
    expect(r.status).toBe(1)
  })

  it('a php that outlives its time limit is ended and reported as timed out', async () => {
    const result = await runPhpLintProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 400) // ender: the 400 ms limit kills the child; the interval runs in it
    expect(result.error).toBe('php -l timed out after 400 ms')
    expect(result.exitCode).toBe(-1)
  })

  it('a php that ends in time is not reported as timed out', async () => {
    const result = await runPhpLintProcess(process.execPath, ['-e', '0'], 60_000)
    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' })
  })
})
