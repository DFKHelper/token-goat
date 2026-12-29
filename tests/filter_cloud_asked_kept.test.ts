// Ansible and Terraform keep what the command was run to get (w397 cases 3 and 4). Every case goes through `apply` as the shipped path does. PROVENANCE FORMAT-DERIVED: the `ok: [host] => {` line and its JSON payload follow ansible/ansible lib/ansible/plugins/callback/default.py at tag v2.17.0 (https://raw.githubusercontent.com/ansible/ansible/v2.17.0/lib/ansible/plugins/callback/default.py, v2_runner_on_ok: `msg += " => %s" % self._dump_results(...)`); the values are invented. PROVENANCE FORMAT-DERIVED: `terraform state show ADDR` prints `# ADDR:` then a `resource "type" "name" {` block of attributes, rendered by internal/command/state_show.go lines 153-161 (jsonformat.Renderer) of hashicorp/terraform v1.9.8 (https://raw.githubusercontent.com/hashicorp/terraform/v1.9.8/internal/command/state_show.go); `state list` prints one address per line; `will be destroyed`, `must be replaced` and `Plan: N to add, N to change, N to destroy.` follow internal/command/jsonformat/plan.go of the same tag, as pinned in tests/tool_filters_cloud_plan_headers.test.ts; the values are invented, no run could be captured without a provider and credentials.

import { describe, expect, it } from 'vitest'
import { filterByName } from '../src/tool_filters/index.js'

function run(name: string, stdout: string, argv: string[], exitCode = 0, stderr = ''): string {
  const filter = filterByName(name)
  expect(filter).not.toBeNull()
  return filter?.apply(stdout, stderr, exitCode, argv).text as string
}

describe('ansible keeps a payload of up to 10 lines', () => {
  const play = (tasks: string[][]): string => ['PLAY [web] *****', ...tasks.flat(), 'PLAY RECAP *****', 'web1 : ok=3 changed=0 unreachable=0 failed=0 skipped=0'].join('\n')
  const debugTask = (body: string[]): string[] => ['TASK [debug] *****', 'ok: [web1] => {', ...body, '}', '']
  const argv = ['ansible-playbook', 'site.yml']

  it('keeps the message of a debug task and does not say a payload was elided', () => {
    const out = run('ansible', play([debugTask(['    "msg": "Deploying build 4821 to web1"'])]), argv)
    expect(out).toContain('"msg": "Deploying build 4821 to web1"')
    expect(out).toContain('ok: [web1] => {')
    expect(out).not.toMatch(/payload.*elided/)
  })

  it('keeps a payload of 10 lines whole', () => {
    const body = Array.from({ length: 10 }, (_, i) => `    "line_${i}": "value ${i}",`)
    const out = run('ansible', play([debugTask(body)]), argv)
    for (const ln of body) expect(out).toContain(ln)
    expect(out).not.toMatch(/payload.*elided/)
  })

  it('elides a payload of 11 lines and counts only the payloads really left out', () => {
    const big = Array.from({ length: 11 }, (_, i) => `    "big_${i}": "value ${i}",`)
    const out = run('ansible', play([debugTask(['    "msg": "small one"']), debugTask(big)]), argv)
    expect(out).toContain('"msg": "small one"')
    expect(out).not.toContain('big_0')
    expect(out).toContain('1 verbose payload elided')
    expect(out).not.toContain('2 verbose payloads elided')
  })

  it('keeps a short payload that a failure line cuts off, and the failure', () => {
    const out = run('ansible', ['TASK [debug] *****', 'ok: [web1] => {', '    "msg": "before"', 'fatal: [web2]: FAILED! => {"msg": "boom"}', 'PLAY RECAP *****', 'web2 : failed=1'].join('\n'), argv)
    expect(out).toContain('"msg": "before"')
    expect(out).toContain('fatal: [web2]: FAILED!')
  })
})

describe('terraform state show and state list', () => {
  const attrs = (n: number): string[] => Array.from({ length: n }, (_, i) => `    attr_${String(i).padStart(2, '0')} = "value-${i}"`)
  const stateShow = (n: number): string => ['# aws_instance.web:', 'resource "aws_instance" "web" {', '    id = "i-0abc1234"', ...attrs(n), '    private_ip = (sensitive value)', '}', ''].join('\n')

  it('passes one resource shown by its address whole, 40 attributes', () => {
    const out = run('terraform', stateShow(40), ['terraform', 'state', 'show', 'aws_instance.web'])
    for (const ln of attrs(40)) expect(out).toContain(ln)
    expect(out).toContain('private_ip = (sensitive value)')
    expect(out).not.toMatch(/collapsed \d+ attribute lines/)
  })

  it('passes the same resource whole behind a global option and a flag', () => {
    const out = run('terraform', stateShow(40), ['terraform', '-chdir=infra', 'state', 'show', '-no-color', 'aws_instance.web'])
    for (const ln of attrs(40)) expect(out).toContain(ln)
  })

  it('shows 100 addresses of a state list and cuts the rest with a count', () => {
    const addrs = Array.from({ length: 100 }, (_, i) => `aws_instance.web[${i}]`)
    expect(run('terraform', addrs.join('\n'), ['terraform', 'state', 'list']).split('\n').filter((l) => l.startsWith('aws_instance')).length).toBe(100)
    const more = Array.from({ length: 250 }, (_, i) => `aws_instance.web[${i}]`)
    const out = run('terraform', more.join('\n'), ['terraform', 'state', 'list'])
    expect(out.split('\n').filter((l) => l.startsWith('aws_instance')).length).toBe(100)
    expect(out).toContain('150 more lines elided')
  })
})

describe('terraform keeps what a long destroy, test or run-all plan says it will do', () => {
  const filler = (n: number, tag: string): string[] => Array.from({ length: n }, (_, i) => `  ~ ${tag}_${i} = "old" -> "new"`)
  const lines = [
    'Terraform will perform the following actions:',
    ...filler(15, 'head'),
    '  # aws_db_instance.prod must be replaced',
    ...filler(15, 'mid_a'),
    '  # aws_instance.old (deposed object 1a2b3c4d) will be destroyed',
    ...filler(15, 'mid_b'),
    '[app] Plan: 1 to add, 0 to change, 1 to destroy.',
    ...filler(15, 'mid_c'),
    '[db] Plan: 0 to add, 2 to change, 3 to destroy.',
    ...filler(30, 'tail'),
  ].join('\n')

  it.each([
    ['destroy', ['terraform', 'destroy']],
    ['test', ['terraform', 'test']],
    ['run-all plan', ['terragrunt', 'run-all', 'plan']],
  ])('keeps the destroyed and replaced lines and each Plan line of %s', (_label, argv) => {
    const out = run('terraform', lines, argv)
    expect(out).toContain('# aws_db_instance.prod must be replaced')
    expect(out).toContain('# aws_instance.old (deposed object 1a2b3c4d) will be destroyed')
    expect(out).toContain('[app] Plan: 1 to add, 0 to change, 1 to destroy.')
    expect(out).toContain('[db] Plan: 0 to add, 2 to change, 3 to destroy.')
    expect(out).not.toContain('mid_a_3')
    expect(out).toMatch(/\d+ more lines elided/)
  })

  it('still counts only the lines it cut', () => {
    const out = run('terraform', lines, ['terraform', 'destroy'])
    const kept = out.split('\n').filter((l) => l.trim()).length
    const m = /(\d+) more lines elided/.exec(out)
    expect(m).not.toBeNull()
    // 30 head+tail rows with the note line are kept besides the 4 lines pulled out of the middle.
    const nonEmptyTotal = lines.split('\n').filter((l) => l.trim()).length
    expect(Number(m![1]) + (kept - 1)).toBe(nonEmptyTotal)
  })

  it('keeps a plan of 300 refreshed resources as short as it was', () => {
    const refresh = Array.from({ length: 300 }, (_, i) => `aws_instance.web[${i}]: Refreshing state... [id=i-${String(i).padStart(8, '0')}]`)
    const out = run('terraform', [...refresh, '', 'No changes. Your infrastructure matches the configuration.'].join('\n'), ['terraform', 'plan'])
    expect(out.split('\n').length).toBeLessThanOrEqual(6)
    expect(out).toContain('No changes.')
  })
})
