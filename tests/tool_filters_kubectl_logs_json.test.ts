// KubectlLogsFilter must keep every log line that follows a multi-line JSON object: the object is folded only when its braces closed, so an error line after it is never swallowed.
//
// Provenance: HAND-DERIVED. The objects are the pretty-printed form a pod prints when its app calls JSON.stringify(obj, null, 2) or Python json.dumps(obj, indent=2); the surrounding lines are RFC 3339 timestamped log lines as `kubectl logs` relays them.

import { describe, expect, it } from 'vitest'
import { KubectlLogsFilter } from '../src/tool_filters/containers.js'

function run(lines: string[]): string {
  return new KubectlLogsFilter().apply(lines.join('\n'), '', 0, ['kubectl', 'logs', 'web-1']).text
}

function request(n: number): string[] {
  return [
    '{',
    '  "level": "info",',
    `  "msg": "request ${n}",`,
    '  "req": {',
    '    "method": "GET",',
    `    "url": "/orders/${n}"`,
    '  }',
    '}',
  ]
}

function steps(from: number, to: number): string[] {
  const out: string[] = []
  for (let i = from; i <= to; i++) out.push(`2026-12-28T02:00:${String(i).padStart(2, '0')}Z INFO step ${i} finished`)
  return out
}

describe('KubectlLogsFilter keeps lines after a JSON object', () => {
  it('keeps the error lines that follow two nested objects, and folds both objects', () => {
    const out = run([
      '2026-12-28T02:00:00Z INFO boot',
      ...request(1),
      ...request(2),
      ...steps(1, 49),
      '2026-12-28T02:01:00Z ERROR database connection refused',
      '2026-12-28T02:01:01Z FATAL shutting down',
    ])
    expect(out).toContain('ERROR database connection refused')
    expect(out).toContain('FATAL shutting down')
    expect(out).toContain('step 49 finished')
    expect(out).toContain('JSON blob 8 lines collapsed: msg="request 1"')
    expect(out).toContain('JSON blob 8 lines collapsed: msg="request 2"')
  })

  it('prints an object cut off at the end of the log whole', () => {
    const cut = request(9).slice(0, 6)
    const out = run(['2026-12-28T02:00:00Z INFO boot', ...steps(1, 49), ...cut])
    expect(out).not.toContain('JSON blob')
    expect(out).toContain('"url": "/orders/9"')
    expect(out).toContain('"msg": "request 9",')
  })

  it('does not fold a log line that only starts with a brace', () => {
    const out = run([
      '2026-12-28T02:00:00Z INFO boot',
      ...steps(1, 49),
      '{shard 3} lost connection, retrying {',
      '2026-12-28T02:01:00Z INFO retry 1',
      '2026-12-28T02:01:01Z INFO retry 2',
      '2026-12-28T02:01:02Z INFO retry 3',
      '2026-12-28T02:01:03Z INFO retry 4',
      '2026-12-28T02:01:04Z INFO retry 5',
      '2026-12-28T02:01:05Z ERROR giving up',
    ])
    expect(out).not.toContain('JSON blob')
    expect(out).toContain('{shard 3} lost connection, retrying {')
    expect(out).toContain('ERROR giving up')
  })

  it('does not count a brace inside a JSON string', () => {
    const obj = ['{', '  "level": "warn",', '  "msg": "template {name opened",', '  "a": 1,', '  "b": 2,', '  "c": 3', '}']
    const out = run(['2026-12-28T02:00:00Z INFO boot', ...obj, ...steps(1, 49), '2026-12-28T02:01:00Z ERROR after the object'])
    expect(out).toContain('JSON blob 7 lines collapsed: msg="template {name opened"')
    expect(out).toContain('ERROR after the object')
  })
})
