/** A declaration written over several lines keeps its whole range, and the declaration after it keeps its own. HAND-DERIVED fixtures: each sample is a small file written for this test from the Solidity events and errors grammar (Solidity docs, "Contracts > Events"), the Thrift IDL service grammar (Apache Thrift IDL docs, "Services"), the WGSL module-scope declaration grammar (W3C WGSL, "Module-scope Variables") and Metal and HLSL attribute syntax (Metal Shading Language spec "Attributes", HLSL docs "Attributes"); ranges are counted by hand from the sample lines. */
import { describe, expect, it } from 'vitest'

import { extractSolidity } from '../src/languages/solidity.js'
import { extractThrift } from '../src/languages/thrift.js'
import { extractCShader, extractWgsl } from '../src/languages/shader.js'

type Row = { name: string; lineStart: number; lineEnd: number }

function spans(symbols: readonly Row[]): string[] {
  return symbols.map((s) => `${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('Solidity wrapped events, errors and value types', () => {
  it('keeps each declaration whole and the next one apart', () => {
    const src = [
      'contract A {',
      '    event Created(',
      '        uint256 indexed id,',
      '        address seller',
      '    );',
      '    event Ping(uint256 id);',
      '    error Bad(',
      '        uint256 code',
      '    );',
      '    function f() external {}',
      '}',
      'type Price is',
      '    uint256;',
      'type Plain is uint256;',
    ].join('\n')
    const { symbols } = extractSolidity(src, 'a.sol')
    expect(spans(symbols)).toEqual(['A:1-11', 'Created:2-5', 'Ping:6-6', 'Bad:7-9', 'f:10-10', 'Price:12-13', 'Plain:14-14'])
  })
})

describe('Thrift wrapped methods and constants', () => {
  it('ends a method where its brackets close, throws list included', () => {
    const src = [
      'service Store {',
      '  string get(1: string key),',
      '  void put(',
      '    1: string key,',
      '    2: string value',
      '  ) throws (1: Oops o),',
      '  i32 size()',
      '    throws (1: Oops o),',
      '  void ping()',
      '}',
      'const map<string, i32> LIMITS = {',
      '  "a": 1,',
      '  "b": 2',
      '}',
      'const i32 ONE = 1',
    ].join('\n')
    const { symbols } = extractThrift(src, 'a.thrift')
    expect(spans(symbols)).toEqual(['Store:1-10', 'get:2-2', 'put:3-6', 'size:7-8', 'ping:9-9', 'LIMITS:11-14', 'ONE:15-15'])
  })

  it('does not pull a following method into one whose brackets never close before it', () => {
    const src = ['service S {', '  void a(1: i32 x,', '  void b()', '}'].join('\n')
    const { symbols } = extractThrift(src, 'b.thrift')
    expect(spans(symbols).slice(1)).toEqual(['a:2-2', 'b:3-3'])
  })
})

describe('WGSL wrapped module-scope declarations', () => {
  it('keeps const, override and alias whole and one-line ones as they were', () => {
    const src = [
      'const sizes = array<u32, 3>(',
      '  1u,',
      '  2u,',
      '  3u',
      ');',
      'alias V = vec3<f32>;',
      '@group(0) @binding(0)',
      'var<uniform> u: Params;',
      'override scale: f32 =',
      '  2.0;',
      '@group(0) @binding(1) var<uniform> w: Params;',
      'fn main() {',
      '}',
    ].join('\n')
    const { symbols } = extractWgsl(src, 'a.wgsl')
    expect(spans(symbols)).toEqual(['sizes:1-5', 'V:6-6', 'u:8-8', 'scale:9-10', 'w:11-11', 'main:12-13'])
  })
})

describe('C-style shader attributes on a header line', () => {
  it('names the function after its own name and lists no parameter attribute', () => {
    const src = [
      '[[vertex]] VertexOut vertexMain(uint id [[vertex_id]],',
      '                                constant Uniforms &u [[buffer(0)]]) {',
      '  return {};',
      '}',
      '[numthreads(8, 8, 1)] void OneLine(uint3 t : SV_DispatchThreadID) {',
      '}',
      'vertex float4 plain(uint id [[vertex_id]],',
      '                    device float *p [[buffer(1)]]) {',
      '}',
    ].join('\n')
    const { symbols } = extractCShader(src, 'a.metal')
    expect(spans(symbols)).toEqual(['vertexMain:1-4', 'OneLine:5-6', 'plain:7-9'])
  })

  it('lists no function for a parameter line that opens inside an attribute', () => {
    const src = ['float4 odd(', '  constant Uniforms &u [[buffer(0)]]', ') {', '}'].join('\n')
    const { symbols } = extractCShader(src, 'b.metal')
    expect(symbols.map((s) => s.name)).toEqual(['odd'])
  })
})
