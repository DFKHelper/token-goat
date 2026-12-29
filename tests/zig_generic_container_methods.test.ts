/** A method of a container that a function returns belongs to that function's name. HAND-DERIVED fixture: a small file written for this test from the Zig language reference, "Generic Data Structures" (a function takes `comptime T: type` and returns `struct { ... }`), and the container forms of "struct", "enum", "union", "opaque", "packed struct" and "extern struct"; the expected `parent.name` rows are read off the sample lines, not off the extractor. */
import { describe, expect, it } from 'vitest'

import { extractZig } from '../src/languages/zig.js'

function rows(src: string): string[] {
  return extractZig(src, 'a.zig').symbols.map((s) => `${s.parent}.${s.name}`)
}

describe('Zig generic containers', () => {
  it('lists the methods of every container form a function returns under that function', () => {
    const src = [
      'pub fn One() u32 { return 1; }',
      'pub fn List(comptime T: type) type {',
      '    return struct {',
      '        items: []T,',
      '        pub fn push(self: *@This(), x: T) void {',
      '            if (x == 0) {',
      '                return;',
      '            }',
      '        }',
      '        pub fn pop(self: *@This()) ?T {',
      '            return null;',
      '        }',
      '    };',
      '}',
      'pub fn Tag(comptime T: type) type {',
      '    return union(enum) {',
      '        pub fn get(self: @This()) T {',
      '            return undefined;',
      '        }',
      '    };',
      '}',
      'pub fn Mode() type {',
      '    return enum(u8) {',
      '        a,',
      '        pub fn label(self: @This()) u8 { return 0; }',
      '    };',
      '}',
      'pub fn Handle() type {',
      '    return opaque {',
      '        pub fn close(self: *@This()) void {}',
      '    };',
      '}',
      'pub fn Packed(comptime T: type) type {',
      '    return packed struct {',
      '        pub fn bits(self: @This()) u8 { return 0; }',
      '    };',
      '}',
      'pub fn Ext() type {',
      '    return extern struct {',
      '        pub fn raw(self: @This()) u8 { return 0; }',
      '    };',
      '}',
    ].join('\n')
    expect(rows(src)).toEqual([
      '.One',
      '.List', 'List.push', 'List.pop',
      '.Tag', 'Tag.get',
      '.Mode', 'Mode.label',
      '.Handle', 'Handle.close',
      '.Packed', 'Packed.bits',
      '.Ext', 'Ext.raw',
    ])
  })

  it('leaves a function that returns a plain value, a one-line container and a nested return alone', () => {
    const src = [
      'pub fn pick(x: u32) u32 {',
      '    if (x > 1) {',
      '        return 2;',
      '    }',
      '    return structural;',
      '}',
      'pub fn Inline(comptime T: type) type { return struct { pub fn hi() void {} }; }',
      'pub fn maybe(c: bool) type {',
      '    if (c) {',
      '        return struct {',
      '            pub fn deep() void {}',
      '        };',
      '    }',
      '    return struct {',
      '        pub fn real() void {}',
      '    };',
      '}',
      'pub fn tail() void {}',
      'pub const Plain = struct {',
      '    pub fn m() void {}',
      '};',
      'pub fn after() void {',
      '    const Local = struct { pub fn inner() void {} };',
      '    _ = Local;',
      '}',
    ].join('\n')
    expect(rows(src)).toEqual(['.pick', '.Inline', '.maybe', 'maybe.real', '.tail', '.Plain', 'Plain.m', '.after'])
  })

  it('does not carry a function name past its end into a later container', () => {
    const src = ['pub fn f() void {}', 'const X = blk: {', '    break :blk struct { pub fn g() void {} };', '};', 'pub fn h() void {}'].join('\n')
    expect(rows(src)).toEqual(['.f', '.X', '.h'])
  })
})
