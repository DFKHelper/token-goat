import { describe, expect, it } from 'vitest'

import { extractFailures, getFailureCount } from '../src/failures.js'
import { CAPTURE_GO_V_PARALLEL_MIXED } from './fixtures/go_test_real_captures.js'

// Provenance: the parallel row is CAPTURE_GO_V_PARALLEL_MIXED (go1.27.4, tests/fixtures/go_test_real_captures.ts). The other rows are FORMAT-DERIVED from golang/go src/testing/testing.go on master, read 2026-12-29: `=== RUN   %s` at line 2280, `=== PAUSE %s` at 1983, `=== CONT  %s` at 1993, `=== NAME  %s` at 644, and the result line `--- %s: %s (%s)` at 2685. With -v a test's log lines are written as they happen, so they come before its `--- FAIL` line.
describe('go test -v keeps the message printed before the FAIL line', () => {
  const body = (text: string, name: string): string => extractFailures(text).blocks.find((b) => b.name === name)?.body ?? '(no block)'

  it('adds the lines since the RUN line to the block', () => {
    const text = [
      '=== RUN   TestAdd',
      '    add_test.go:9: got 3, want 4',
      '--- FAIL: TestAdd (0.00s)',
      '=== RUN   TestSub',
      '    sub_test.go:5: sub log',
      '--- PASS: TestSub (0.00s)',
      'FAIL',
      'FAIL\texample.test/m\t0.012s',
    ].join('\n')
    const result = extractFailures(text)
    expect(result.runner).toBe('go')
    expect(result.blocks.map((b) => b.name)).toEqual(['TestAdd'])
    expect(result.blocks[0]!.body).toContain('got 3, want 4')
    expect(result.blocks[0]!.body).not.toContain('sub log')
    expect(result.blocks[0]!.body).not.toContain('TestSub')
  })

  it('closes the block at the next test so later passing output stays out', () => {
    const text = ['=== RUN   TestA', '    a_test.go:1: a msg', '--- FAIL: TestA (0.00s)', '=== RUN   TestB', '    b_test.go:1: later log', '--- PASS: TestB (0.00s)', 'FAIL'].join('\n')
    expect(body(text, 'TestA')).toContain('a msg')
    expect(body(text, 'TestA')).not.toContain('later log')
  })

  it('keeps each subtest message with its own top-level failure', () => {
    const text = [
      '=== RUN   TestA',
      '=== RUN   TestA/one',
      '    a_test.go:9: one said got 3, want 4',
      '=== RUN   TestA/two',
      '=== RUN   TestB',
      '    b_test.go:4: b own message',
      '--- FAIL: TestA (0.00s)',
      '    --- FAIL: TestA/one (0.00s)',
      '    --- PASS: TestA/two (0.00s)',
      '--- FAIL: TestB (0.00s)',
      'FAIL',
    ].join('\n')
    expect(body(text, 'TestA')).toContain('one said got 3, want 4')
    expect(body(text, 'TestA')).not.toContain('b own message')
    expect(body(text, 'TestB')).toContain('b own message')
    expect(body(text, 'TestB')).not.toContain('one said')
  })

  it('does not swap messages between parallel tests that both fail', () => {
    const text = [
      '=== RUN   TestA',
      '=== PAUSE TestA',
      '=== RUN   TestB',
      '=== PAUSE TestB',
      '=== CONT  TestA',
      '    p_test.go:1: message of A',
      '=== CONT  TestB',
      '    p_test.go:2: message of B',
      '--- FAIL: TestB (0.00s)',
      '=== NAME  TestA',
      '    p_test.go:3: second message of A',
      '--- FAIL: TestA (0.01s)',
      'FAIL',
    ].join('\n')
    const a = body(text, 'TestA')
    const b = body(text, 'TestB')
    expect(a).toContain('message of A')
    expect(a).toContain('second message of A')
    expect(a).not.toContain('message of B')
    expect(b).toContain('message of B')
    expect(b).not.toContain('of A')
  })

  it('keeps the real parallel capture: the fast failure holds its own lines, not the slow pass', () => {
    const result = extractFailures(CAPTURE_GO_V_PARALLEL_MIXED)
    expect(result.blocks.map((b) => b.name)).toEqual(['TestFastFail'])
    expect(result.blocks[0]!.body).toContain('expected 1, got 2')
    expect(result.blocks[0]!.body).toContain('fast fail log')
    expect(result.blocks[0]!.body).not.toContain('slow pass log')
  })

  it('keeps a panic after the FAIL line', () => {
    const text = ['=== RUN   TestP', '    p_test.go:3: before the panic', '--- FAIL: TestP (0.00s)', 'panic: boom [recovered]', '\tpanic: boom', '', 'goroutine 7 [running]:', 'FAIL\texample.test/m\t0.01s'].join('\n')
    const b = body(text, 'TestP')
    expect(b).toContain('before the panic')
    expect(b).toContain('panic: boom')
    expect(b).toContain('goroutine 7')
  })

  it('reads output without -v as before', () => {
    const text = ['--- FAIL: TestX (0.00s)', '    x_test.go:2: plain message', 'FAIL', 'FAIL\texample.test/m\t0.01s'].join('\n')
    expect(getFailureCount(extractFailures(text))).toBe(1)
    expect(body(text, 'TestX')).toContain('plain message')
  })

  it('bounds what one chatty test keeps and says how much it dropped', () => {
    const chatty = Array.from({ length: 5000 }, (_, i) => `    c_test.go:1: log line ${i}`)
    const text = ['=== RUN   TestChatty', ...chatty, '    c_test.go:2: the real error', '--- FAIL: TestChatty (0.00s)', 'FAIL'].join('\n')
    const b = body(text, 'TestChatty')
    expect(b.split('\n').length).toBeLessThan(400)
    expect(b).toContain('the real error')
    expect(b).toMatch(/\b4[0-9]{3} earlier output lines dropped/)
  })

  it('bounds the tests it tracks when none of them ever reports a result', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `=== RUN   TestN${i}\n    n_test.go:1: log of ${i}`)
    const text = [...many, '=== RUN   TestLast', '    n_test.go:2: last message', '--- FAIL: TestLast (0.00s)', 'FAIL'].join('\n')
    expect(body(text, 'TestLast')).toContain('last message')
  })
})
