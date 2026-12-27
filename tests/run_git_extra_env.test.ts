/** runGit's extra environment is merged over the inherited one, never replaces it. */
// Provenance: FORMAT-DERIVED. `git var GIT_AUTHOR_IDENT` prints the identity git builds from GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL, per `git help var`; the expected text is written by hand.
import { describe, expect, it } from 'vitest'

import { runGit } from '../src/util.js'

describe('runGit extra environment', () => {
  it('passes a variable to the git child', () => {
    const res = runGit(['var', 'GIT_AUTHOR_IDENT'], { timeoutMs: 15_000, env: { GIT_AUTHOR_NAME: 'zz probe', GIT_AUTHOR_EMAIL: 'zz@example.invalid' } })
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('zz probe <zz@example.invalid>')
  })

  it('keeps the inherited environment, so git still finds its own tools', () => {
    const res = runGit(['--version'], { timeoutMs: 15_000, env: { GIT_NO_LAZY_FETCH: '1' } })
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toMatch(/^git version /)
  })
})
