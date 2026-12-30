import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { pinnedPopulation } from './guards/population.js'
import { ROOT } from './helpers/bundle.js'

/** wsl-test.sh leaves out the test files that need the native hook client when the Linux side has no Rust toolchain. It found them by searching for `buildNative(` in tests/*.test.ts, and went on passing when the call moved into a helper that several test files share. This row compares the files its pattern selects with the test files that really reach the call through their imports. */

const TESTS = path.join(ROOT, 'tests')
const SCRIPT = path.join(ROOT, '.lefthook-scripts', 'wsl-test.sh')

/** Helper modules that contain a `buildNative(` call no Linux run reaches, each with what was read to say so. */
const NOT_REACHED: Readonly<Record<string, string>> = {
  'helpers/native_bin.ts': 'defines buildNative; every file that calls it is found by the call itself',
  'helpers/copilot_session_start_tree.ts':
    "its two calls sit in installStartupOwner, which copies the client only under process.platform === 'win32', and in runInstalledStartup, which no test file calls (git grep over tests/)",
}

const rawCache = new Map<string, string>()
const raw = (file: string): string => {
  const hit = rawCache.get(file)
  if (hit !== undefined) return hit
  const text = fs.readFileSync(file, 'utf8')
  rawCache.set(file, text)
  return text
}

const codeCache = new Map<string, string>()
const code = (file: string): string => {
  const hit = codeCache.get(file)
  if (hit !== undefined) return hit
  const text = raw(file).split('\n').filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*')).join('\n')
  codeCache.set(file, text)
  return text
}

const importsCache = new Map<string, string[]>()
/** The relative imports of a module, as absolute .ts paths. */
function importsOf(file: string): string[] {
  const hit = importsCache.get(file)
  if (hit !== undefined) return hit
  const out: string[] = []
  for (const m of code(file).matchAll(/from\s+'(\.{1,2}\/[^']+)\.js'/g)) out.push(path.resolve(path.dirname(file), `${m[1]}.ts`))
  const found = out.filter((f) => fs.existsSync(f))
  importsCache.set(file, found)
  return found
}

/** Settled answers shared by every test file: a true holds for the file alone, a false holds for every file one exhausted walk visited. */
const reachMemo = new Map<string, boolean>()

function walk(file: string, seen: Set<string>): boolean {
  const known = reachMemo.get(file)
  if (known === true) return true
  if (known === false || seen.has(file)) return false
  seen.add(file)
  const rel = path.relative(TESTS, file).split(path.sep).join('/')
  if (rel in NOT_REACHED) return false
  if (/buildNative\(/.test(code(file))) return true
  return importsOf(file).some((dep) => walk(dep, seen))
}

function reaches(file: string): boolean {
  const seen = new Set<string>()
  const found = walk(file, seen)
  if (found) reachMemo.set(file, true)
  else for (const visited of seen) reachMemo.set(visited, false)
  return found
}

const testFiles = (): string[] => fs.readdirSync(TESTS).filter((n) => n.endsWith('.test.ts')).map((n) => path.join(TESTS, n))

describe('wsl-test.sh: the native test files it leaves out', () => {
  it('names the same files as the test files that reach buildNative through their imports', () => {
    const m = /^ *NATIVE_TEST_PATTERN='([^']+)'$/m.exec(fs.readFileSync(SCRIPT, 'utf8'))
    expect(m, 'wsl-test.sh defines NATIVE_TEST_PATTERN').not.toBeNull()
    const pattern = new RegExp(m?.[1] ?? '$^')
    const listed = testFiles().filter((f) => pattern.test(raw(f))).map((f) => path.basename(f))
    const reached = testFiles().filter((f) => reaches(f)).map((f) => path.basename(f))
    pinnedPopulation({
      what: 'test files that reach buildNative',
      items: reached,
      floor: 15,
      mustInclude: ['native_hook_client.test.ts', 'native_hook_install_e2e.test.ts', 'native_hook_install_e2e.copilot.test.ts', 'verify_native_dist_script.test.ts'],
    })
    expect(listed.sort()).toEqual(reached.sort())
  })
})
