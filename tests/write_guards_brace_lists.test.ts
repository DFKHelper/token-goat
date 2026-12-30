// Provenance: HAND-DERIVED from bash brace expansion (GNU Bash manual, Brace Expansion): {a,b}/ is the words a/ and b/, an empty item keeps the text around it, {x..y} is a range. The strings are data and are never run.
import { describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { findShellSafetyViolation } from '../src/write_guards.js'
import { makeHookEvent } from './helpers/hook-event.js'

const ALLOWED = [
  'rm -rf {build,dist}/',
  'rm -rf packages/{a,b}/*',
  'rm -rf src/{a,{b,c}}/',
  'rm -rf {1..3}/',
  'rm -rf /tmp/{a,b}/',
  'rm -rf dist/{a,b}/ build/{c,d}/*',
  'rm -rf {x}/',
]

const REFUSED = [
  'rm -rf /{bin,usr}',
  'rm -rf {/,tmp}',
  'rm -rf {,x}/',
  'rm -rf /{,*}',
  'rm -rf {/etc,/usr}/',
  'rm -rf ~/{,x}',
  'rm -rf C:/{,x}',
  'rm -rf {a,b}/ {,x}/',
  'rm -rf {-..0}',
  'rm -rf {1..100}/',
  'rm -rf {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}/',
  'rm -rf {/',
  'rm -rf a{/',
  'rm -rf {a,{,x}}/',
]

describe('a brace list is judged by the paths it expands to', () => {
  it.each(ALLOWED)('allows %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).not.toBe('root-recursive-delete')
  })

  it.each(ALLOWED)('the Claude Code pre-tool Bash hook does not deny %s for a root delete', (command) => {
    const result = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command } }))
    if (result.hookType === 'deny') expect(result.message).not.toContain('root-recursive-delete')
  })

  it.each(REFUSED)('refuses %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe('root-recursive-delete')
  })
})
