// assertWalkableRoot when the home folder is reached through a link or junction.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { assertWalkableRoot } from '../src/walk_index.js'

const saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
const made: string[] = []

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

// HAND-DERIVED: a real folder and a link to it; the process's home is spelled as the link.
function linkedHome(): { real: string; link: string } {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-walk-home-')))
  made.push(base)
  const real = path.join(base, 'real-home')
  const link = path.join(base, 'link-home')
  fs.mkdirSync(real)
  fs.symlinkSync(real, link, 'junction')
  process.env['HOME'] = link
  process.env['USERPROFILE'] = link
  return { real, link }
}

describe('assertWalkableRoot with a home reached through a link', () => {
  it('refuses the real folder the home link points at', () => {
    const { real } = linkedHome()
    expect(os.homedir()).not.toBe(real)
    expect(() => assertWalkableRoot(real)).toThrow(/home directory/)
  })

  it('refuses the link spelling too', () => {
    const { link } = linkedHome()
    expect(() => assertWalkableRoot(link)).toThrow(/home directory/)
  })

  it('refuses an ancestor of the real folder', () => {
    const { real } = linkedHome()
    expect(() => assertWalkableRoot(path.dirname(real))).toThrow(/contains the home directory/)
  })

  it('still allows a folder inside the home', () => {
    const { real } = linkedHome()
    const inside = path.join(real, 'project')
    fs.mkdirSync(inside)
    expect(() => assertWalkableRoot(inside)).not.toThrow()
  })
})
