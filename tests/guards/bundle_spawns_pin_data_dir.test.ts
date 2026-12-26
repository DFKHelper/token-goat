// A bundle child must have its data dir pinned: LOCALAPPDATA (Windows) or XDG_DATA_HOME (src/constants.ts).

// Vitest pins both in process.env (tests/setup/isolate-home.ts), so inheriting that env is isolated.

// Provenance: HAND-DERIVED from src/constants.ts and tests/setup/isolate-home.ts. Limit: an env from another module is judged on the spawning file.
import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROOT } from '../helpers/bundle.js'
import { pinnedPopulation } from './population.js'

const SPAWN = /(?:^|[^\w$.])(?:spawnSync|execFileSync|execSync|spawn|execFile|fork)\(/
const BUNDLE_PATH = /token-goat(?:-hook|-hook-client|\.core)?\.(?:mjs|cjs)|\b(?:BUNDLE|CORE_BUNDLE|HOOK_BUNDLE|bundlePath)\b|\[cli[,\]]/
// A literal env object with no spread: it names only what it sets, so a bundle child under it gets no pin unless the object sets both.
const ENV_LITERAL_NO_SPREAD = /\benv\s*:\s*\{(?!\s*\.\.\.)/
const ENV_SHORTHAND = /[{,]\s*env\s*[,}]/
const ENV_BUILT_FROM_PROCESS = /\benv\b[^=\n]*=\s*(?:\{\s*\.\.\.process\.env\b|process\.env\b)/
const PINS_BOTH = (text: string): boolean => /\bLOCALAPPDATA\b/.test(text) && /\bXDG_DATA_HOME\b/.test(text)
// Each of these helpers builds the child env with both variables set: bundle.ts tgIsolatedEnv, matrix_cases.ts tgEnv, copilot_session_start_tree.ts treeFixture (its env literal sets LOCALAPPDATA and XDG_DATA_HOME). Each is itself in the scanned population, so its own pins are checked there. Importing a helper is not enough: the file must call one of its env builders, so a file that only imports BUNDLE is still judged.
const USES_PINNED_HELPER = (text: string): boolean => /from\s+['"][./]*helpers\/(?:bundle|matrix_cases|copilot_session_start_tree)(?:\.js)?['"]/.test(text) && /\b(?:tgIsolatedEnv|tgEnv|treeFixture|makeBundleProject)\b/.test(text)

function walk(dir: string, out: string[]): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'fixtures') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(?:ts|mjs|js|cjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

/** Every test and script file that could start a child, so a new one is covered the moment it is added. */
function scannedFiles(): readonly string[] {
  return pinnedPopulation({
    what: 'tests/ and scripts/ files scanned for bundle spawns that leave the data dir unpinned',
    items: [...walk(path.join(ROOT, 'tests'), []), ...walk(path.join(ROOT, 'scripts'), [])],
    floor: 300,
    mustInclude: ['worker.test.ts', 'post-merge.mjs'],
  })
}

/** The rule itself, exported to the test below so the same predicate judges the tree and a planted site. */
export function bundleSpawnOffence(relativePath: string, text: string): boolean {
  if (USES_PINNED_HELPER(text)) return false
  // A spawn call counts when its argument list, read over the next lines, names the bundle. A file that merely mentions the bundle elsewhere (an npm step, a native binary) starts no bundle.
  const lines = text.split('\n')
  const windows = lines.flatMap((line, i) => (SPAWN.test(line) ? [lines.slice(i, i + 8).join('\n')] : [])).filter((w) => BUNDLE_PATH.test(w))
  const pinnedFile = PINS_BOTH(text)
  const isTest = relativePath.startsWith('tests/')
  return windows.some((w) => {
    if (PINS_BOTH(w)) return false
    // A literal env block that names neither the spread nor both pins is the unpinned case, even when the file pins elsewhere.
    if (ENV_LITERAL_NO_SPREAD.test(w)) return true
    // Otherwise the file's own env builder decides: a file that pins both (its helper or a shared env object) is judged isolated.
    if (pinnedFile) return false
    // Vitest pins process.env (tests/setup/isolate-home.ts), so a test child with no env option, or one spread from process.env, inherits the isolated folder. Scripts run outside Vitest and get no such pin. A bare `env` shorthand is unresolved, so it counts unless the file builds it from process.env.
    if (!isTest) return true
    return ENV_SHORTHAND.test(w) && !ENV_BUILT_FROM_PROCESS.test(text)
  })
}

describe('a process started from a test or script cannot reach the real data folder', () => {
  it('pins LOCALAPPDATA and XDG_DATA_HOME wherever a bundle, worker or hook server is started', () => {
    const self = path.resolve(fileURLToPath(import.meta.url))
    const offenders: string[] = []
    for (const full of scannedFiles()) {
      if (path.resolve(full) === self) continue
      const rel = path.relative(ROOT, full).split(path.sep).join('/')
      if (bundleSpawnOffence(rel, fs.readFileSync(full, 'utf8'))) offenders.push(rel)
    }
    expect(
      offenders,
      'each of these starts the built bundle, a worker or a hook server with an environment that does not pin the data folder, so the child reads the real index on this machine. Pin LOCALAPPDATA and XDG_DATA_HOME to a scratch directory in its env, or take the env from tgIsolatedEnv (tests/helpers/bundle.ts) or tgEnv (tests/helpers/matrix_cases.ts).',
    ).toEqual([])
  })

  it('finds the bundle spawns it judges, so the scan above cannot narrow itself to nothing', () => {
    const spawning = scannedFiles().filter((full) => {
      const text = fs.readFileSync(full, 'utf8')
      return SPAWN.test(text) && BUNDLE_PATH.test(text)
    })
    expect(spawning.length, 'no file both spawns a child and names the bundle, so the scan checks nothing').toBeGreaterThan(0)
  })
})
