// Provenance: HAND-DERIVED from GNU xargs (-I, -n) semantics and from a refusal seen on `<lister> | xargs -I{} token-goat symbol {}`.
import { describe, expect, it } from 'vitest'

import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'

const POSIX: WalkContext = { windows: false, powershell: false }
const GIT_BASH_ON_WINDOWS: WalkContext = { windows: true, powershell: false }

function form(command: string, ctx: WalkContext): string | null {
  return detectUnboundedWalk(command, ctx)?.form ?? null
}

describe('xargs running a command that is not a walk, on input that is not one', () => {
  it.each([
    ['cat names.txt | xargs -I{} token-goat symbol {}'],
    ['printf "a\\nb\\n" | xargs -I{} token-goat symbol {}'],
    ['cat names.txt | xargs -n 1 token-goat symbol'],
    ['git diff --name-only | xargs -I{} token-goat outline {}'],
    ['rg -l x | xargs -I{} token-goat symbol {}'],
  ])('lets %s through', (command) => {
    expect(form(command, POSIX)).toBeNull()
    expect(form(command, GIT_BASH_ON_WINDOWS)).toBeNull()
  })

  it.each([
    ['cat roots.txt | xargs -I{} find {}'],
    ['cat roots.txt | xargs -I{} grep -r x {}'],
    ['cat roots.txt | xargs -I{} sh -c "find {}"'],
    ['cat roots.txt | xargs sh -c "find /"'],
    ['cat roots.txt | xargs -I{} bash -c "grep -r x {}"'],
    ['cat roots.txt | xargs -I{} du {}'],
  ])('still refuses %s', (command) => {
    expect(form(command, POSIX)).not.toBeNull()
  })
})
