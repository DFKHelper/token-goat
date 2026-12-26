/** Case 4: getCompactAnySessionSync returned the first compact in readdir order, so a skill compacted in two sessions could be served the older compact. Fixture provenance: HAND-DERIVED. The two session ids and their mtimes are built here (the older one backdated by an hour); the test asserts the contract "newest compact wins", not the matcher's output. Session ids are alphabetical so the older file is the first entry readdir returns on Windows; readdir order is not pinned on other hosts. */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { getCompactAnySessionSync, setSkillOutputsDirForTesting, storeCompact } from '../src/skill_cache.js'

describe('getCompactAnySessionSync returns the newest compact (Case 4)', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-newest-'))
    setSkillOutputsDirForTesting(dir)
  })

  afterEach(() => {
    setSkillOutputsDirForTesting(null)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('serves the compact stored most recently when two sessions compacted the same skill', async () => {
    await storeCompact('aaaaSession0001', 'newestskill', 'OLDER compact body')
    await storeCompact('bbbbSession0002', 'newestskill', 'NEWER compact body')

    const older = fs.readdirSync(dir).find((name) => name.startsWith('aaaaSession0001@'))
    expect(older).toBeDefined()
    const past = new Date(Date.now() - 60 * 60 * 1000)
    fs.utimesSync(path.join(dir, older!), past, past)

    expect(getCompactAnySessionSync('newestskill')).toContain('NEWER compact body')
  })
})
