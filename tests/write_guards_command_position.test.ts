import { describe, expect, it } from 'vitest'
import { findShellSafetyViolation } from '../src/write_guards.js'

// Provenance: each command line is HAND-DERIVED from the shell grammar (a quoted argument of a data command runs only when a later pipeline stage's command word is a shell, interpreter or launcher), not from the guard's own matcher.
const HARD_RESET = 'git reset --hard'

describe('a quoted hard reset piped into a running word is refused', () => {
  it.each([
    `printf "${HARD_RESET}" | ash`,
    `echo "${HARD_RESET}" | busybox sh`,
    `echo "${HARD_RESET}" | csh`,
    `echo "${HARD_RESET}" | tcsh`,
    `echo "${HARD_RESET}" | nu`,
    `echo "${HARD_RESET}" | wsl`,
    `echo "${HARD_RESET}" | su`,
    `echo "${HARD_RESET}" | docker exec -i app sh`,
    `echo "${HARD_RESET}" | kubectl exec -i pod -- sh`,
    `echo "${HARD_RESET}" | deno`,
    `echo "${HARD_RESET}" | bun`,
    `echo "${HARD_RESET}" | tclsh`,
    `echo '${HARD_RESET}' | sudo sh`,
    `echo '${HARD_RESET}' | CI=1 bash`,
  ])('refuses %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe('destructive-git-reset')
  })
})

describe('a quoted hard reset is refused when the line runs it', () => {
  it.each([
    `bash -c '${HARD_RESET}'`,
    `eval "${HARD_RESET}"`,
    `echo x | xargs sh -c "${HARD_RESET}"`,
    `echo '${HARD_RESET}' | bash`,
    `cat <(echo "${HARD_RESET}")`,
    `ash -c "${HARD_RESET}"`,
    `CI=1 sh -c "${HARD_RESET}"`,
  ])('refuses %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe('destructive-git-reset')
  })

  it.each([
    'echo "$(git reset --hard)"',
    'echo "`git reset --hard`"',
  ])('keeps a command substitution inside double quotes refused: %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe('destructive-git-reset')
  })
})

describe('a word that is not in command position does not make quoted data run', () => {
  it.each([
    `rg "${HARD_RESET}" docs | grep node`,
    `echo "${HARD_RESET}" | cat bash`,
    `rg "${HARD_RESET}" docs`,
  ])('allows %s', (command) => {
    expect(findShellSafetyViolation(command)).toBeNull()
  })
})
