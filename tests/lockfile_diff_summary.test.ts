import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { GitDiffFilter } from '../src/tool_filters/index.js'
import { lockfileDiffSummary } from '../src/lockfiles.js'

// CAPTURE: git show 7c1aef53d -- package-lock.json (78 hunks, 1920 lines), row in tests/fixtures/PROVENANCE.tsv.
const RAW = fs.readFileSync(path.join(__dirname, 'fixtures', 'git_show_package_lock_7c1aef53d.diff.txt'), 'utf8')

function filterText(stdout: string): string {
  return new GitDiffFilter().apply(stdout, '', 0, ['git', 'show', '7c1aef53d']).text
}

// The comma-joined entry lines the summary writes under its header line.
function summaryEntries(text: string): string[] {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => l.startsWith('[token-goat: package-lock.json version changes'))
  expect(at).toBeGreaterThan(-1)
  const entries: string[] = []
  for (let i = at + 1; i < lines.length && lines[i]!.startsWith('  '); i++) {
    entries.push(...lines[i]!.trim().replace(/,$/, '').split(', '))
  }
  return entries
}

describe('package-lock.json diff summary (captured git show 7c1aef53d)', () => {
  const out = filterText(RAW)

  it('lists a version change for every hunk that names its package', () => {
    expect(RAW.split('\n').filter((l) => l.startsWith('@@')).length).toBe(78)
    expect(out).toContain('version changes, 98 packages in 72 hunks:]')
    expect(summaryEntries(out).length).toBe(98)
  })

  it('keeps the first, last and middle entries copied from the real hunks', () => {
    const entries = summaryEntries(out)
    for (const must of [
      '@emnapi/runtime 1.11.1→1.11.3',
      '@img/colour +1.1.0',
      'ansi-regex 5.0.1→6.3.0',
      'puppeteer-core 23.11.1→25.8.0',
      'sharp 0.33.5→0.35.3',
      'tar-fs -3.1.3',
      'ws 8.21.0→8.21.3',
      'yauzl -2.10.0',
    ]) {
      expect(entries, must).toContain(must)
    }
  })

  it('counts the six hunks it could not summarize and still shows them', () => {
    expect(out).toContain('6 hunks not summarized')
    expect(out).toContain('-      "license": "MIT",')
    expect(out).toContain('+        "node": ">=20.9.0"')
    expect(out).toContain('[use `token-goat bash-output <id>` for full content]')
    expect(out).not.toContain('more hunk')
  })

  it('never cuts a summary line short', () => {
    expect(out).not.toContain('chars elided')
    for (const line of out.split('\n')) expect(line.length).toBeLessThanOrEqual(400)
  })

  it('leaves the same diff under a non-lockfile name on today\'s path', () => {
    const plain = filterText(RAW.replaceAll('package-lock.json', 'lock-copy.json'))
    expect(plain).not.toContain('version changes')
    expect(plain).toContain('68 more hunks')
  })
})

describe('package-lock.json diff summary fallbacks', () => {
  // HAND-DERIVED: a two-hunk lock diff; hunk 2 starts below its package key, so its version line has no key line in view.
  const header = 'diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n'
  const keyed = '@@ -10,7 +10,7 @@\n     "node_modules/left-pad": {\n-      "version": "1.0.0",\n+      "version": "1.1.0",\n       "resolved": "r",\n       "integrity": "i",\n       "dev": true,\n       "license": "MIT"\n'
  const keyless = '@@ -90,7 +90,7 @@\n       "resolved": "r",\n       "integrity": "i",\n-      "version": "2.0.0",\n+      "version": "2.1.0",\n       "dev": true,\n       "license": "MIT"\n     },\n'

  it('lists the keyed hunk and counts the keyless one without inventing a name', () => {
    const text = filterText(header + keyed + keyless)
    expect(summaryEntries(text)).toEqual(['left-pad 1.0.0→1.1.0'])
    expect(text).toContain('1 hunk not summarized')
    expect(text).toContain('+      "version": "2.1.0",')
  })

  it('falls back to today\'s output when no hunk names its package', () => {
    const text = filterText(header + keyless + keyless.replace('@@ -90,7 +90,7 @@', '@@ -190,7 +190,7 @@'))
    expect(text).not.toContain('version changes')
    expect(text).toContain('+      "version": "2.1.0",')
  })

  it('reads added and removed packages as +b / -a and ignores a half-changed one', () => {
    const hunks = [
      '@@ -1,3 +1,6 @@\n+    "node_modules/new-pkg": {\n+      "version": "3.0.0",\n+      "resolved": "r"\n+    },\n',
      '@@ -9,6 +12,0 @@\n-    "node_modules/@s/old-pkg": {\n-      "version": "4.0.0",\n-      "resolved": "r"\n-    },\n',
      '@@ -20,3 +20,3 @@\n     "node_modules/half": {\n-      "version": "1.0.0",\n       "resolved": "r"\n',
    ]
    const s = lockfileDiffSummary('diff --git a/package-lock.json b/package-lock.json', ['', ...hunks])
    expect(s?.lines[0]).toContain('2 packages in 2 hunks')
    expect(s?.lines[1]).toBe('  new-pkg +3.0.0, @s/old-pkg -4.0.0')
    expect(s?.rest).toEqual(['', hunks[2]])
  })
})
