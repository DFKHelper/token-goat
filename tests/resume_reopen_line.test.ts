// The resume packet names the files the session last read, newest first, in one `token-goat read` line. Provenance: HAND-DERIVED. Each state is written through importSessionState, recordFileLineRange and saveSessionState with explicit read stamps (no clock). The files are real files of this repository, so each spec is checked against a file that exists, and the reopen forms follow `token-goat read --help` (`file::symbol`, `file@START-END`, a bare path).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache, saveConfig } from '../src/config.js'
import { defaultConfig } from '../src/config_defaults.js'
import { tokenGoatHome } from '../src/disk_cache.js'
import { resolvedOrSelf } from '../src/path_containment.js'
import { buildResumePacket } from '../src/resume.js'
import { importSessionState, recordFileLineRange, type FileEntry, type SerializedSession } from '../src/session.js'
import { AGENT_SALT_SEPARATOR, saveSessionState, sessionFileStem, SESSIONS_SUBDIR } from '../src/session_store.js'

const SID = 'reopen-line-parent'
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url))
const keys: string[] = []

function repoFile(rel: string): string {
  return path.join(SRC_DIR, rel.replace(/^src\//, ''))
}

function entry(file: string, lastReadAt: number, extra: Partial<FileEntry> = {}): FileEntry {
  return { path: file, readCount: 1, sizeBytes: 10, wasEdited: false, lastReadAt, ...extra }
}

function save(key: string, files: SerializedSession['files'], ranges: Array<[string, number, number]> = []): void {
  importSessionState({ files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  for (const [file, start, end] of ranges) recordFileLineRange(file, start, end)
  saveSessionState(key)
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  keys.push(key)
}

const CWD_AT_START = process.cwd()
const REPO_ROOT = path.resolve(SRC_DIR, '..')

/** The path a `token-goat read` run from `cwd` takes for `file`: relative, with forward slashes, both sides link-resolved as the packet resolves them. */
function shownFrom(cwd: string, file: string): string {
  // No relative form across drives: show the file as recorded, as pathFromSessionCwd does.
  const rel = path.relative(resolvedOrSelf(cwd), resolvedOrSelf(file))
  return (path.isAbsolute(rel) ? file : rel).replace(/\\/g, '/')
}

/** The contents of each quoted path the reopen line prints, resolved from `cwd` as the shell resolves them. */
function readPrinted(line: string, cwd: string): string[] {
  return [...line.matchAll(/"([^"]+)"/g)].map((m) => fs.readFileSync(path.resolve(cwd, m[1] ?? ''), 'utf8'))
}

function reopenLine(packet: string | null): string {
  return (packet ?? '').split('\n').find((l) => l.startsWith('You last looked at ')) ?? ''
}

afterEach(() => {
  process.chdir(CWD_AT_START)
  for (const k of keys.splice(0)) fs.rmSync(path.join(tokenGoatHome(), SESSIONS_SUBDIR, sessionFileStem(k) + '.json'), { force: true })
  vi.restoreAllMocks()
})

describe('buildResumePacket reopen line', () => {
  it('names the 12 newest files read, newest first, and leaves out the older ones', async () => {
    const names = fs.readdirSync(SRC_DIR).filter((n) => n.endsWith('.ts')).sort().slice(0, 20)
    save(SID, names.map((n, i) => entry(repoFile(`src/${n}`), 1000 + i)))
    const newest = names.slice(8).reverse()
    expect(reopenLine(await buildResumePacket(SID))).toBe(`You last looked at 12 files. Reopen what you need in one call: token-goat read ${newest.map((n) => `"src/${n}"`).join(' ')}`)
  })

  it('leaves out an edited file, which the edited list names instead', async () => {
    save(SID, [entry(repoFile('src/resume.ts'), 5000, { wasEdited: true, lastEditedAt: 5000 }), entry(repoFile('src/paths.ts'), 3000)])
    const packet = await buildResumePacket(SID)
    expect(packet).toContain('## Edited files')
    expect(reopenLine(packet)).toBe('You last looked at 1 file. Reopen what you need in one call: token-goat read "src/paths.ts"')
  })

  it('names a file by its newest symbol read, or by its newest line range', async () => {
    save(
      SID,
      [{ ...entry(repoFile('src/resume.ts'), 1000), symbols_read: ['alpha', 'buildResumePacket'] }, entry(repoFile('src/paths.ts'), 2000)],
      [[repoFile('src/paths.ts'), 10, 20]],
    )
    expect(reopenLine(await buildResumePacket(SID))).toBe('You last looked at 2 files. Reopen what you need in one call: token-goat read "src/paths.ts@10-20" "src/resume.ts::buildResumePacket"')
  })

  it('quotes a path with a space and leaves out a file that no longer exists', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg reopen '))
    try {
      const spaced = path.join(dir, 'spaced file.ts')
      fs.writeFileSync(spaced, 'export const x = 1\n')
      save(SID, [entry(spaced, 2000), entry(repoFile('src/__gone_reopen_line.ts'), 3000)])
      const line = reopenLine(await buildResumePacket(SID))
      expect(line).toBe(`You last looked at 1 file. Reopen what you need in one call: token-goat read "${shownFrom(process.cwd(), spaced)}"`)
      expect(readPrinted(line, process.cwd())).toEqual(['export const x = 1\n'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves out a file the host Read rules deny, and names the others', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reopen-deny-'))
    try {
      const denied = path.join(dir, 'private.md')
      const open = path.join(dir, 'open.md')
      fs.mkdirSync(path.join(dir, '.claude'))
      fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(./private.md)'] } }))
      fs.writeFileSync(denied, '# private\n')
      fs.writeFileSync(open, '# open\n')
      process.chdir(dir)
      save(SID, [entry(denied, 3000), entry(open, 2000)])
      const line = reopenLine(await buildResumePacket(SID))
      expect(line).toBe(`You last looked at 1 file. Reopen what you need in one call: token-goat read "${shownFrom(process.cwd(), open)}"`)
    } finally {
      process.chdir(CWD_AT_START)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves out a file whose name would print as a token-goat marker, and names the others', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reopen-marker-'))
    try {
      const marked = path.join(dir, '[tg] plan.md')
      const open = path.join(dir, 'open.md')
      fs.writeFileSync(marked, '# plan\n')
      fs.writeFileSync(open, '# open\n')
      process.chdir(dir)
      save(SID, [entry(marked, 3000), entry(open, 2000)])
      const line = reopenLine(await buildResumePacket(SID))
      expect(line).toBe(`You last looked at 1 file. Reopen what you need in one call: token-goat read "${shownFrom(process.cwd(), open)}"`)
    } finally {
      process.chdir(CWD_AT_START)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('gives no reopen heading when no file the session read still exists', async () => {
    save(SID, [entry(repoFile('src/__gone_only.ts'), 1000)])
    const packet = await buildResumePacket(SID)
    expect(packet ?? '').not.toContain('## Last files read')
    expect(reopenLine(packet)).toBe('')
  })

  it.each([
    ['the repo root', REPO_ROOT, 'src/paths.ts'],
    ['a subfolder of the repo', SRC_DIR, 'paths.ts'],
  ])('names a repo file relative to %s, and the printed command reads it from there', async (_label, cwd, shown) => {
    process.chdir(cwd)
    save(SID, [entry(repoFile('src/paths.ts'), 2000)])
    const line = reopenLine(await buildResumePacket(SID))
    expect(line).toBe(`You last looked at 1 file. Reopen what you need in one call: token-goat read "${shown}"`)
    expect(readPrinted(line, cwd)).toEqual([fs.readFileSync(repoFile('src/paths.ts'), 'utf8')])
  })

  it('names a file from a cwd outside any repo relative to that cwd, and the printed command reads it there', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reopen-outside-'))
    try {
      const big = path.join(dir, 'notes', 'big.md')
      const sub = path.join(dir, 'wb1d-dogfood')
      fs.mkdirSync(path.dirname(big))
      fs.mkdirSync(sub)
      fs.writeFileSync(big, '# big\n')
      process.chdir(sub)
      save(SID, [entry(big, 2000)])
      const line = reopenLine(await buildResumePacket(SID))
      expect(line).toBe('You last looked at 1 file. Reopen what you need in one call: token-goat read "../notes/big.md"')
      expect(readPrinted(line, sub)).toEqual(['# big\n'])
    } finally {
      process.chdir(CWD_AT_START)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('names a file recorded through a link from a cwd given by its real path, relative to that cwd', async () => {
    // macOS: the working directory is /private/var/... while the file is recorded as /var/... (a link to it).
    const real = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reopen-real-')))
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reopen-base-'))
    const viaLink = path.join(base, 'via-link')
    fs.mkdirSync(path.join(real, 'notes'))
    fs.mkdirSync(path.join(real, 'wb'))
    fs.writeFileSync(path.join(real, 'notes', 'big.md'), '# big\n')
    fs.symlinkSync(real, viaLink, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      process.chdir(path.join(real, 'wb'))
      save(SID, [entry(path.join(viaLink, 'notes', 'big.md'), 2000)])
      const line = reopenLine(await buildResumePacket(SID))
      expect(line).toBe('You last looked at 1 file. Reopen what you need in one call: token-goat read "../notes/big.md"')
      expect(readPrinted(line, path.join(real, 'wb'))).toEqual(['# big\n'])
    } finally {
      process.chdir(CWD_AT_START)
      if (process.platform === 'win32') fs.rmdirSync(viaLink)
      else fs.unlinkSync(viaLink)
      fs.rmSync(base, { recursive: true, force: true })
      fs.rmSync(real, { recursive: true, force: true })
    }
  })

  it('names a repo file from a cwd outside the repo with a path that resolves from that cwd', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reopen-far-'))
    try {
      process.chdir(dir)
      save(SID, [entry(repoFile('src/paths.ts'), 2000)])
      const line = reopenLine(await buildResumePacket(SID))
      expect(line).toBe(`You last looked at 1 file. Reopen what you need in one call: token-goat read "${shownFrom(dir, repoFile('src/paths.ts'))}"`)
      expect(readPrinted(line, dir)).toEqual([fs.readFileSync(repoFile('src/paths.ts'), 'utf8')])
    } finally {
      process.chdir(CWD_AT_START)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a subagent's packet names its own files, not its parent's", async () => {
    save(SID, [entry(repoFile('src/paths.ts'), 3000)])
    save(`${SID}${AGENT_SALT_SEPARATOR}a1`, [entry(repoFile('src/resume.ts'), 1000)])
    expect(reopenLine(await buildResumePacket(`${SID}${AGENT_SALT_SEPARATOR}a1`))).toBe('You last looked at 1 file. Reopen what you need in one call: token-goat read "src/resume.ts"')
  })

  it('stops before the command passes 1,200 characters, newest first', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reopen-cap-'))
    try {
      const files = Array.from({ length: 12 }, (_, i) => path.join(dir, `${'n'.repeat(150)}${i}.ts`))
      for (const f of files) fs.writeFileSync(f, '')
      save(SID, files.map((f, i) => entry(f, 1000 + i)))
      const line = reopenLine(await buildResumePacket(SID))
      const specs = line.slice(line.indexOf('token-goat read ') + 'token-goat read '.length)
      expect(specs.length).toBeGreaterThan(0)
      expect(specs.length).toBeLessThanOrEqual(1200)
      expect(specs.startsWith(`"${shownFrom(process.cwd(), files[11] ?? '')}"`)).toBe(true)
      expect(specs).not.toContain(shownFrom(process.cwd(), files[0] ?? ''))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lists a file with no read time (0) after the dated ones', async () => {
    save(SID, [entry(repoFile('src/paths.ts'), 0), entry(repoFile('src/resume.ts'), 1000)])
    expect(reopenLine(await buildResumePacket(SID))).toBe('You last looked at 2 files. Reopen what you need in one call: token-goat read "src/resume.ts" "src/paths.ts"')
  })

  it('leaves out every edited file, not only the ten the edited list shows', async () => {
    // The oldest edit is the one the edited list cannot show: a subagent edited it, and the session only read it.
    const edited = fs.readdirSync(SRC_DIR).filter((n) => n.endsWith('.ts')).sort().slice(0, 11)
    save(`${SID}${AGENT_SALT_SEPARATOR}a1`, edited.map((n, i) => entry(repoFile(`src/${n}`), 0, { wasEdited: true, lastEditedAt: 1000 + i })))
    save(SID, [entry(repoFile(`src/${edited[0]}`), 500), entry(repoFile('src/paths.ts'), 300)])
    const packet = await buildResumePacket(SID)
    expect(packet).toContain(edited[10])
    expect(packet).toContain('## Edited files')
    expect(reopenLine(packet)).toBe('You last looked at 1 file. Reopen what you need in one call: token-goat read "src/paths.ts"')
  })
})

// Synthetic identifiers: the random-looking symbol is built for this test, not copied from any real source.
const RANDOM_SYMBOL = 'Ab3xYz9Qr7Lm2Pk8Vw1Nd4Ts'
const SHAPED_SYMBOL = 'AKIAQ7XW3PLM9ZTR2NVD'

function setStrictForReopen(strict: boolean): void {
  const cfg = defaultConfig()
  cfg.redaction.strict = strict
  saveConfig(cfg)
  invalidateConfigCache()
}

describe('buildResumePacket reopen line: a symbol that the redactor changes is left out', () => {
  afterEach(() => {
    setStrictForReopen(false)
  })

  const savedWithSymbol = (symbol: string): void => {
    save(SID, [
      { ...entry(repoFile('src/resume.ts'), 2000), symbols_read: [symbol] },
      { ...entry(repoFile('src/paths.ts'), 1000), symbols_read: ['buildResumePacket'] },
    ])
  }

  it('under strict, a random-looking symbol drops its file and an ordinary symbol is kept', async () => {
    setStrictForReopen(true)
    savedWithSymbol(RANDOM_SYMBOL)
    const line = reopenLine(await buildResumePacket(SID))
    expect(line).not.toContain('resume.ts')
    expect(line).toContain('"src/paths.ts::buildResumePacket"')
  })

  it('under strict off, the same random-looking symbol is kept as stored', async () => {
    setStrictForReopen(false)
    savedWithSymbol(RANDOM_SYMBOL)
    expect(reopenLine(await buildResumePacket(SID))).toContain(`src/resume.ts::${RANDOM_SYMBOL}`)
  })

  it.each([true, false])('a known secret shape as a symbol drops its file (strict %s)', async (strict) => {
    setStrictForReopen(strict)
    savedWithSymbol(SHAPED_SYMBOL)
    const line = reopenLine(await buildResumePacket(SID))
    expect(line).not.toContain('resume.ts')
    expect(line).not.toContain(SHAPED_SYMBOL)
  })
})
