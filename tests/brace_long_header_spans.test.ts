import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

// `lineStart-lineEnd` of the first symbol named `name`, through the real parseFile path.
async function span(fileName: string, content: string, name: string): Promise<string | undefined> {
  const { symbols } = await parseFixture(fileName, content)
  const hit = symbols.find((s) => s.name === name)
  return hit === undefined ? undefined : `${hit.lineStart}-${hit.lineEnd}`
}

// Twelve parameter lines, the last without a comma. The count is the point: the header search used to stop after ten lines.
function params(make: (n: number) => string): string[] {
  return Array.from({ length: 12 }, (_, i) => make(i + 1) + (i === 11 ? '' : ','))
}

// `name:parent:lineStart-lineEnd` of every symbol, through the real parseFile path.
async function rows(fileName: string, content: string): Promise<string[]> {
  const { symbols } = await parseFixture(fileName, content)
  return symbols.map((s) => `${s.name}:${s.parent}:${s.lineStart}-${s.lineEnd}`)
}

describe('Kotlin: a class whose annotation or constructor stands on its own line keeps its members', () => {
  // HAND-DERIVED: lines counted by hand from the text below.
  it('an annotation line and a constructor line under the class name', async () => {
    const src = ['class Repo', '@Inject', 'constructor(', '    private val a: Int,', ') {', '    fun go() {', '        run()', '    }', '', '    fun stop() = 1', '}', '', 'fun top() {', '}', ''].join('\n')
    const got = await rows('Repo.kt', src)
    expect(got).toContain('Repo::1-11')
    expect(got).toContain('go:Repo:6-8')
    expect(got).toContain('stop:Repo:10-10')
    expect(got).toContain('top::13-14')
  })

  it('a visibility modifier before constructor, and an annotation sharing the constructor line', async () => {
    const src = ['class Inner', 'internal constructor(val x: Int) {', '    fun solo() {', '    }', '}', '', 'class Other', '@Inject constructor(', '    val y: Int', ') {', '    fun duo() {', '    }', '}', ''].join('\n')
    const got = await rows('Inner.kt', src)
    expect(got).toContain('solo:Inner:3-4')
    expect(got).toContain('duo:Other:11-12')
  })

  it('a bodyless class followed by an annotated top-level function does not adopt it as a member', async () => {
    const src = ['class Plain', '', '@Suppress("x")', 'fun top() {', '}', ''].join('\n')
    expect(await rows('Plain.kt', src)).toContain('top::4-5')
  })
})

describe('a header with a long parameter list keeps its whole body', () => {
  // HAND-DERIVED: line 1 opens the class, `build(` is line 2, params are lines 3-14, the close is line 15, the body is line 16, the closing brace is line 17, `after` is lines 19-21. Counted by hand, not read off the extractor.
  const layout = (open: string, header: string, make: (n: number) => string, close: string, after: string, body = 'x'): string =>
    [open, header, ...params(make), close, `        ${body}`, '    }', '', after, `        ${body}`, '    }', '}', ''].join('\n')

  it('Kotlin: build 2-17 and the function after it 19-21', async () => {
    const src = layout('class S {', '    fun build(', (n) => `        a${n}: Int`, '    ) {', '    fun after() {')
    expect(await span('S.kt', src, 'build')).toBe('2-17')
    expect(await span('S.kt', src, 'after')).toBe('19-21')
  })

  it('Swift: build 2-17 and the function after it 19-21', async () => {
    const src = layout('class S {', '    func build(', (n) => `        a${n}: Int`, '    ) -> Int {', '    func after() {')
    expect(await span('S.swift', src, 'build')).toBe('2-17')
    expect(await span('S.swift', src, 'after')).toBe('19-21')
  })

  it('Scala: build 2-17 and the def after it 19-21', async () => {
    const src = layout('class S {', '    def build(', (n) => `        a${n}: Int`, '    ): Int = {', '    def after(): Int = {')
    expect(await span('S.scala', src, 'build')).toBe('2-17')
    expect(await span('S.scala', src, 'after')).toBe('19-21')
  })

  it('Dart: build 2-17 and the function after it 19-21', async () => {
    const src = layout('class S {', '  int build(', (n) => `    int a${n}`, '  ) {', '  void after() {')
    expect(await span('s.dart', src, 'build')).toBe('2-17')
    expect(await span('s.dart', src, 'after')).toBe('19-21')
  })

  it('Groovy: build 2-17 and the method after it 19-21', async () => {
    const src = layout('class S {', '    String build(', (n) => `        String a${n}`, '    ) {', '    void after() {')
    expect(await span('S.groovy', src, 'build')).toBe('2-17')
    expect(await span('S.groovy', src, 'after')).toBe('19-21')
  })

  it('C#: a block body behind twelve parameter lines, build 2-17 and after 19-21', async () => {
    const src = layout('public class S {', '    public int Build(', (n) => `        int a${n}`, '    ) {', '    public void After() {')
    expect(await span('S.cs', src, 'Build')).toBe('2-17')
    expect(await span('S.cs', src, 'After')).toBe('19-21')
  })

  it('PHP: __construct 4-19 and handle 21-23', async () => {
    // HAND-DERIVED: `<?php` is line 1, the class line 2, its brace line 3, `__construct(` line 4, params 5-16, `) {` line 17, body line 18, close line 19, blank line 20, handle 21-23.
    const src = ['<?php', 'class H', '{', '    public function __construct(', ...params((n) => `        private int $p${n}`), '    ) {', '        $this->boot();', '    }', '', '    public function handle(): void {', '        $this->run();', '    }', '}', ''].join('\n')
    expect(await span('H.php', src, '__construct')).toBe('4-19')
    expect(await span('H.php', src, 'handle')).toBe('21-23')
  })

  it('C#: an arrow body over twelve lines, Open 3-15 and Count 17-17', async () => {
    // HAND-DERIVED: the class is line 1, its brace line 2, `Open` line 3, the twelve chain lines are 4-15 (the last ends in `;`), a blank line 16, Count line 17.
    const chain = Array.from({ length: 12 }, (_, i) => `        .Step${i + 1}(o => o.Id)${i === 11 ? ';' : ''}`)
    const src = ['public class S', '{', '    public IQueryable<Order> Open(string c) =>', ...chain, '', '    public int Count() => 1;', '}', ''].join('\n')
    expect(await span('S.cs', src, 'Open')).toBe('3-15')
    expect(await span('S.cs', src, 'Count')).toBe('17-17')
  })

  it('Dart: an arrow body over twelve lines, open 1-13 and the function after it 15-15', async () => {
    // HAND-DERIVED: `int open() =>` is line 1, `a` line 2, ten chain lines 3-12, `.last();` line 13, blank line 14, `int after() => 1;` is line 15.
    const chain = Array.from({ length: 10 }, (_, i) => `    .step${i + 1}()`)
    const src = ['int open() =>', '    a', ...chain, '    .last();', '', 'int after() => 1;', ''].join('\n')
    expect(await span('s.dart', src, 'open')).toBe('1-13')
    expect(await span('s.dart', src, 'after')).toBe('15-15')
  })

  it('a header whose parenthesis never closes stays bounded by the hard cap, never by the end of the file', async () => {
    // HAND-DERIVED: `fun f(` opens line 1 and nothing closes it; the only brace is on line 1100, far past any cap, so the symbol must stay one line.
    const src = ['fun f(', ...Array.from({ length: 1098 }, () => '    a: Int,'), ') {', '}', ''].join('\n')
    expect(await span('Cap.kt', src, 'f')).toBe('1-1')
  })

  it('many repeated unclosed headers each stay inside their own gap', async () => {
    // HAND-DERIVED: each block is `fun fN(`, then three lines, so symbol N starts at line 4N+1 and may end no later than line 4N+4.
    const blocks = Array.from({ length: 300 }, (_, i) => [`fun f${i}(`, '    a: Int,', '    b: Int', '    c: Int,'].join('\n'))
    const { symbols } = await parseFixture('Many.kt', blocks.join('\n') + '\n')
    const fns = symbols.filter((s) => /^f\d+$/.test(s.name))
    expect(fns.length).toBe(300)
    for (const [i, s] of fns.entries()) expect(s.lineEnd).toBeLessThanOrEqual(4 * i + 4)
  })
})

describe('conditional compilation: only one arm of an #if counts its braces', () => {
  // HAND-DERIVED: every line number below is counted by hand from the text of its row.
  it('C#: both arms open a brace, the shared body closes it once (Orders 1-17, Send 4-11 and 7-11, AfterSend 13-16)', async () => {
    const src = ['public class Orders', '{', '#if NET8_0', '    public void Send(ReadOnlySpan<byte> data)', '    {', '#else', '    public void Send(byte[] data)', '    {', '#endif', '        Write(data);', '    }', '', '    public void AfterSend()', '    {', '        Write(null);', '    }', '}', ''].join('\n')
    const got = await rows('Orders.cs', src)
    expect(got).toContain('Orders::1-17')
    expect(got).toContain('Send:Orders:4-11')
    expect(got).toContain('Send:Orders:7-11')
    expect(got).toContain('AfterSend:Orders:13-16')
  })

  it('C#: nested conditional blocks, each arm of the inner one opens a brace', async () => {
    const src = ['public class N', '{', '#if A', '    public void One()', '    {', '#if B', '        if (x) {', '#else', '        if (y) {', '#endif', '            Run();', '        }', '    }', '#else', '    public void One()', '    {', '    }', '#endif', '', '    public void Two()', '    {', '    }', '}', ''].join('\n')
    const got = await rows('N.cs', src)
    expect(got).toContain('N::1-23')
    expect(got).toContain('One:N:4-13')
    expect(got).toContain('One:N:15-17')
    expect(got).toContain('Two:N:20-22')
  })

  it('C#: an #if without an #else changes nothing', async () => {
    const src = ['public class P', '{', '#if A', '    public void One()', '    {', '    }', '#endif', '', '    public void Two()', '    {', '    }', '}', ''].join('\n')
    const got = await rows('P.cs', src)
    expect(got).toContain('One:P:4-6')
    expect(got).toContain('Two:P:9-11')
  })

  it('HLSL: a function whose header differs by arm, the functions after it are still found', async () => {
    const src = ['float4 before(float2 uv) {', '    return float4(uv, 0, 1);', '}', '', '#ifdef USE_SHADOWS', 'float4 lit(float2 uv, float s) {', '#else', 'float4 lit(float2 uv) {', '#endif', '    return before(uv);', '}', '', 'float4 after_lit(float2 uv) {', '    return lit(uv);', '}', '', 'float4 tail(float2 uv) {', '    return lit(uv);', '}', ''].join('\n')
    const got = await rows('S.hlsl', src)
    expect(got).toContain('before::1-3')
    expect(got).toContain('lit::8-11')
    expect(got).toContain('after_lit::13-15')
    expect(got).toContain('tail::17-19')
  })

  it('Objective-C: a method whose header differs by arm, the method after it is still found', async () => {
    const src = ['@implementation BadgeView', '', '- (void)before {', '    [self reset];', '}', '', '#if TARGET_OS_IPHONE', '- (void)drawIn:(UIView *)view {', '#else', '- (void)drawIn:(NSView *)view {', '#endif', '    [view setNeedsDisplay];', '}', '', '- (void)afterDraw {', '    [self reset];', '}', '', '@end', ''].join('\n')
    const names = (await rows('B.m', src)).map((r) => r.split(':')[0])
    expect(names).toContain('afterDraw')
  })

  it('a file of many repeated two-arm blocks keeps each later symbol in place', async () => {
    // HAND-DERIVED: each block is 9 lines (`#if`, header, `{`, `#else`, header, `{`, `#endif`, `}`, blank) with the function named fN starting at its line 2 and its shared closing brace on line 8, so fN spans 9N+2-9N+8 with N from 0.
    const blocks = Array.from({ length: 200 }, (_, n) => ['#if A', `int f${n}(int a)`, '{', '#else', `int f${n}(long a)`, '{', '#endif', '}', ''].join('\n'))
    const { symbols } = await parseFixture('Many.cs', 'class M\n{\n' + blocks.join('\n') + '\n}\n')
    const last = symbols.filter((s) => s.name === 'f199')
    expect(last.length).toBe(2)
    expect(last.every((s) => s.lineEnd === 2 + 9 * 199 + 7 + 1)).toBe(true)
  })
})
