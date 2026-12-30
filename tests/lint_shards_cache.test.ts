// Provenance: HAND-DERIVED. The scenario is written from the ESLint CLI contract at https://eslint.org/docs/latest/use/command-line-interface (--cache, --cache-strategy content, --no-cache), which says a cached file is replayed while its own content is unchanged; nothing here is read from our matcher.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO = path.resolve(import.meta.dirname, '..')
const LINKED = ['eslint', 'typescript-eslint']

const CONFIG = `import tseslint from 'typescript-eslint'
export default tseslint.config({
  files: ['tests/**/*.ts'],
  extends: [tseslint.configs.base],
  languageOptions: { parserOptions: { project: './tsconfig.test.json' } },
  rules: { '@typescript-eslint/no-floating-promises': 'error' },
})
`
const TSCONFIG = '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true, "noEmit": true, "types": [] }, "include": ["tests/**/*"] }\n'
const HELPER_SYNC = 'export function helper(): number {\n  return 1\n}\n'
const HELPER_ASYNC = 'export async function helper(): Promise<number> {\n  return 1\n}\n'
const CALLER = "import { helper } from './helper'\n\nexport function caller(): void {\n  helper()\n}\n"

describe('lint-shards --no-cache', () => {
  let root = ''

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lint-shards-'))
    fs.mkdirSync(path.join(root, 'scripts'))
    fs.mkdirSync(path.join(root, 'tests'))
    fs.mkdirSync(path.join(root, 'node_modules'))
    fs.copyFileSync(path.join(REPO, 'scripts', 'lint-shards.mjs'), path.join(root, 'scripts', 'lint-shards.mjs'))
    for (const name of LINKED) fs.symlinkSync(path.join(REPO, 'node_modules', name), path.join(root, 'node_modules', name), 'junction')
    fs.writeFileSync(path.join(root, 'eslint.config.mjs'), CONFIG)
    fs.writeFileSync(path.join(root, 'tsconfig.test.json'), TSCONFIG)
    fs.writeFileSync(path.join(root, 'tests', 'helper.ts'), HELPER_SYNC)
    fs.writeFileSync(path.join(root, 'tests', 'caller.ts'), CALLER)
  })

  afterEach(() => {
    for (const name of LINKED) fs.rmSync(path.join(root, 'node_modules', name), { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })

  const lint = (...args: string[]) => {
    const run = spawnSync(process.execPath, [path.join(root, 'scripts', 'lint-shards.mjs'), ...args], { cwd: root, encoding: 'utf8', timeout: 120_000, windowsHide: true })
    return { code: run.status, out: `${run.stdout}${run.stderr}` }
  }

  it('reports a caller whose helper turned async, though a warm cache holds a clean result for the caller', () => {
    expect(lint('tests'), 'the first run, which warms the cache, must be clean').toMatchObject({ code: 0 })
    fs.writeFileSync(path.join(root, 'tests', 'helper.ts'), HELPER_ASYNC)
    const cached = lint('tests')
    expect(cached.code, `the cached lane replays the caller's old result, which is the hazard: ${cached.out}`).toBe(0)
    const fresh = lint('--no-cache', 'tests')
    expect(fresh.out).toMatch(/caller\.ts[\s\S]*no-floating-promises/)
    expect(fresh.code).toBe(1)
  })

  it('leaves no cache file behind when it runs without the cache', () => {
    expect(lint('--no-cache', 'tests').code).toBe(0)
    expect(fs.existsSync(path.join(root, 'node_modules', '.cache'))).toBe(false)
  })

  it('refuses a call that names no path once the flag is taken out', () => {
    expect(lint('--no-cache').code).toBe(2)
  })
})
