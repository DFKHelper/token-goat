#!/usr/bin/env node
// Lints each PATH argument as its own eslint shard and fails when any shard fails. One eslint over the whole tree is the slow lane; the shards run the same rules, typed ones included, side by side.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ESLINT = path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js')
const CACHE_DIR = path.join(ROOT, 'node_modules', '.cache', 'eslint')
// limit: max 3 eslint processes at once (each holds a TS program); revisit-when: shard peak memory < 500 MB
const MAX_SHARDS = 3
const live = new Set()

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    for (const child of live) child.kill()
    process.exit(1)
  })
}

/** Runs eslint on one path: resolves to exit code and output; a signal or spawn error is a failure. */
function runShard(target) {
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    const finish = (code, extra) => {
      if (settled) return
      settled = true
      live.delete(child)
      resolve({ target, code, output: output + extra })
    }
    const cacheArgs = []
    if (useCache) {
      mkdirSync(CACHE_DIR, { recursive: true })
      cacheArgs.push('--cache', '--cache-strategy', 'content', '--cache-location', path.join(CACHE_DIR, `${target.replaceAll(/[^a-zA-Z0-9._-]+/g, '_')}.eslintcache`))
    }
    // owner: runShard; dies when eslint exits, or when SIGINT or SIGTERM ends it through live.
    const child = spawn(process.execPath, [ESLINT, ...cacheArgs, target], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    live.add(child)
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', (err) => finish(1, `${err.message}\n`))
    child.once('close', (code) => finish(code ?? 1, ''))
  })
}

const args = process.argv.slice(2)
// A cached result is replayed while the file's own text is unchanged, though a typed rule such as no-floating-promises reads other files; --no-cache is for the gate that must not replay.
const useCache = !args.includes('--no-cache')
const targets = args.filter((arg) => arg !== '--no-cache')
if (targets.length === 0) {
  console.error('usage: node scripts/lint-shards.mjs [--no-cache] PATH...')
  process.exit(2)
}

const results = new Array(targets.length)
let next = 0
const lane = async () => {
  while (next < targets.length) {
    const index = next++
    results[index] = await runShard(targets[index])
  }
}
await Promise.all(Array.from({ length: Math.min(MAX_SHARDS, targets.length) }, lane))

let failed = 0
for (const result of results) {
  if (result.code !== 0) failed++
  if (result.code !== 0 || result.output !== '') process.stdout.write(`--- ${result.target}: eslint exit ${result.code}\n${result.output}`)
}
if (failed > 0) process.stdout.write(`lint-shards: ${failed} of ${results.length} shards failed\n`)
process.exitCode = failed === 0 ? 0 : 1
