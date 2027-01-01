// `token-goat --version` and `-v` print one line, so a start that answers them must not load the CLI graph (cli.ts and everything it imports). Provenance: the expected stdout is the package.json version the bundle is built from, which is the same manifest field commander prints; the loaded-module log is CAPTURE from a real run of dist/token-goat.mjs under a module-customization hook.

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { BUNDLE, CORE_BUNDLE, ROOT, tgIsolatedEnv } from './helpers/bundle.js'

const DIST = path.join(ROOT, 'dist')
const HELPERS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers')
const CHUNK_PREFIX = 'token-goat-chunk-'
const CLI_BANNER = '// src/cli.ts'

/** Chunk basenames `file` imports with a static `import ... from "./..."` or `import "./..."`. */
function staticChunkImports(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8')
  const out = new Set<string>()
  for (const re of [/from\s*"(\.\/[^"]+\.mjs)"/g, /(?:^|[;\n])import\s*"(\.\/[^"]+\.mjs)"/g]) {
    for (const m of text.matchAll(re)) if (m[1] !== undefined) out.add(path.basename(m[1]))
  }
  return [...out]
}

/** Every chunk the core entry reaches through static imports: what a start evaluates before any command runs. */
function eagerChunks(): Set<string> {
  const seen = new Set<string>()
  const queue = [CORE_BUNDLE]
  while (queue.length > 0) {
    const file = queue.shift() as string
    for (const name of staticChunkImports(file)) {
      if (seen.has(name)) continue
      seen.add(name)
      queue.push(path.join(DIST, name))
    }
  }
  return seen
}

/** Dist chunk basenames holding `needle`. */
function chunksContaining(needle: string): string[] {
  return fs
    .readdirSync(DIST)
    .filter((f) => f.startsWith(CHUNK_PREFIX) && fs.readFileSync(path.join(DIST, f), 'utf8').includes(needle))
}

describe('a version flag starts without loading the CLI', () => {
  it('ships the CLI in a chunk, so the must-not-load check below is not vacuous', () => {
    expect(chunksContaining(CLI_BANNER)).not.toHaveLength(0)
  })

  it.each(['--version', '-v'])('answers %s from the core chunks alone', (flag) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-version-flag-'))
    try {
      const log = path.join(scratch, 'loaded.txt')
      const run = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(HELPERS, 'esm_load_log_register.mjs')).href, BUNDLE, flag], {
        encoding: 'utf8',
        env: tgIsolatedEnv(scratch, { ESM_LOAD_LOG: log }),
        timeout: 60_000,
      })
      const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout).toBe(`${manifest.version}\n`)
      const loaded = fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter((u) => u.includes(CHUNK_PREFIX))
        .map((u) => path.basename(u))
      // The launcher really loaded the core, so an empty log cannot pass the subset check.
      expect(loaded.length).toBeGreaterThan(0)
      const eager = eagerChunks()
      expect(loaded.filter((name) => !eager.has(name))).toEqual([])
      const cli = new Set(chunksContaining(CLI_BANNER))
      expect(loaded.filter((name) => cli.has(name))).toEqual([])
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  })
})
