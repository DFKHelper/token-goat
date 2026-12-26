import { describe, expect, it } from 'vitest'
import { findCommitMessageViolation } from '../src/write_guards.js'

// Provenance: HAND-DERIVED: spellings are the shell forms the brief names; git-commit(1) was not read this run.
const TRAILER = 'Co-Authored-By: claude-sonnet-4 <noreply@example.invalid>'
const PERSON = 'Co-Authored-By: Jane Doe <jane@example.invalid>'

describe('a model name on a commit trailer, in every message-option shape', () => {
  const refused: Array<[string, string]> = [
    ['-am with the trailer in one message', `git commit -am "feat: x\n\n${TRAILER}"`],
    ['-m glued to its quote', `git commit -m"feat: x\n\n${TRAILER}"`],
    ['--message= with the trailer', `git commit --message="feat: x\n\n${TRAILER}"`],
    ['-sm with the trailer in one message', `git commit -sm "feat: x\n\n${TRAILER}"`],
    ['two -m, the trailer in the second', `git commit -m "feat: x" -m "fix" -m "${TRAILER}"`],
    ['-F - with a quoted heredoc', `git commit -F - <<'EOF'\nfeat: x\n\n${TRAILER}\nEOF\n`],
    ['-F - with an unquoted heredoc', `git commit -F - <<EOF\nfeat: x\n\n${TRAILER}\nEOF\n`],
    ['-m with a $(cat <<EOF) message', `git commit -m "$(cat <<'EOF'\nfeat: x\n\n${TRAILER}\nEOF\n)"`],
  ]
  for (const [shape, command] of refused) {
    it(`refuses ${shape} without a retry pass`, () => {
      expect(findCommitMessageViolation(command)).toMatchObject({ rule: 'model-name-in-commit', token: 'claude-sonnet-4' })
      expect(findCommitMessageViolation(command)?.retryPasses).toBeUndefined()
    })
  }

  it('refuses a model name in prose under -am, and a retry of that text passes', () => {
    expect(findCommitMessageViolation('git commit -am "feat: support gpt-4o"')).toMatchObject({ retryPasses: true })
  })

  it('allows a person-name co-author trailer in every shape', () => {
    expect(findCommitMessageViolation(`git commit -am "feat: x\n\n${PERSON}"`)).toBeNull()
    expect(findCommitMessageViolation(`git commit -sm "feat: x\n\n${PERSON}"`)).toBeNull()
    expect(findCommitMessageViolation(`git commit -F - <<'EOF'\nfeat: x\n\n${PERSON}\nEOF\n`)).toBeNull()
  })

  it('reads a heredoc body only up to its delimiter, not the shell lines after it', () => {
    expect(findCommitMessageViolation("git commit -F - <<'EOF'\nfeat: x\nEOF\ngit push origin claude-sonnet-4")).toBeNull()
  })
})

describe('a -m of another command after the git commit is not its message', () => {
  // HAND-DERIVED: shell forms the brief names; each git commit is judged on its own simple command.
  const allowed: Array<[string, string]> = [
    ['an llm -m after &&', 'git commit -m "x" && llm -m gpt-4o hi'],
    ['a tee -m after a pipe', 'git commit -m "x" | tee -m gpt-4o'],
    ['an echo --trailer after ;', 'git commit -m "x"; echo --trailer gpt-4o'],
  ]
  for (const [shape, command] of allowed) {
    it(`allows ${shape}`, () => {
      expect(findCommitMessageViolation(command)).toBeNull()
    })
  }

  const refused: Array<[string, string]> = [
    ['a second -m in the same commit', 'git commit -m "x" -m "gpt-4o"'],
    ['-am with a model in prose', 'git commit -am "fix gpt-4o"'],
    ['--message= with a model in prose', 'git commit --message="gpt-4o"'],
    ['a quoted message holding &&', 'git commit -m "x && gpt-4o"'],
    ['a quoted message holding ; and |', 'git commit -m "x; gpt-4o | y"'],
    ['a second git commit later in the line', 'git commit -m "x" && git commit -m "gpt-4o"'],
    ['a trailer on a second git commit', `git commit -m "x" && git commit --trailer "${TRAILER}"`],
  ]
  for (const [shape, command] of refused) {
    it(`still refuses ${shape}`, () => {
      expect(findCommitMessageViolation(command)).not.toBeNull()
    })
  }
})
