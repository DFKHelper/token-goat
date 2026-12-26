import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

// The span of the first symbol named `name`, as `lineStart-lineEnd`, from the real parseFile path.
async function span(fileName: string, content: string, name: string): Promise<string | undefined> {
  const { symbols } = await parseFixture(fileName, content)
  const hit = symbols.find((s) => s.name === name)
  return hit === undefined ? undefined : `${hit.lineStart}-${hit.lineEnd}`
}

describe('parseFile: a brace inside a parameter list is not the body brace', () => {
  // HAND-DERIVED: each fixture is written by hand, and each expected span is counted from its own lines.
  it('Dart: a named-parameter brace is skipped and the block after the parameter list is the body', async () => {
    const content = ['class UserApi {', '  Future<User> fetchUser({required String id}) async {', '    return User(id);', '  }', '}', ''].join('\n')
    expect(await span('user_api.dart', content, 'fetchUser')).toBe('2-4')
  })

  it('Dart: a => body whose call holds a closure block ends at the line of its closing parenthesis', async () => {
    const content = ['Widget build(BuildContext context) => ListView.builder(', '  itemBuilder: (ctx, i) {', '    return Text("row");', '  },', ');', ''].join('\n')
    expect(await span('build_list.dart', content, 'build')).toBe('1-5')
  })

  it('Dart: a one-line => body does not take the block of the function after it', async () => {
    const content = ['int twice(int x) => x * 2;', '', 'void main() {', '  print(twice(2));', '}', ''].join('\n')
    expect(await span('arrow_then_block.dart', content, 'twice')).toBe('1-1')
    expect(await span('arrow_then_block.dart', content, 'main')).toBe('3-5')
  })

  it('Dart: a block body holding a => closure is still a block body', async () => {
    const content = ['void main() {', '  final doubled = [1, 2].map((x) => x * 2).toList();', '  print(doubled);', '}', ''].join('\n')
    expect(await span('closure_in_block.dart', content, 'main')).toBe('1-4')
  })

  it('Kotlin: an = {} default in a multi-line parameter list is not the body', async () => {
    const content = ['fun run(', '    block: () -> Unit = {},', ') {', '    block()', '}', ''].join('\n')
    expect(await span('Run.kt', content, 'run')).toBe('1-5')
  })

  it('Kotlin: a default lambda holding a semicolon does not end the header scan', async () => {
    const content = ['fun g(cb: () -> Unit = { println(1); println(2) }) {', '}', ''].join('\n')
    expect(await span('Lambda.kt', content, 'g')).toBe('1-2')
  })

  it('Kotlin: a data class header cut by its constructor properties is read through to its brace', async () => {
    const content = ['data class User(', '    val id: String,', '    val name: String,', ') {', '    fun greet(): String = "hi $name"', '}', ''].join('\n')
    expect(await span('User.kt', content, 'User')).toBe('1-6')
  })

  it('Swift: an = {} default in a multi-line parameter list is not the body', async () => {
    const content = ['func run(', '    block: () -> Void = {}', ') {', '    block()', '}', ''].join('\n')
    expect(await span('Run.swift', content, 'run')).toBe('1-5')
  })
})
