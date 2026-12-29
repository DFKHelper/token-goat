import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildManifest } from '../src/manifest.js'
import { clearModuleCaches } from '../src/reset.js'
import { importSessionState, recordFileRead } from '../src/session.js'
import { saveSessionState } from '../src/session_store.js'

// Provenance: HAND-DERIVED. `.cache` and `dist` are entries of NOISE_SEGMENTS in src/compact.ts; the rows state which of two read files a manifest lists, judged only on the part below the project root.
let scratch: string
let seq = 0

beforeEach(() => {
  clearModuleCaches()
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-manifest-noise-')))
})

afterEach(() => {
  clearModuleCaches()
  fs.rmSync(scratch, { recursive: true, force: true })
})

/** A project at `root` with a marker and the two source files, and a session that read each file by the spelling given. */
function projectAndSession(root: string, spelled: string): string {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(root, 'package.json'), '{}')
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(root, 'dist', 'out.ts'), 'export const o = 1\n')
  seq += 1
  const sid = `noise-below-root-${seq}`
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  recordFileRead(path.join(spelled, 'src', 'a.ts'))
  recordFileRead(path.join(spelled, 'dist', 'out.ts'))
  saveSessionState(sid)
  return sid
}

describe('the manifest judges noise below the project root', () => {
  it('lists src/a.ts and not dist/out.ts for a project under a .cache folder', () => {
    const root = path.join(scratch, '.cache', 'proj')
    const sid = projectAndSession(root, root)
    const manifest = buildManifest(sid, root)
    expect(manifest).toContain('a.ts')
    expect(manifest).not.toContain('out.ts')
  })

  it('does the same when the files are spelled through a link under a .cache folder', () => {
    const root = path.join(scratch, 'proj')
    const sid = projectAndSession(root, root)
    fs.mkdirSync(path.join(scratch, '.cache'))
    const link = path.join(scratch, '.cache', 'lnk')
    fs.symlinkSync(root, link, 'junction')
    // Re-record under the link spelling only.
    importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    recordFileRead(path.join(link, 'src', 'a.ts'))
    recordFileRead(path.join(link, 'dist', 'out.ts'))
    saveSessionState(sid)
    const manifest = buildManifest(sid, root)
    expect(manifest).toContain('a.ts')
    expect(manifest).not.toContain('out.ts')
  })

  it('keeps the whole-path rule for a file outside the project', () => {
    const root = path.join(scratch, 'proj')
    const sid = projectAndSession(root, root)
    const outside = path.join(scratch, '.cache', 'other', 'z.ts')
    fs.mkdirSync(path.dirname(outside), { recursive: true })
    fs.writeFileSync(outside, 'export const z = 1\n')
    importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    recordFileRead(path.join(root, 'src', 'a.ts'))
    recordFileRead(outside)
    saveSessionState(sid)
    const manifest = buildManifest(sid, root)
    expect(manifest).toContain('a.ts')
    expect(manifest).not.toContain('z.ts')
  })

  it('keeps the whole-path rule when the project root cannot be found', () => {
    const lone = path.join(scratch, '.cache', 'bare')
    fs.mkdirSync(lone, { recursive: true })
    fs.writeFileSync(path.join(lone, 'x.ts'), 'export const x = 1\n')
    seq += 1
    const sid = `noise-below-root-${seq}`
    importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    recordFileRead(path.join(lone, 'x.ts'))
    saveSessionState(sid)
    expect(buildManifest(sid, lone)).not.toContain('x.ts')
  })
})
