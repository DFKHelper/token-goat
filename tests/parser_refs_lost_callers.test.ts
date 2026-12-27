/** Regression: callers the refs index lost: Rust calls inside macro arguments, JSX handlers named in braces, and member calls named like a builtin. Provenance: HAND-DERIVED, each expected name and line is read off the fixture text below; the node shapes were checked against the grammars by running parseFile. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lost-callers-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function refNames(name: string, lines: string[]): Promise<string[]> {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return (await parseFile(file)).refs.map((r) => r.name)
}

describe('Rust calls inside macro arguments', () => {
  it('records a call inside assert and assert_eq arguments, and nothing for a macro name or keyword', async () => {
    const names = await refNames('m.rs', [
      'fn judge(a: i32) -> i32 { a }',
      'fn run(x: i32) {',
      '    assert_eq!(judge(1), 2);',
      '    assert!(judge(2) > 0);',
      '    assert!(matches!(x, Some(_)), "m {}", describe_it(x));',
      '    println!("{}", if (x > 1) { 1 } else { 0 });',
      '}',
    ])
    expect(names).toContain('judge')
    expect(names).toContain('describe_it')
    expect(names).not.toContain('matches')
    expect(names).not.toContain('if')
  })

  it('records the call on its own line, attributed to the enclosing function', async () => {
    const file = path.join(TMP, 'n.rs')
    fs.writeFileSync(file, ['fn judge() {}', 'fn t() {', '    assert!(judge());', '}', ''].join('\n'))
    const ref = (await parseFile(file)).refs.find((r) => r.name === 'judge')
    expect(ref?.line).toBe(3)
    expect(ref?.context).toBe('t')
  })
})

describe('JSX handlers named in braces', () => {
  const component = [
    'function handleClick() {}',
    'export function App(props) {',
    '  const label = "x"',
    '  return <button onClick={handleClick} onFocus={props.onSave}>{label}</button>',
    '}',
  ]

  it.each(['app.tsx', 'app.jsx'])('records the attribute handler and the child name in %s', async (name) => {
    const names = await refNames(name, component)
    expect(names).toContain('handleClick')
    expect(names).toContain('label')
  })

  it('keeps a member name such as props.onSave unrecorded', async () => {
    const names = await refNames('member.tsx', component)
    expect(names).not.toContain('onSave')
  })
})

describe('member calls named like a builtin', () => {
  it('records a Python member call to set and a Go member call to delete', async () => {
    expect(await refNames('c.py', ['def f(cache):', '    cache.set(1)'])).toContain('set')
    expect(await refNames('c.go', ['package p', 'func f(b T) {', '\tb.delete(1)', '}'])).toContain('delete')
  })

  it('still drops a bare builtin call', async () => {
    expect(await refNames('b.py', ['def f(x):', '    return len(x)'])).not.toContain('len')
    expect(await refNames('b.ts', ['export function f(x: number[]) {', '  return parseInt(String(x))', '}'])).not.toContain(
      'parseInt',
    )
  })
})
