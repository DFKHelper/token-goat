/** `replace` and `insert-section` read a file, build the new text, then write it. When the file was renamed or deleted in between, the second look at it failed and the command took that for "unchanged" and wrote the whole file again at the old place: a second copy, with the renamed one left behind. They now stop with an error that says the file was moved or deleted and that nothing was applied. Platforms: renames of a file and of its folder behave the same on Windows, macOS and Linux, because the child's working folder is the scratch root and holds no handle inside the renamed folder. */
import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { BUNDLE, bundleTg, makeBundleProject, type BundleProject } from './helpers/bundle.js'

let proj: BundleProject
const children: ChildProcess[] = []

beforeEach(() => {
  proj = makeBundleProject('tg-moved-write-')
})

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.pid !== undefined) c.kill()
  fs.rmSync(proj.root, { recursive: true, force: true })
})

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

// PROVENANCE: HAND-DERIVED. A two-section markdown file; the heading `## Alpha` is the one insert-section is told to follow.
const DOC = '# Title\n\n## Alpha\n\nalpha body\n\n## Beta\n\nbeta body\n'

type Verb = 'replace' | 'insert-section'

function commandFor(verb: Verb, file: string): string[] {
  return verb === 'replace'
    ? ['replace', file, '--old-b64', b64('alpha body'), '--new-b64', b64('changed body')]
    : ['insert-section', file, '--after', 'Alpha', '--content-b64', b64('inserted line\n')]
}

/** Runs `verb` in a child whose read-to-write window is held open, lets `disturb` run inside it, then closes the window and returns the exit code and stderr. */
async function runWithWindow(verb: Verb, file: string, disturb: () => void): Promise<{ code: number | null; stderr: string }> {
  const sentinel = path.join(proj.root, 'window-closed')
  const child = spawn(process.execPath, [BUNDLE, ...commandFor(verb, file)], {
    cwd: proj.root,
    env: { ...proj.env, TOKEN_GOAT_TEST_REPLACE_DELAY_MS: '30000', TOKEN_GOAT_TEST_REPLACE_DELAY_UNTIL: sentinel },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let stderr = ''
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', resolve)
  })
  const ready = new Promise<boolean>((resolve) => {
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
      if (stderr.includes('TOKEN_GOAT_TEST_REPLACE_DELAY_READY')) resolve(true)
    })
    void exited.then(() => resolve(false))
  })
  child.stdout.on('data', () => undefined)
  expect(await ready, `${verb} never opened its write window; stderr: ${stderr}`).toBe(true)
  disturb()
  fs.writeFileSync(sentinel, '')
  const code = await exited
  return { code, stderr }
}

describe.each<Verb>(['replace', 'insert-section'])('%s when the file moves before the write', (verb) => {
  it('does not write the file again at the old place after a rename of the file', async () => {
    const file = path.join(proj.project, 'doc.md')
    const moved = path.join(proj.project, 'moved.md')
    fs.writeFileSync(file, DOC)
    const r = await runWithWindow(verb, file, () => fs.renameSync(file, moved))
    expect(r.code, r.stderr).toBe(1)
    expect(r.stderr).toContain('moved or deleted')
    expect(r.stderr).toContain('NOT applied')
    expect(fs.existsSync(file), 'a second copy was made at the old place').toBe(false)
    expect(fs.readFileSync(moved, 'utf8'), 'the renamed file was touched').toBe(DOC)
  })

  it('does not write the file again at the old place after a rename of its folder', async () => {
    const dir = path.join(proj.project, 'sub')
    const movedDir = path.join(proj.project, 'sub-renamed')
    fs.mkdirSync(dir)
    const file = path.join(dir, 'doc.md')
    fs.writeFileSync(file, DOC)
    const r = await runWithWindow(verb, file, () => fs.renameSync(dir, movedDir))
    expect(r.code, r.stderr).toBe(1)
    expect(r.stderr).toContain('moved or deleted')
    expect(fs.existsSync(dir), 'the old folder was created again').toBe(false)
    expect(fs.readFileSync(path.join(movedDir, 'doc.md'), 'utf8')).toBe(DOC)
  })

  it('does not bring back a file deleted before the write', async () => {
    const file = path.join(proj.project, 'doc.md')
    fs.writeFileSync(file, DOC)
    const r = await runWithWindow(verb, file, () => fs.rmSync(file))
    expect(r.code, r.stderr).toBe(1)
    expect(r.stderr).toContain('moved or deleted')
    expect(fs.existsSync(file), 'the deleted file was written again').toBe(false)
  })

  it('still writes a file that stayed in place', () => {
    const file = path.join(proj.project, 'doc.md')
    fs.writeFileSync(file, DOC)
    const r = bundleTg(proj.root, proj.env, commandFor(verb, file))
    expect(r.status, r.stderr).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toContain(verb === 'replace' ? 'changed body' : 'inserted line')
  })
})

describe('a command meant to create a file', () => {
  it('write-file still creates a new file', () => {
    const file = path.join(proj.project, 'fresh.txt')
    const r = bundleTg(proj.root, proj.env, ['write-file', file, '--b64', b64('hello\n')])
    expect(r.status, r.stderr).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe('hello\n')
  })
})
