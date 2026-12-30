/** Project notes follow a folder renamed or moved on the same disk. The folder's identity (device, file number, birth time) is stored with its notes; a new root with no notes takes over a file whose stored identity is this folder's and whose stored root is gone. Platforms: Windows and macOS keep a directory's identity across a rename, so the takeover applies; Linux applies it only where the filesystem reports a birth time, and a zero identity takes nothing over on any platform. Provenance: HAND-DERIVED from the rename and copy semantics of the filesystem, not from the matcher. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdNote } from '../src/text_commands.js'
import { findProject } from '../src/project.js'
import { loadDatedEntries, memoryPath, projectNotesFor } from '../src/project_memory.js'

let base: string
let spy: ReturnType<typeof vi.spyOn> | undefined

function makeProject(name: string): string {
  const dir = path.join(base, name)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}')
  return dir
}

function noteIn(dir: string, key: string, value: string): void {
  spy?.mockRestore()
  spy = vi.spyOn(process, 'cwd').mockReturnValue(dir)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  cmdNote('set', key, value, {})
  vi.mocked(process.stdout.write).mockRestore()
}

function hashOf(dir: string): string {
  const p = findProject(dir)
  if (p === null) throw new Error('no project')
  return p.hash
}

// A directory's birth time is not reported everywhere; where it is zero the takeover is refused by design, so the rows that expect a takeover skip there.
function identityReadable(dir: string): boolean {
  const st = fs.statSync(dir, { bigint: true })
  return st.ino !== 0n && st.dev !== 0n && st.birthtimeNs !== 0n
}

const readable = identityReadable(os.tmpdir())

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-move-')))
})

afterEach(() => {
  spy?.mockRestore()
  spy = undefined
  vi.restoreAllMocks()
  fs.rmSync(base, { recursive: true, force: true })
})

describe('project notes and a moved folder', () => {
  it.skipIf(!readable)('lists and shows at session start the notes set before the folder was renamed', () => {
    const a = makeProject('alpha')
    noteIn(a, 'finding', 'the cache lives in src/cache')
    const b = path.join(base, 'beta')
    fs.renameSync(a, b)
    const shown = projectNotesFor(b)
    expect(shown).toContain('the cache lives in src/cache')
    expect(Object.keys(loadDatedEntries(hashOf(b)))).toEqual(['finding'])
    expect(fs.existsSync(memoryPath(hashOf(b)))).toBe(true)
  })

  it('does not hand a copy of the project the original notes', () => {
    const a = makeProject('orig')
    noteIn(a, 'finding', 'only for the original')
    const c = path.join(base, 'copy')
    fs.cpSync(a, c, { recursive: true })
    expect(projectNotesFor(c)).toBeNull()
    expect(projectNotesFor(a)).toContain('only for the original')
  })

  it('does not hand a new folder at another path the notes of a deleted project', () => {
    const a = makeProject('gone')
    noteIn(a, 'finding', 'belongs to a deleted project')
    fs.rmSync(a, { recursive: true, force: true })
    const n = makeProject('fresh')
    expect(projectNotesFor(n)).toBeNull()
  })

  it.skipIf(!readable)('reads no other notes file when the folder already has notes', () => {
    const a = makeProject('one')
    noteIn(a, 'finding', 'first project note')
    const b = makeProject('two')
    noteIn(b, 'other', 'second project note')
    const moved = path.join(base, 'one-moved')
    fs.renameSync(a, moved)
    const c = path.join(base, 'two')
    expect(projectNotesFor(c)).toContain('second project note')
    expect(projectNotesFor(c)).not.toContain('first project note')
  })
})
