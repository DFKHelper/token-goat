// Checks the GitHub description's figures against README.md and src/ocr_languages.ts before a release.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainModule } from './is-main-module.mjs'

const REPO = 'DFKHelper/token-goat'
const GH_TIMEOUT_MS = 20_000
// limit: how long gh's stdout may stay open after gh exits; revisit-when: a real gh run is seen to need longer.
const STDOUT_CLOSE_MS = 2_000
const KILL_TIMEOUT_MS = 5_000
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// README.md's own filter figure; tests/guards/filter_count_readme_sync.test.ts pins it to the real count.
const README_FILTER_RE = /\*\*(\d+)\+\*\*\s+filter\s*&\s*interception rules/
const DESCRIPTION_FILTER_RE = /(\d+)\+?\s+filter\s*&\s*interception rules/
// Only "OCR languages" counts: a bare "languages" figure in a description names tree-sitter languages instead.
const DESCRIPTION_OCR_RE = /(\d+)\+?\s+OCR\s+languages/i
const SHIPPED_OCR_RE = /SUPPORTED_OCR_LANG_CODES = \[([\s\S]*?)\] as const/

export function readmeFilterCount(readme) {
  const match = README_FILTER_RE.exec(readme)
  if (!match) throw new Error('README.md no longer states the "NNN+ filter & interception rules" figure')
  return Number(match[1])
}

function shippedOcrCount(source) {
  const match = SHIPPED_OCR_RE.exec(source)
  if (!match) throw new Error('src/ocr_languages.ts has no SUPPORTED_OCR_LANG_CODES array')
  return [...match[1].matchAll(/'[^']+'/g)].length
}

export function findMismatches({ readmeFilters, descriptionFilters, descriptionOcr, shippedOcr }) {
  const problems = []
  if (descriptionFilters === undefined) {
    problems.push(`the description states no "NNN+ filter & interception rules" figure; README.md states ${readmeFilters}+`)
  } else if (descriptionFilters !== readmeFilters) {
    problems.push(`the description states ${descriptionFilters}+ filter & interception rules; README.md states ${readmeFilters}+`)
  }
  if (descriptionOcr !== undefined && descriptionOcr !== shippedOcr) {
    problems.push(`the description states ${descriptionOcr} OCR languages; src/ocr_languages.ts lists ${shippedOcr}`)
  }
  return problems
}

// A timed call ends its child with SIGKILL: the default SIGTERM is ignored by a child that traps it.
const spawnKilledSync = (file, args, options) => spawnSync(file, args, { ...options, killSignal: 'SIGKILL' })

// A bare taskkill or gh name resolves from the working directory first on Windows, so both are spelled out.
function taskkillPath(env) {
  const root = [env.SystemRoot, env.windir].find((dir) => dir && path.win32.isAbsolute(dir)) ?? 'C:\\Windows'
  return path.win32.join(root, 'System32', 'taskkill.exe')
}

function ghPath(env) {
  const pathVal = Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? ''
  for (const dir of pathVal.split(';').filter(Boolean)) {
    const candidate = path.win32.join(dir, 'gh.exe')
    if (existsSync(candidate)) return candidate
  }
  return null
}

// Ends the gh process tree (POSIX group kill, or taskkill); null when ended, else why it was not.

// gh starts no children, but the group kill covers any that appear.

// taskkill is bounded; when it fails, the gh child itself is killed as a last resort.
export function endTree(child, { platform = process.platform, run = spawnKilledSync, env = process.env } = {}) {
  if (platform === 'win32') {
    const result = run(taskkillPath(env), ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      timeout: KILL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    if (result.error) {
      child.kill('SIGKILL')
      return `taskkill could not end it (${result.error.code ?? result.error.message})`
    }
    if (result.status !== 0) {
      child.kill('SIGKILL')
      return `taskkill exited ${result.status}`
    }
    return null
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
  }
  return null
}

export function runGhRepoView({ spawnImpl = spawn, endTreeImpl = endTree, platform = process.platform, env = process.env } = {}) {
  return new Promise((resolve) => {
    const gh = platform === 'win32' ? ghPath(env) : 'gh'
    if (gh === null) {
      resolve({ ok: false, reason: 'gh is not installed or not on PATH' })
      return
    }
    let stdout = ''
    let exited = false
    let exitCode = null
    let timedOut = false
    let killNote = null
    let done = false
    let drain = null
    // A signal ends the gh tree and settles the wait; release() removes both listeners at settle.
    const onSignal = (signal) => {
      killNote = endTreeImpl(child)
      settle({ ok: false, reason: `interrupted by ${signal}${killNote ? `; ${killNote}` : ''}` })
    }
    const release = () => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
    // The one way the wait ends: timers and listeners are released, and a later event finds it already settled.
    const settle = (result) => {
      done = true
      clearTimeout(timer)
      clearTimeout(drain)
      release()
      resolve(result)
    }
    const finish = (code) => {
      if (timedOut) settle({ ok: false, reason: `gh repo view did not finish within ${GH_TIMEOUT_MS / 1000} s${killNote ? `; ${killNote}` : ''}` })
      else if (code !== 0) settle({ ok: false, reason: `gh repo view exited ${code}; run gh auth status` })
      else settle({ ok: true, stdout })
    }
    // Armed before spawn, so a signal that lands inside the spawn call still ends the gh tree.
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    let child
    try {
      child = spawnImpl(gh, ['repo', 'view', REPO, '--json', 'description'], {
        cwd: ROOT,
        windowsHide: true,
        // owner: main, which awaits it; dies when gh exits, the timeout ends it, or SIGINT or SIGTERM does.
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch (err) {
      release()
      throw err
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    const timer = setTimeout(() => {
      timedOut = true
      if (!exited) {
        killNote = endTreeImpl(child)
        // A tree kill may emit no 'exit', so the wait settles after the bounded stdout grace.
        drain = setTimeout(() => finish(null), STDOUT_CLOSE_MS)
      } else finish(exitCode)
    }, GH_TIMEOUT_MS)
    child.on('error', (err) => {
      const reason = err.code === 'ENOENT' ? 'gh is not installed or not on PATH' : `gh could not start (${err.code ?? 'unknown error'})`
      settle({ ok: false, reason })
    })
    // gh is reaped at 'exit'; a stdout-holding grandchild blocks 'close', so settle after a bounded wait.

    // Output read by then is used; a truncated JSON body fails in main(), so it still exits 1.
    child.on('exit', (code) => {
      exited = true
      exitCode = code
      if (!done) {
        clearTimeout(drain)
        drain = setTimeout(() => finish(code), STDOUT_CLOSE_MS)
      }
    })
    child.on('close', (code) => {
      exited = true
      finish(code)
    })
  })
}

export async function main({ viewRepo = runGhRepoView } = {}) {
  const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  const shippedOcr = shippedOcrCount(readFileSync(path.join(ROOT, 'src', 'ocr_languages.ts'), 'utf8'))
  const readmeFilters = readmeFilterCount(readme)

  const view = await viewRepo()
  if (!view.ok) {
    console.log(`not verified: ${view.reason}`)
    return 1
  }
  let description
  try {
    description = JSON.parse(view.stdout).description
  } catch {
    console.log('not verified: gh repo view returned output that is not JSON')
    return 1
  }
  if (typeof description !== 'string') {
    console.log('not verified: gh repo view returned no description field')
    return 1
  }

  const filterMatch = DESCRIPTION_FILTER_RE.exec(description)
  const ocrMatch = DESCRIPTION_OCR_RE.exec(description)
  const problems = findMismatches({
    readmeFilters,
    descriptionFilters: filterMatch ? Number(filterMatch[1]) : undefined,
    descriptionOcr: ocrMatch ? Number(ocrMatch[1]) : undefined,
    shippedOcr,
  })
  if (problems.length === 0) {
    const ocrNote = ocrMatch ? `states ${ocrMatch[1]} OCR languages, matching src/ocr_languages.ts` : 'states no OCR language count'
    console.log(`ok: description states ${readmeFilters}+ filter & interception rules, matching README.md; ${ocrNote}`)
    return 0
  }
  for (const problem of problems) console.log(`mismatch: ${problem}`)
  console.log(`Update it in the same release with: gh repo edit ${REPO} --description "<text>"`)
  return 1
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
