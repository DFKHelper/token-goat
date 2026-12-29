/** Swift `isolated deinit` is listed, and a MATLAB script with no function line is recognised without taking an Objective-C, Mercury or Wolfram `.m` file. Provenance: Swift is FORMAT-DERIVED from SE-0371 "Isolated synchronous deinit" (https://github.com/swiftlang/swift-evolution/blob/main/proposals/0371-isolated-synchronous-deinit.md, read through a web search); the `.m` samples are HAND-DERIVED from each language's own comment and statement syntax (MATLAB `%` comments, `x = 1;` and `for ... end`; Mercury `:- module` directives; Wolfram `(* *)` comments and `Name[...]` calls), written for this test. */
import { describe, expect, it } from 'vitest'

import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'
import { isMatlabSource, isObjcSource } from '../src/languages/sniff.js'

describe('Swift isolated deinit', () => {
  it('lists the isolated deinit and the method after it', () => {
    const src = ['class Thing {', '    let a = 1', '    isolated deinit {', '        print("bye")', '    }', '    func run() {', '        print("run")', '    }', '}'].join('\n')
    const spans = ADAPTER_EXTRACTORS.swift(src, 'a.swift').map((s) => `${s.name}:${s.lineStart}-${s.lineEnd}`)
    expect(spans).toEqual(['Thing:1-9', 'a:2-2', 'deinit:3-5', 'run:6-8'])
  })
})

describe('MATLAB script sniff', () => {
  it('accepts a script made of terminated assignments', () => {
    expect(isMatlabSource(['% Plot a sine', 'x = linspace(0, 2*pi, 100);', 'y = sin(x);', 'figure;', 'plot(x, y);'].join('\n'))).toBe(true)
  })

  it('accepts a script whose only structure is a loop closed by end', () => {
    expect(isMatlabSource(['for i = 1:10', '  disp(i)', 'end'].join('\n'))).toBe(true)
  })

  it('refuses an Objective-C file', () => {
    const src = ['#import <Foundation/Foundation.h>', '@implementation Thing', '- (void)run {', '  count = 0;', '  total = 1;', '}', '@end'].join('\n')
    expect(isObjcSource(src)).toBe(true)
    expect(isMatlabSource(src)).toBe(false)
  })

  it('refuses a Mercury file', () => {
    const src = [':- module demo.', ':- interface.', ':- pred main(io::di, io::uo) is det.', '% a comment', 'X = 1;', 'Y = 2;'].join('\n')
    expect(isMatlabSource(src)).toBe(false)
  })

  it('refuses a Wolfram file', () => {
    const src = ['(* squares *)', 'sq[x_] := x^2;', 'a = Range[10];', 'b = Map[sq, a];'].join('\n')
    expect(isMatlabSource(src)).toBe(false)
  })

  it('refuses a file with one assignment and nothing else', () => {
    expect(isMatlabSource('x = 5;\n')).toBe(false)
  })
})
