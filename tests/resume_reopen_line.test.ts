// The resume packet names the files the session last read, newest first, in one `token-goat read` line. Provenance: HAND-DERIVED. Each state is written through importSessionState, recordFileLineRange and saveSessionState with explicit read stamps (no clock). The files are real files of this repository, so each spec is checked against a file that exists, and the reopen forms follow `token-goat read --help` (`file::symbol`, `file@START-END`, a bare path).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { tokenGoatHome } from '../src/disk_cache.js'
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

function reopenLine(packet: string | null): string {
  return (packet ?? '').split('\n').find((l) => l.startsWith('You last looked at ')) ?? ''
}

afterEach(() => {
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
      expect(reopenLine(await buildResumePacket(SID))).toBe(`You last looked at 1 file. Reopen what you need in one call: token-goat read "${spaced}"`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('gives no reopen heading when no file the session read still exists', async () => {
    save(SID, [entry(repoFile('src/__gone_only.ts'), 1000)])
    const packet = await buildResumePacket(SID)
    expect(packet ?? '').not.toContain('## Last files read')
    expect(reopenLine(packet)).toBe('')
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
      expect(specs.startsWith(`"${files[11] ?? ''}"`)).toBe(true)
      expect(specs).not.toContain(files[0] ?? '')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lists a file with no read time (0) after the dated ones', async () => {
    save(SID, [entry(repoFile('src/paths.ts'), 0), entry(repoFile('src/resume.ts'), 1000)])
    expect(reopenLine(await buildResumePacket(SID))).toBe('You last looked at 2 files. Reopen what you need in one call: token-goat read "src/resume.ts" "src/paths.ts"')
  })
})
