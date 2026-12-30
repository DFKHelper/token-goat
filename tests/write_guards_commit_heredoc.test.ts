import { describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { findShellSafetyViolation } from '../src/write_guards.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Provenance: HAND-DERIVED from POSIX 2.7.4 here-documents: a quoted delimiter makes the body literal text that cat prints into the commit message; the `-m "$(cat <<'EOF' ... EOF\n)"` and `-F - <<'EOF'` shapes are FORMAT-DERIVED from tests/write_guards_commit_trailer.test.ts. The strings are data and are never run.
const RESET = 'git reset --hard'
const ROOT = 'rm -rf /'
const MESSAGE = `fix: say why ${RESET} and ${ROOT} are refused`

const ALLOWED: Array<[string, string]> = [
  ['a -m message from a quoted heredoc naming a hard reset', `git commit -m "$(cat <<'EOF'\n${MESSAGE}\nEOF\n)"`],
  ['a -m message with a root delete in the body', `git commit -m "$(cat <<'EOF'\nfeat: x\n\n${ROOT}\nEOF\n)"`],
  ['a message after an add', `git add -A && git commit -m "$(cat <<'EOF'\n${MESSAGE}\nEOF\n)"`],
  ['a double-quoted delimiter', `git commit -m "$(cat <<"EOF"\n${MESSAGE}\nEOF\n)"`],
  ['a tab-stripped body', `git commit -m "$(cat <<-'EOF'\n\t${MESSAGE}\n\tEOF\n)"`],
  ['a long option name', `git commit --message "$(cat <<'EOF'\n${MESSAGE}\nEOF\n)"`],
  ['a commit with -F - and a quoted heredoc', `git commit -F - <<'EOF'\n${MESSAGE}\nEOF\n`],
  ['a commit with --file=- and a quoted heredoc', `git commit --file=- <<'EOF'\n${MESSAGE}\nEOF`],
  ['a commit with inert config and -F -', `git -C . -c user.name=x commit -F - <<'EOF'\n${MESSAGE}\nEOF`],
]

const REFUSED: Array<[string, string]> = [
  ['an unquoted delimiter with a substitution in the body', `git commit -m "$(cat <<EOF\n$(${RESET})\nEOF\n)"`],
  ['an unquoted delimiter with -F -', `git commit -F - <<EOF\n$(${RESET})\nEOF`],
  ['a heredoc fed to bash', `bash <<'EOF'\n${RESET}\nEOF`],
  ['a heredoc fed to sh through a commit-like word', `sh -c "$(cat <<'EOF'\n${RESET}\nEOF\n)"`],
  ['a heredoc fed to eval', `eval "$(cat <<'EOF'\n${RESET}\nEOF\n)"`],
  ['a heredoc fed to xargs', `xargs sh -c "$(cat <<'EOF'\n${RESET}\nEOF\n)"`],
  ['a heredoc fed to ssh', `ssh host <<'EOF'\n${RESET}\nEOF`],
  ['a heredoc fed to python', `python <<'EOF'\nimport os\nos.system("${RESET}")\nEOF`],
  ['cat piped into a shell', `cat <<'EOF' | sh\n${RESET}\nEOF`],
  ['a cat substitution as a message of a shell', `bash -c "$(cat <<'EOF'\n${RESET}\nEOF\n)"`],
  ['a cat substitution as an echo argument piped to a shell', `echo "$(cat <<'EOF'\n${RESET}\nEOF\n)" | sh`],
  ['a reset after the closing delimiter', `git commit -m "$(cat <<'EOF'\nfeat: x\nEOF\n)"\n${RESET}`],
  ['a reset after the commit on the same line', `git commit -m "$(cat <<'EOF'\nfeat: x\nEOF\n)" && ${RESET}`],
  ['a reset after the -F - heredoc', `git commit -F - <<'EOF'\nfeat: x\nEOF\n${RESET}`],
  ['a substitution closing after a command', `git commit -m "$(cat <<'EOF'\nfeat: x\nEOF\n${RESET})"`],
  ['cat with another operand', `git commit -m "$(cat other.txt <<'EOF'\n${RESET}\nEOF\n)"`],
  ['the commit output piped into a shell', `git commit -F - <<'EOF' | sh\n${RESET}\nEOF`],
  ['a heredoc handed to a different command than commit', `git log -F - <<'EOF'\n${RESET}\nEOF\n${RESET}`],
  ['a substitution handed to -F as a file name', `git commit -F "$(cat <<'EOF'\n${RESET}\nEOF\n)"`],
  ['a commit message followed by a pipe into a shell', `git commit -m "$(cat <<'EOF'\n${RESET}\nEOF\n)" | sh`],
  ['a second heredoc handed to bash after the commit', `git commit -F - <<'EOF'\nfeat: x\nEOF\nbash <<'EOF'\n${RESET}\nEOF`],
  ['a closing word with trailing blanks then a reset', `git commit -m "$(cat <<'EOF'\nfeat: x\nEOF  \n)" && ${RESET}`],
]

describe('a quoted heredoc commit message is text', () => {
  it('the Claude Code pre-tool Bash hook lets the usual commit form pass', () => {
    const command = `git commit -m "$(cat <<'EOF'\n${MESSAGE}\nEOF\n)"`
    const result = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command } }))
    expect(result.hookType).not.toBe('deny')
  })

  for (const [name, command] of ALLOWED) {
    it(`passes ${name}`, () => {
      expect(findShellSafetyViolation(command), JSON.stringify(command)).toBeNull()
    })
  }
  for (const [name, command] of REFUSED) {
    it(`refuses ${name}`, () => {
      expect(findShellSafetyViolation(command), JSON.stringify(command)).not.toBeNull()
    })
  }
})
