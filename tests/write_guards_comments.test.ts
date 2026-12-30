import { describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { findShellSafetyViolation } from '../src/write_guards.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Provenance: HAND-DERIVED from POSIX 2.3 token recognition: a `#` that begins a word starts a comment that runs to the newline, so a quote mark inside it opens nothing; `a#b`, `$#`, `${#x}`, `${x#y}`, an escaped `#` and a `#` inside quotes are not comments.
const RESET = 'git reset --hard'

const REFUSED: Array<[string, string]> = [
  ['a quote in a comment that would swallow the next line', `echo start # don't stop\n${RESET}`],
  ['a double quote in a comment', `echo start # say "hi\n${RESET}`],
  ['a backtick in a comment', `echo start # a \`tick\n${RESET}`],
  ['a comment after a separator', `echo start; # don't stop\n${RESET}`],
  ['a git commit with a quote in a comment', `git commit -m ok # don't\n${RESET}`],
  ['a hash inside a word does not hide a quote', `echo a#b "x\n${RESET}\n"; ${RESET}`],
  ['a reset on the same line as a comment-free echo', `echo start; ${RESET}`],
  ['a clean whose dry-run flag is only in a comment', 'git clean -fdx # --dry-run'],
  ['a clean whose short dry-run flag is only in a comment', 'git clean -fdx # -n'],
]

const ALLOWED: Array<[string, string]> = [
  ['a word with a hash inside', 'echo a#b'],
  ['a hash inside quotes', 'echo "# x"'],
  ['a commit message with an issue number', 'git commit -m "fix #12"'],
  ['an echo whose quote is closed before the comment', `echo "a" # don't\necho ok`],
  ['a hash-length expansion', 'echo ${#x}'],
  ['a clean that is a dry run past a path with a hash inside', 'git clean -fdx a#b -n'],
  ['a plain reset whose comment names the hard flag', 'git reset # --hard'],
]

describe('a quote inside a # comment', () => {
  it.each(REFUSED)('refuses %s', (_name, command) => {
    expect(findShellSafetyViolation(command)).not.toBeNull()
  })

  it.each(ALLOWED)('passes %s', (_name, command) => {
    expect(findShellSafetyViolation(command)).toBeNull()
  })

  it('refuses the hole through the Claude Code hook entry', async () => {
    const result = await preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command: `echo start # don't stop\n${RESET}` } }))
    expect(JSON.stringify(result)).toMatch(/deny|block|refus/i)
  })
})
