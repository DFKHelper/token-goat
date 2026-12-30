// Provenance: HAND-DERIVED command lines. A capped inline interpreter read is wrapped in a child shell, so a later top-level `cd`, `pushd` or `popd` in the same line would change the folder of that child and not of the session; the read is then left unwrapped. The projection is the first CAPTURE row of tests/interpreter_read_soft_redirect.test.ts (a command refused in a real transcript); the Copilot CLI event shape (raw._tg_harness copilot_cli) follows tests/copilot_interpreter_read_runs_then_shortens.test.ts. The strings are data and never run.
import { describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { makeHookEvent } from './helpers/hook-event.js'

const PROJECTION = `python -c "import json;d=json.load(open('C:/Users/dev/AppData/Local/Temp/tweet.json',encoding='utf-8'));print(d.get('text'))"`

function verdict(command: string, raw: Record<string, unknown> = {}): string {
  return preBashHandler(makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: 'test-session', agentId: undefined, raw })).hookType
}

const HOSTS: Array<[string, Record<string, unknown>]> = [
  ['Claude Code', {}],
  ['Copilot CLI', { _tg_harness: 'copilot_cli' }],
]

describe.each(HOSTS)('a capped interpreter read on %s', (_host, raw) => {
  it('is wrapped when the line changes no folder', () => {
    expect(verdict(PROJECTION, raw)).toBe('rewriteInput')
    expect(verdict(`${PROJECTION} 2>&1`, raw)).toBe('rewriteInput')
  })

  it('is not read as a whole-file read at all when another command follows it (9568f21e7)', () => {
    expect(verdict(`${PROJECTION} && echo done`, raw)).toBe('pass')
  })

  it('is wrapped when the word cd is only text inside the script', () => {
    expect(verdict(`python -c "import json;print(json.load(open('r.json'))['cd'])"`, raw)).toBe('rewriteInput')
  })

  it.each([
    `${PROJECTION} && cd /tmp`,
    `${PROJECTION}; cd /tmp`,
    `${PROJECTION} && pushd /tmp`,
    `${PROJECTION} && popd`,
    `${PROJECTION} || cd /tmp`,
    `${PROJECTION} && FOO=1 cd /tmp`,
  ])('is left unwrapped when a later segment changes the folder: %s', (command) => {
    expect(verdict(command, raw)).not.toBe('rewriteInput')
  })
})
