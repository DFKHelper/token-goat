/** A lone private-key marker in one hunk, or in one commit's text, hides only that hunk or commit in `diff` and `log`, never the later ones. Provenance: HAND-DERIVED. The marker lines are built from parts; the git output comes from a real scratch repo (CAPTURE of real git, not a hand-written diff). */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runDiff, runLog } from '../src/read_git.js'

const START = '-----BEGIN RSA PRIVATE ' + 'KEY-----'

function capture(fn: () => void): string {
  let stdout = ''
  const origOut = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  try {
    fn()
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = origOut
  }
  return stdout
}

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'tg-cutkey-'))
  git(['init'], root)
  git(['config', 'user.email', 'test@example.com'], root)
  git(['config', 'user.name', 'Test'], root)
  return root
}

describe('runDiff: a lone marker hides its own hunk only', () => {
  function body(first: string, last: string): string {
    const mid = Array.from({ length: 12 }, (_, i) => `  const filler${i} = ${i}`)
    return ['export function bigFn(): number {', first, ...mid, last, '  return 1', '}'].join('\n') + '\n'
  }

  for (const json of [false, true]) {
    it(`keeps the later hunk readable (json=${json})`, () => {
      const root = makeRepo()
      try {
        const file = join(root, 'a.ts')
        writeFileSync(file, body('  // one', '  // two'))
        git(['add', 'a.ts'], root)
        git(['commit', '-m', 'initial'], root)
        indexFileSync(normalizePath(file))
        writeFileSync(file, body(`  // ${START}`, '  const laterChange = 42'))
        const out = capture(() => {
          expect(runDiff({ spec: `${file}::bigFn`, projectRoot: root, json })).toBe(0)
        })
        expect(out).toContain('laterChange')
        expect(out).not.toContain('BEGIN RSA')
        expect(out).toContain('[REDACTED:private_key_block]')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }
})

describe('runLog: a lone marker in one commit hides that commit only', () => {
  function build(): { root: string; file: string } {
    const root = makeRepo()
    const file = join(root, 'b.ts')
    writeFileSync(file, ['export function histFn(): number {', '  return 1', '}'].join('\n') + '\n')
    git(['add', 'b.ts'], root)
    git(['commit', '-m', 'older clean commit'], root)
    indexFileSync(normalizePath(file))
    writeFileSync(file, ['export function histFn(): number {', '  return 2', '}'].join('\n') + '\n')
    git(['add', 'b.ts'], root)
    git(['commit', '-m', 'newer subject', '-m', START + ' dangling'], root)
    return { root, file }
  }

  for (const json of [false, true]) {
    it(`keeps the older commit readable (json=${json})`, () => {
      const { root, file } = build()
      try {
        const out = capture(() => {
          expect(runLog({ spec: `${file}::histFn`, projectRoot: root, json })).toBe(0)
        })
        expect(out).toContain('older clean commit')
        expect(out).toContain('newer subject')
        expect(out).not.toContain('BEGIN RSA')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }
})
