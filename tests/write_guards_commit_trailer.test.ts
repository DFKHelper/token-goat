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
