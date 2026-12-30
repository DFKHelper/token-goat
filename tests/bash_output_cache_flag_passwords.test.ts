/** A password typed on a command line (`--password x`, `--token=x`, `-u name:pw`) must not lie readable in the stored command, in the recall index or in `bash-history`, while a repeat of the same command still finds its output and two commands that differ only in the secret never share one. Provenance: HAND-DERIVED command lines; flag spellings FORMAT-DERIVED from the curl manual (https://curl.se/docs/manpage.html: -u/--user user:password) and from the flag names the recovery policy already treats as credentials (src/recovery_fix_policy.ts); every password below is an obvious dummy. Hosts: the store is shared by the Claude Code, Codex and Copilot CLI Bash hooks, which hand it the same command string. */
import { describe, expect, it } from 'vitest'

import { commandHashSync, computeBashFingerprints, getBashOutput, storeBashOutputResultSync } from '../src/bash_output_cache.js'
import { maskCredentialFlagValues } from '../src/secret_redact.js'

const URL = 'https://example.invalid/api'

function storedCommand(command: string): string {
  const { id } = storeBashOutputResultSync(command, `output of ${command}`, 0, null)
  const entry = getBashOutput(id)
  if (entry === null) throw new Error('the stored entry was not found')
  return entry.command
}

describe('a password given to a flag is masked in the stored command', () => {
  it.each([
    ['--password dummy-pw-one', 'dummy-pw-one'],
    ['--password=dummy-pw-two', 'dummy-pw-two'],
    ['--password "dummy pw three"', 'pw three'],
    ["--token 'dummy tok four'", 'tok four'],
    ['--api-key=dummy-key-five', 'dummy-key-five'],
    ['-u alice:dummy-pw-six', 'dummy-pw-six'],
    ['--user alice:dummy-pw-seven', 'dummy-pw-seven'],
    ['--user=alice:dummy-pw-eight', 'dummy-pw-eight'],
    ['-su alice:dummy-pw-nine', 'dummy-pw-nine'],
    ['--secret dummy-secret-ten', 'dummy-secret-ten'],
    ['-ualice:dummy-pw-eleven', 'dummy-pw-eleven'],
  ])('%s', (flags, secret) => {
    const stored = storedCommand(`curl ${flags} ${URL}/${secret.length}`)
    expect(stored).not.toContain(secret)
    expect(stored.startsWith('curl ')).toBe(true)
    expect(stored.endsWith(`${URL}/${secret.length}`)).toBe(true)
  })

  it('keeps the user name of -u name:pw and the flag itself', () => {
    expect(maskCredentialFlagValues('curl -u alice:dummy-pw-a https://example.invalid/x')).toMatch(/^curl -u alice:\S+ https:\/\/example\.invalid\/x$/)
  })

  it('keeps the value of an ordinary flag', () => {
    const stored = storedCommand(`curl --retry 3 -H 'Accept: text/plain' --output out.json --user-agent probe/1 ${URL}/ordinary`)
    expect(stored).toBe(`curl --retry 3 -H 'Accept: text/plain' --output out.json --user-agent probe/1 ${URL}/ordinary`)
  })

  it('masks every credential flag of one command and leaves the text between them', () => {
    const stored = storedCommand(`tool --password dummy-pw-b --verbose --token dummy-tok-b run`)
    expect(stored).not.toMatch(/dummy-(?:pw|tok)-b/)
    expect(stored).toContain(' --verbose ')
    expect(stored.endsWith(' run')).toBe(true)
  })

  it('masks an unterminated quote to the end of the command', () => {
    expect(maskCredentialFlagValues('tool --password "dummy unterminated rest')).not.toContain('unterminated')
  })

  it('leaves a value that is already redacted as it is', () => {
    const text = 'tool --token [REDACTED:generic_secret_assignment] run'
    expect(maskCredentialFlagValues(text)).toBe(text)
  })

  it('does not rewrite a command without a credential flag', () => {
    const text = 'git log --oneline -n 5 --author "Some Body"'
    expect(maskCredentialFlagValues(text)).toBe(text)
  })

  it('does not treat a longer flag name that starts with a credential word as one', () => {
    const text = 'tool --token-count 5 --passthrough x --author-date y'
    expect(maskCredentialFlagValues(text)).toBe(text)
  })
})

describe('token-goat outline, section and symbol read the source, so their output carries the git state', () => {
  // HAND-DERIVED: these three print slices of project files, so an edit must make a stored answer stale like a lint run's.
  it.each([
    'token-goat outline src/a.ts',
    'tg outline src/a.ts',
    'token-goat section "docs/a.md::Heading"',
    'tg symbol parseThing',
    'token-goat symbol parseThing --json',
    'token-goat --cwd /work/proj outline src/a.ts',
  ])('%s records the git state', (command) => {
    expect(computeBashFingerprints(command, '/work/proj', () => 'git-fp-1')).toEqual({ git: 'git-fp-1' })
  })

  it.each(['token-goat stats', 'tg doctor', 'token-goat bash-output abc123', 'echo token-goat outline'])('%s stays without a git state', (command) => {
    expect(computeBashFingerprints(command, '/work/proj', () => 'git-fp-1')).toBeUndefined()
  })
})

describe('the masked stored command still serves its own later lookup', () => {
  it('a repeat of the same command finds its output', () => {
    const command = `curl --password dummy-pw-repeat ${URL}/repeat`
    const { id } = storeBashOutputResultSync(command, 'repeat body', 0, null)
    const found = getBashOutput(commandHashSync(command, null))
    expect(found?.id).toBe(id)
    expect(found?.output).toBe('repeat body')
  })

  it('a command that differs only in the secret is not shown the other output', () => {
    storeBashOutputResultSync(`curl --password dummy-pw-first ${URL}/twin`, 'first body', 0, null)
    expect(getBashOutput(commandHashSync(`curl --password dummy-pw-second ${URL}/twin`, null))).toBeNull()
    storeBashOutputResultSync(`curl --password dummy-pw-second ${URL}/twin`, 'second body', 0, null)
    expect(getBashOutput(commandHashSync(`curl --password dummy-pw-first ${URL}/twin`, null))?.output).toBe('first body')
    expect(getBashOutput(commandHashSync(`curl --password dummy-pw-second ${URL}/twin`, null))?.output).toBe('second body')
  })
})
