/** The ambiguous-definitions refusal under `redaction.strict`: the file each definition lives in is printed readable, because it is a label built from the indexed path, while a credential-shaped container name in the same listing stays withheld. Strict off prints the same paths. Provenance: HAND-DERIVED. The directory name is mixed case with digits, written by hand in the shape the strict label suite uses, and the class name is a 27-character run of distinct characters chosen so the strict high-entropy pass matches it. The definitions are one-line TypeScript written here and driven through the real router over a really indexed scratch project. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runAnswer } from '../src/answer_router.js'
import { invalidateConfigCache, saveConfig } from '../src/config.js'
import { defaultConfig } from '../src/config_defaults.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

const DEEP_DIR = 'src/Wt9Mp4Qz7Xc2Lk5Vn8Rd3Ju6'
const SYMBOL = 'zzStrictAmbiguous'
const BODY_CLASS = 'Kq7Zx2Vm9Tn4Wp8Rb3Jc6Hs1Qa'

let root: string
let origCwd: string

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: root, stdio: 'ignore' })
}

function setStrict(strict: boolean): void {
  const cfg = defaultConfig()
  cfg.redaction.strict = strict
  saveConfig(cfg)
  invalidateConfigCache()
}

/** Runs the refusal and returns what it wrote to stderr, with its exit code. */
function refusal(): { err: string; code: number } {
  let err = ''
  const origErr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stderr.write
  let code: number
  try {
    code = runAnswer({ question: `who calls ${SYMBOL}` })
  } finally {
    process.stderr.write = origErr
  }
  return { err, code }
}

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-strict-refusal-paths-')))
  origCwd = process.cwd()
  process.chdir(root)
  mkdirSync(join(root, DEEP_DIR), { recursive: true })
  writeFileSync(join(root, DEEP_DIR, 'one.ts'), `export function ${SYMBOL}(): number {\n  return 1\n}\n`, 'utf-8')
  writeFileSync(join(root, DEEP_DIR, 'two.ts'), `export class ${BODY_CLASS} {\n  ${SYMBOL}(): number { return 2 }\n}\n`, 'utf-8')
  git('init')
  git('config', 'user.email', 'test@test.com')
  git('config', 'user.name', 'Test')
  git('config', 'core.autocrlf', 'false')
  git('add', '.')
  git('commit', '-m', 'first')
  for (const name of ['one.ts', 'two.ts']) indexFileSync(normalizePath(join(root, DEEP_DIR, name)))
})

afterAll(() => {
  setStrict(false)
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('the ambiguous-definitions refusal under redaction.strict', () => {
  it('strict on prints each definition path readable and withholds the credential-shaped container name', () => {
    setStrict(true)
    const { err, code } = refusal()
    expect(code).toBe(1)
    expect(err).toContain('definitions in this project')
    expect(err).toContain(`${DEEP_DIR}/one.ts::${SYMBOL}`)
    expect(err).toContain(`${DEEP_DIR}/two.ts::`)
    expect(err).not.toContain(BODY_CLASS)
    expect(err).toContain('[REDACTED:high_entropy]')
  })

  it('strict off prints the same definition paths', () => {
    setStrict(false)
    const { err, code } = refusal()
    expect(code).toBe(1)
    expect(err).toContain(`${DEEP_DIR}/one.ts::${SYMBOL}`)
    expect(err).toContain(`${DEEP_DIR}/two.ts::${BODY_CLASS}.${SYMBOL}`)
  })
})
