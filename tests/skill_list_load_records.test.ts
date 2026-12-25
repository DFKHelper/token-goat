/** Case 4: listSkills(sessionId) walked only the session's own .meta outputs, so a skill this session loaded whose body another session had already stored (written as a .load record, no .meta of its own) was missing from its listing. Fixture provenance: HAND-DERIVED. The session ids and skill body are built in the test; the assertion reads the listing back and checks the skill appears for the loading session, not the record's shape. */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { listSkills, setSkillOutputsDirForTesting, storeOutput } from '../src/skill_cache.js'

const BODY = '# ledger skill\n\nShared body text used by both sessions for this check.\n'

describe('listSkills lists a skill a session loaded from another session body (Case 4)', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-list-'))
    setSkillOutputsDirForTesting(dir)
  })

  afterEach(() => {
    setSkillOutputsDirForTesting(null)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('includes the skill for the second session that loaded an identical body', async () => {
    await storeOutput('sessionAAAA0001', 'ledgerskill', BODY)
    await storeOutput('sessionBBBB0002', 'ledgerskill', BODY)

    const forFirst = await listSkills('sessionAAAA0001')
    expect(forFirst.map((s) => s.name)).toContain('ledgerskill')

    const forSecond = await listSkills('sessionBBBB0002')
    expect(forSecond.map((s) => s.name)).toContain('ledgerskill')
  })
})
