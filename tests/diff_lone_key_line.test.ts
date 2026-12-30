/** A zero-context `diff` shows one changed line of a private key alone, with no BEGIN or END line near it; the file's own text decides that the hunk is key. Provenance: HAND-DERIVED. The key is made at run time by crypto.generateKeyPairSync and never written into the repository; git behaviour (`--unified=0` hunks, rename and delete headers) is the CAPTURE of real git run on a scratch repo by each row; the PEM layout (64-character lines, a shorter last line) is RFC 7468 section 2. */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { hasBodyShapedChange, hideBodyShapedLines } from '../src/fence_cap.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runDiff, runLog } from '../src/read_git.js'
import type { runGit as RealRunGit } from '../src/util.js'

// Seam: read_git.ts takes runGit from util.js; each call is counted and still runs for real.
const calls = vi.hoisted(() => ({ args: [] as string[][] }))
vi.mock('../src/util.js', async (importOriginal) => {
  const real = await importOriginal<{ runGit: typeof RealRunGit }>()
  return {
    ...real,
    runGit: (...a: Parameters<typeof RealRunGit>): ReturnType<typeof RealRunGit> => {
      calls.args.push(a[0])
      return real.runGit(...a)
    },
  }
})

let root: string
let cfg: string
let cwdSpy: ReturnType<typeof vi.spyOn>
const saved: Record<string, string | undefined> = {}
const git = (args: string[]): void => {
  execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd: root, stdio: 'ignore', timeout: 30000 })
}

function capture(fn: () => number): { code: number; out: string } {
  let out = ''
  const o = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((c: unknown) => { out += String(c); return true }) as typeof process.stdout.write
  try {
    return { code: fn(), out }
  } finally {
    process.stdout.write = o
  }
}

let shortTailKey: string[] | null = null

/** A throwaway PKCS#8 key as PEM lines whose last body line is short (4 to 39 characters). */
function shortTailKeyLines(): string[] {
  // One key per file: each call used to search for a fresh RSA key, so a busy PC paid that CPU cost in every row; a row only reads the lines and builds its own repository.
  if (shortTailKey !== null) return [...shortTailKey]
  for (let i = 0; i < 40; i++) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 })
    const lines = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trim().split('\n')
    const last = lines[lines.length - 2] as string
    if (last.length >= 4 && last.length < 40) {
      shortTailKey = lines
      return [...lines]
    }
  }
  throw new Error('no key with a short last line')
}

const fnText = (lines: readonly string[], name = 'keyFn'): string => `export function ${name}(): string {\n  return \`\n${lines.join('\n')}\n\`\n}\n`

/** The same-length base64 text as `line`, never equal to it. */
function otherLine(line: string): string {
  const pad = /=*$/.exec(line)?.[0] ?? ''
  const core = line.slice(0, line.length - pad.length)
  for (;;) {
    const fresh = randomBytes(Math.ceil(core.length)).toString('base64').replace(/=+$/, '').slice(0, core.length)
    if (fresh !== core && fresh.length === core.length) return fresh + pad
  }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lonekey-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lonekey-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  git(['init'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  git(['config', 'core.autocrlf', 'false'])
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  calls.args = []
})

afterEach(() => {
  cwdSpy.mockRestore()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  fs.rmSync(cfg, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const commitAll = (msg: string): void => {
  git(['add', '.'])
  git(['commit', '-m', msg])
}

describe('a changed line of a private key shown alone in a zero-context diff', () => {
  it('masks one body line changed, with no BEGIN or END in the hunk', () => {
    const lines = shortTailKeyLines()
    const file = path.join(root, 'k.ts')
    fs.writeFileSync(file, fnText(lines))
    commitAll('first')
    indexFileSync(normalizePath(file))
    const at = 3
    const changed = [...lines]
    changed[at] = otherLine(lines[at] as string)
    fs.writeFileSync(file, fnText(changed))
    const { code, out } = capture(() => runDiff({ spec: `${file}::keyFn`, projectRoot: root }))
    expect(code).toBe(0)
    expect(out).not.toContain(lines[at] as string)
    expect(out).not.toContain((changed[at] as string).slice(8, 40))
  })

  it('masks the short last body line changed', () => {
    const lines = shortTailKeyLines()
    const file = path.join(root, 'k.ts')
    fs.writeFileSync(file, fnText(lines))
    commitAll('first')
    indexFileSync(normalizePath(file))
    const at = lines.length - 2
    const changed = [...lines]
    changed[at] = otherLine(lines[at] as string)
    fs.writeFileSync(file, fnText(changed))
    const { code, out } = capture(() => runDiff({ spec: `${file}::keyFn`, projectRoot: root }))
    expect(code).toBe(0)
    expect(out).not.toContain(lines[at] as string)
    expect(out).not.toContain(changed[at] as string)
  })

  it('masks a renamed key file with one body line changed', () => {
    const lines = shortTailKeyLines()
    const file = path.join(root, 'k.ts')
    fs.writeFileSync(file, fnText(lines))
    commitAll('first')
    git(['mv', 'k.ts', 'renamed.ts'])
    const moved = path.join(root, 'renamed.ts')
    const changed = [...lines]
    changed[5] = otherLine(lines[5] as string)
    fs.writeFileSync(moved, fnText(changed))
    indexFileSync(normalizePath(moved))
    const { code, out } = capture(() => runDiff({ spec: `${moved}::keyFn`, projectRoot: root, ref: 'HEAD' }))
    expect(code).toBe(0)
    expect(out).not.toContain(lines[5] as string)
    expect(out).not.toContain(changed[5] as string)
  })

  it('masks one body line changed between two commits, from the end revision of the range', () => {
    const lines = shortTailKeyLines()
    const file = path.join(root, 'k.ts')
    fs.writeFileSync(file, fnText(lines))
    commitAll('first')
    const changed = [...lines]
    changed[4] = otherLine(lines[4] as string)
    fs.writeFileSync(file, fnText(changed))
    commitAll('second')
    indexFileSync(normalizePath(file))
    const { code, out } = capture(() => runDiff({ spec: `${file}::keyFn`, projectRoot: root, ref: 'HEAD~1..HEAD' }))
    expect(code).toBe(0)
    expect(out).not.toContain(lines[4] as string)
    expect(out).not.toContain(changed[4] as string)
  })

  it.each([
    ['a carriage return', (l: string) => `${l}\r`],
    ['an indent', (l: string) => `    ${l}`],
    ['a quoted string and a joining plus', (l: string) => `  '${l}\\n' +`],
    ['a quoted list item', (l: string) => `    "${l}",`],
  ])('masks one body line changed between two commits when each key line carries %s', (_what, wrap) => {
    const lines = shortTailKeyLines()
    const file = path.join(root, 'k.ts')
    fs.writeFileSync(file, fnText(lines.map(wrap)))
    commitAll('first')
    const changed = [...lines]
    changed[4] = otherLine(lines[4] as string)
    fs.writeFileSync(file, fnText(changed.map(wrap)))
    commitAll('second')
    indexFileSync(normalizePath(file))
    const { code, out } = capture(() => runDiff({ spec: `${file}::keyFn`, projectRoot: root, ref: 'HEAD~1..HEAD' }))
    expect(code).toBe(0)
    expect(out).toContain('@@')
    expect(out).not.toContain(lines[4] as string)
    expect(out).not.toContain(changed[4] as string)
  })

  it('hides every changed line shaped like a key body when the file text cannot be read, and no other line', () => {
    const body = `${'A'.repeat(64)}`
    const diff = `@@ -1,2 +1,2 @@\n-${body}\n+${otherLine(body)}\n+  return 1\n- text with spaces\n`
    expect(hasBodyShapedChange(diff)).toBe(true)
    const hidden = hideBodyShapedLines(diff)
    expect(hidden).not.toContain(body)
    expect(hidden).toContain('+  return 1')
    expect(hidden).toContain('- text with spaces')
    expect(hasBodyShapedChange('@@ -1 +1 @@\n-  return 1\n+  return 2\n')).toBe(false)
  })

  it('masks a key file whose bytes are read as binary by git', () => {
    const lines = shortTailKeyLines()
    const file = path.join(root, 'k.ts')
    fs.writeFileSync(file, fnText(lines))
    commitAll('first')
    indexFileSync(normalizePath(file))
    const changed = [...lines]
    changed[4] = otherLine(lines[4] as string)
    fs.writeFileSync(file, Buffer.concat([Buffer.from(fnText(changed)), Buffer.from([0, 1, 2, 0])]))
    const { out } = capture(() => runDiff({ spec: `${file}::keyFn`, projectRoot: root }))
    expect(out).not.toContain(lines[4] as string)
    expect(out).not.toContain(changed[4] as string)
  })

  it('masks the history of a key line in log, text and json', () => {
    const lines = shortTailKeyLines()
    const file = path.join(root, 'k.ts')
    fs.writeFileSync(file, fnText(lines))
    commitAll('first')
    const changed = [...lines]
    changed[7] = otherLine(lines[7] as string)
    fs.writeFileSync(file, fnText(changed))
    commitAll('second')
    indexFileSync(normalizePath(file))
    for (const json of [false, true]) {
      const { code, out } = capture(() => runLog({ spec: `${file}::keyFn`, projectRoot: root, json }))
      expect(code).toBe(0)
      expect(out).toContain('second')
      expect(out).not.toContain(lines[7] as string)
      expect(out).not.toContain(changed[7] as string)
    }
  })

  it('prints a plain file with no key unchanged and asks git for nothing extra', () => {
    const file = path.join(root, 'plain.ts')
    const plain = (v: string): string => `export function plainFn(): string {\n  return '${v}'\n}\n`
    fs.writeFileSync(file, plain('old'))
    commitAll('first')
    indexFileSync(normalizePath(file))
    fs.writeFileSync(file, plain('NEWVALUE'))
    calls.args = []
    const { code, out } = capture(() => runDiff({ spec: `${file}::plainFn`, projectRoot: root }))
    expect(code).toBe(0)
    expect(out).toContain("+  return 'NEWVALUE'")
    expect(out).toContain("-  return 'old'")
    expect(calls.args.map((a) => a[0])).toEqual(['diff'])
  })

  it('prints a long identifier and a base64 picture line of a plain file as before', () => {
    const file = path.join(root, 'pic.ts')
    const picture = randomBytes(150).toString('base64')
    const sha = randomBytes(20).toString('hex')
    const text = (a: string, b: string): string => `export function picFn(): string[] {\n  return [\n${a}\n${b}\n  ]\n}\n`
    fs.writeFileSync(file, text('0', '0'))
    commitAll('first')
    indexFileSync(normalizePath(file))
    fs.writeFileSync(file, text(`'${sha}',`, `'${picture}',`))
    const { out } = capture(() => runDiff({ spec: `${file}::picFn`, projectRoot: root }))
    expect(out).toContain(sha)
    expect(out).toContain(picture)
  })

  it('masks a key file deleted after the first commit and one added later', () => {
    const lines = shortTailKeyLines()
    const gone = path.join(root, 'gone.ts')
    fs.writeFileSync(gone, fnText(lines, 'goneFn'))
    fs.writeFileSync(path.join(root, 'keep.ts'), 'export const keep = 1\n')
    commitAll('first')
    indexFileSync(normalizePath(gone))
    fs.rmSync(gone)
    const del = capture(() => runDiff({ spec: `${gone}::goneFn`, projectRoot: root }))
    for (const l of [lines[2], lines[4]]) expect(del.out).not.toContain(l as string)
    const added = path.join(root, 'added.ts')
    fs.writeFileSync(added, fnText(lines, 'addedFn'))
    indexFileSync(normalizePath(added))
    git(['add', 'added.ts'])
    const add = capture(() => runDiff({ spec: `${added}::addedFn`, projectRoot: root, ref: 'HEAD' }))
    for (const l of [lines[2], lines[4]]) expect(add.out).not.toContain(l as string)
  })
})
