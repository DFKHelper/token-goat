// Provenance: HAND-DERIVED from GNU xargs -I semantics (the replace string stands for one input line) and from the guard's own rule that a plain command outside the walker family is let through without a replace string. Every command is test data; none is run.
import { describe, expect, it } from 'vitest'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'

const POSIX: WalkContext = { windows: false, powershell: false }
const GIT_BASH_ON_WINDOWS: WalkContext = { windows: true, powershell: false }

function both(command: string): (string | null)[] {
  return [POSIX, GIT_BASH_ON_WINDOWS].map((ctx) => detectUnboundedWalk(command, ctx)?.form ?? null)
}

describe('xargs with a replace string lets a plain command outside the walker family through', () => {
  it.each([
    ['cat names.txt | xargs -I{} python script.py {}'],
    ['cat names.txt | xargs -I{} rm {}'],
    ['cat names.txt | xargs -I{} timeout 5 python script.py {}'],
    ['cat names.txt | xargs -I{} nice -n 5 python script.py {}'],
    ['git ls-files | xargs -I{} python script.py {}'],
  ])('lets %s through', (command) => {
    expect(both(command)).toEqual([null, null])
  })

  it.each([
    ['cat names.txt | xargs -I{} find {}'],
    ['cat names.txt | xargs -I{} timeout 5 find {}'],
    ['cat names.txt | xargs -I{} nice -n 5 rg x {}'],
    ['cat names.txt | xargs -I{} sh -c "rg x {}"'],
    ['cat names.txt | xargs -I{} bash -c "find {}"'],
    ['cat names.txt | xargs -I{} sh -c "echo {}"'],
    ['cat names.txt | xargs -I{} du {}'],
    ['cat names.txt | xargs -I{} timeout 5 du {}'],
  ])('still refuses %s', (command) => {
    expect(both(command)).toEqual(['xargs', 'xargs'])
  })
})
