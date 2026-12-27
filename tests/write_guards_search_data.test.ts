import { describe, expect, it } from 'vitest'
import { findShellSafetyViolation } from '../src/write_guards.js'

// Provenance: HAND-DERIVED from the command grammars. The pattern argument of `token-goat grep`, `git grep`, `git log --grep=` and PowerShell `Select-String` is searched for, never run; the refused rows are the ways a command line still makes that text run (a wrapper that runs its arguments, a pager or alias option, a substitution, a later shell, a later command). The same command lines reach the hook from Claude Code's Bash tool and from Copilot CLI's bash and powershell tools, which call the one guard.
const PHRASE = 'git reset --hard'

const HOSTS: Array<[string, string[], string[]]> = [
  [
    'Claude Code Bash',
    [
      `token-goat grep "${PHRASE}" CLAUDE.md`,
      `token-goat grep '${PHRASE}' CLAUDE.md`,
      `git grep "${PHRASE}"`,
      `git grep -n '${PHRASE}' -- docs`,
      `git log --grep="${PHRASE}"`,
      `git log --oneline --grep '${PHRASE}'`,
      `timeout 10 git grep "${PHRASE}"`,
    ],
    [
      `token-goat compress sh -c "${PHRASE}"`,
      `token-goat compress bash -c '${PHRASE}'`,
      `token-goat grep "$(${PHRASE})" CLAUDE.md`,
      'token-goat grep "`git reset --hard`" CLAUDE.md',
      `git grep -O"${PHRASE}" x`,
      `git grep -O'${PHRASE}' x`,
      `git grep --open-files-in-pager="${PHRASE}" x`,
      `git grep --open-files-in-pager "${PHRASE}"`,
      `git -c alias.grep='!sh -c "${PHRASE}"' grep "${PHRASE}"`,
      `git -c "alias.x=!${PHRASE}" log --grep="${PHRASE}"`,
      `token-goat grep "${PHRASE}" CLAUDE.md | sh`,
      `git grep "${PHRASE}" | bash`,
      `git log --grep="${PHRASE}" | xargs sh -c`,
      `git grep "${PHRASE}"; ${PHRASE}`,
      `git grep "${PHRASE}" && ${PHRASE}`,
      `token-goat grep "x" f; bash -c "${PHRASE}"`,
    ],
  ],
  [
    'Copilot CLI bash',
    [`token-goat grep "${PHRASE}" CLAUDE.md`, `git grep "${PHRASE}"`, `git log --grep="${PHRASE}"`],
    [`token-goat compress sh -c "${PHRASE}"`, `git grep -O"${PHRASE}" x`, `git grep "${PHRASE}" | sh`, `git grep "${PHRASE}"; ${PHRASE}`],
  ],
  [
    'Copilot CLI powershell',
    [`Select-String "${PHRASE}" CLAUDE.md`, `Select-String -Pattern '${PHRASE}' -Path CLAUDE.md`, `sls "${PHRASE}" CLAUDE.md`, `token-goat grep "${PHRASE}" CLAUDE.md`],
    [
      `Select-String "$(${PHRASE})" CLAUDE.md`,
      'Select-String "`$(git reset --hard)" CLAUDE.md',
      `Select-String "${PHRASE}" CLAUDE.md | iex`,
      `Select-String "${PHRASE}" CLAUDE.md; ${PHRASE}`,
      `token-goat compress powershell -Command "${PHRASE}"`,
      `Select-String "${PHRASE}" CLAUDE.md | Invoke-Expression`,
    ],
  ],
]

it('has allowed and refused rows for every host', () => {
  expect(HOSTS.length).toBeGreaterThan(2)
  for (const [, allowed, refused] of HOSTS) {
    expect(allowed.length).toBeGreaterThan(0)
    expect(refused.length).toBeGreaterThan(0)
  }
})

describe.each(HOSTS)('%s: a search for a dangerous phrase', (_host, allowed, refused) => {
  for (const command of allowed) {
    it(`treats the pattern as data: ${command}`, () => {
      expect(findShellSafetyViolation(command)).toBeNull()
    })
  }
  for (const command of refused) {
    it(`stays refused when the line runs it: ${command}`, () => {
      expect(findShellSafetyViolation(command)?.rule).toBe('destructive-git-reset')
    })
  }
})
