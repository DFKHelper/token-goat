import { describe, it, expect } from 'vitest'
import { dockerComposeFilter, kubectlLogsFilter } from '../src/tool_filters/containers.js'

/** A log cut to its ends must still show the error lines the reader ran the command to find. Fixture provenance: FORMAT-DERIVED. Compose lines follow `docker compose logs` output, `service  | message`, https://docs.docker.com/reference/cli/docker/compose/logs/ ; access-log lines follow the combined log format an ingress controller prints, https://nginx.org/en/docs/http/ngx_http_log_module.html . Messages and addresses are invented. */
const compose = (body: string, argv: string[]): string => dockerComposeFilter.apply(body, '', 0, argv).text as string
const klogs = (body: string): string => kubectlLogsFilter.apply(body, '', 0, ['kubectl', 'logs', 'api-7f9c4-xk2mq']).text as string
const count = (text: string, needle: string): number => text.split('\n').filter((l) => l.includes(needle)).length

describe('docker compose logs keeps error lines of a cut service', () => {
  const plain = (n: number): string[] => Array.from({ length: n }, (_, i) => `web  | handled request number ${i} in ${i * 3} ms`)

  it('shows an error line in the middle of 200 service log lines', () => {
    const lines = plain(200)
    lines[100] = 'web  | ERROR: connection to postgres refused (db:5432)'
    const out = compose(lines.join('\n'), ['docker', 'compose', 'logs'])
    expect(out).toContain('connection to postgres refused')
    expect(out).toContain('request number 199')
  })

  it('keeps at most 20 error lines of a service, in their order', () => {
    const lines = plain(200)
    for (let i = 0; i < 40; i++) lines[20 + i] = `web  | ERROR: upstream timeout number ${i}`
    const out = compose(lines.join('\n'), ['docker', 'compose', 'logs'])
    expect(count(out, 'upstream timeout')).toBe(20)
    expect(out.indexOf('timeout number 0')).toBeLessThan(out.indexOf('timeout number 19'))
  })

  it('honours a --tail number the command gives', () => {
    const out = compose(plain(120).join('\n'), ['docker', 'compose', 'logs', '--tail', '120'])
    expect(out).toContain('request number 0 ')
    expect(out).toContain('request number 119')
  })

  it('caps the --tail number at 200', () => {
    const out = compose(plain(300).join('\n'), ['docker', 'compose', 'logs', '--tail=500'])
    expect(out).toContain('request number 299')
    expect(out).toContain('request number 100 ')
    expect(out).not.toContain('request number 99 ')
  })

  it('leaves 500 plain lines as short as before', () => {
    const out = compose(plain(500).join('\n'), ['docker', 'compose', 'logs'])
    expect(out.split('\n')).toHaveLength(11)
  })
})

describe('kubectl logs keeps error lines between the head and the tail', () => {
  const plain = (n: number): string[] => Array.from({ length: n }, (_, i) => `INFO served page ${i} for tenant-${i * 7}`)

  it('shows an error line in the middle of 300 log lines', () => {
    const lines = plain(300)
    lines[150] = 'ERROR: payment gateway returned HTTP 502 for order 8841'
    const out = klogs(lines.join('\n'))
    expect(out).toContain('payment gateway returned HTTP 502')
  })

  it('keeps at most 20 such error lines', () => {
    const lines = plain(300)
    for (let i = 0; i < 50; i++) lines[60 + i] = `ERROR: worker crashed number ${i}`
    const out = klogs(lines.join('\n'))
    expect(count(out, 'worker crashed')).toBe(20)
  })

  it('leaves requests answered with a 5xx status out of the fold, at most 20', () => {
    const access = (i: number, status: number): string => `10.0.0.${i} - - [01/Jan/2026:00:00:00 +0000] "GET /orders/${i} HTTP/1.1" ${status} 512 "-" "curl/8.5"`
    const lines = [
      ...plain(20),
      ...Array.from({ length: 25 }, (_, i) => access(i, 503)),
      ...Array.from({ length: 15 }, (_, i) => access(100 + i, 200)),
    ]
    const out = klogs(lines.join('\n'))
    expect(count(out, '" 503 ')).toBe(20)
    expect(out).toContain('20 HTTP access log lines collapsed')
  })

  it('leaves 500 plain lines as short as before', () => {
    const out = klogs(plain(500).join('\n'))
    expect(out.split('\n')).toHaveLength(81)
  })
})
