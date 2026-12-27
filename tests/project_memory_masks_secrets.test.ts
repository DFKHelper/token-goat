import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { buildInjection, clearAll, loadDatedEntries, loadEntries, setEntry } from '../src/project_memory.js'

// HAND-DERIVED: a GitHub-style token is the prefix plus 36 alphanumerics, built at run time so no secret sits in the source.
const secret = (): string => 'ghp_' + randomBytes(27).toString('base64').replace(/[^A-Za-z0-9]/g, 'a').slice(0, 36).padEnd(36, 'b')

describe('project notes mask secrets', () => {
  it('stores and prints none of a secret in the value, cue, evidence or verdict fields', () => {
    const hash = 'pm' + randomBytes(6).toString('hex')
    const s = secret()
    try {
      setEntry(hash, 'k', `deploy token ${s}`, undefined, { cue: `cue ${s}`, evidence: `ev ${s}`, verdict: 'helped' })
      const dated = loadDatedEntries(hash)['k']!
      expect(JSON.stringify(dated)).not.toContain(s)
      expect(loadEntries(hash)['k']).not.toContain(s)
      expect(buildInjection(hash) ?? '').not.toContain(s)
      expect(buildInjection(hash) ?? '').toContain('deploy token')
    } finally {
      clearAll(hash)
    }
  })

  it('returns an ordinary note byte for byte', () => {
    const hash = 'pm' + randomBytes(6).toString('hex')
    try {
      setEntry(hash, 'plain', 'run npm test before pushing', undefined, { cue: 'a push', evidence: 'ci log 12' })
      const note = loadDatedEntries(hash)['plain']!
      expect(note.value).toBe('run npm test before pushing')
      expect(note.cue).toBe('a push')
      expect(note.evidence).toBe('ci log 12')
    } finally {
      clearAll(hash)
    }
  })
})
