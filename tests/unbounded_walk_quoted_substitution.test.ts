// Provenance: HAND-DERIVED from POSIX shell grammar (a quote inside `$(...)` opens its own quoted run and does not close the outer one; `<<` inside `$((...))` and `((...))` is a bit shift, not a heredoc) and from bash behaviour for a heredoc with no terminator. Every command is test data for the guard; none is run.
import { describe, expect, it } from 'vitest'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'

const POSIX: WalkContext = { windows: false, powershell: false }
const GIT_BASH_ON_WINDOWS: WalkContext = { windows: true, powershell: false }
const CONTEXTS = [POSIX, GIT_BASH_ON_WINDOWS] as const

function refused(command: string): boolean[] {
  return CONTEXTS.map((ctx) => detectUnboundedWalk(command, ctx) !== null)
}

describe('a walk inside a quoted command substitution is seen', () => {
  it.each([
    ['a quoted home start inside a quoted substitution', 'x="$(find "$HOME" -name y)"'],
    ['a single-quoted root inside a quoted substitution', 'x="$(find \'/\' -name y)"'],
    ['a substitution inside a substitution', 'x="$(echo "$(find / -name y)")"'],
    ['an escaped quote inside a quoted substitution', 'x="$(echo \\"a\\" ; find / -name y)"'],
    ['a real heredoc inside a substitution, then a walk', 'x="$(cat <<\'EOF\'\nhi\nEOF\nfind / -name y\n)"'],
    ['the same walk without the outer quote', 'x=$(find "$HOME" -name y)'],
  ])('refuses %s', (_label, command) => {
    expect(refused(command)).toEqual([true, true])
  })

  it.each([
    ['a quoted bounded find inside a quoted substitution', 'x="$(find "$HOME" -maxdepth 2 -name y)"'],
    ['a walk written only inside a quoted heredoc body in a substitution', 'x="$(cat <<\'EOF\'\nfind / -name y\nEOF\n)"'],
    ['an echo of a quoted phrase inside a quoted substitution', 'x="$(echo "find / -name y")"'],
  ])('lets %s through', (_label, command) => {
    expect(refused(command)).toEqual([false, false])
  })
})

describe('a shift is not a heredoc, so the lines after it are read as commands', () => {
  it.each([
    ['$(( )) form', 'n=$((1 << 4))\nfind / -name core'],
    ['(( )) form', '((n = 1 << 4))\nfind / -name core'],
    ['a shift by a variable', 'n=$(( x << y ))\nfind / -name core'],
    ['a heredoc with no terminator line', 'cat <<EOF\nfind / -name core'],
  ])('refuses the walk after %s', (_label, command) => {
    expect(refused(command)).toEqual([true, true])
  })

  it.each([
    ['a real heredoc body', 'cat <<EOF\nfind / -name core\nEOF'],
    ['a quoted heredoc body', "cat <<'EOF'\nfind / -name core\nEOF"],
    ['a heredoc after a shift', 'n=$((1 << 4))\ncat <<EOF\nfind / -name core\nEOF'],
    ['a shift followed by a harmless line', 'n=$((1 << 4))\necho done'],
  ])('lets %s through', (_label, command) => {
    expect(refused(command)).toEqual([false, false])
  })
})

describe('a long hostile line is still judged', () => {
  it('finds the walk after many quoted substitutions and shifts', () => {
    const noise = 'x="$(echo "a")" n=$((1 << 4)); '.repeat(2000)
    expect(refused(`${noise}x="$(find "$HOME" -name y)"`)).toEqual([true, true])
    expect(refused(noise)).toEqual([false, false])
  })

  it('finds the walk under deep quoted nesting', () => {
    const depth = 40
    const inner = 'find / -name y'
    const wrapped = `${'"$(echo '.repeat(depth)}${inner}${')"'.repeat(depth)}`
    expect(refused(`x=${wrapped}`)).toEqual([true, true])
  })
})
