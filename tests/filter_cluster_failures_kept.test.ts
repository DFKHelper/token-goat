import { describe, it, expect } from 'vitest'
import { filterByName } from '../src/tool_filters/index.js'

/** Cluster and container filters must not hide the row or the line the command was run to find. Fixture provenance: FORMAT-DERIVED. Table columns and the READY `ready/desired` cell follow kubectl's own pod and job printers (https://github.com/kubernetes/kubernetes/blob/master/pkg/printers/internalversion/printers.go, `printPod` and `printJob`); log and compose lines follow `docker compose logs` (`service  | message`) and the combined access-log format. Names are invented. */
function kubectl(body: string, argv: string[]): string {
  const filter = filterByName('kubectl')
  expect(filter).not.toBeNull()
  return filter?.apply(body, '', 0, argv).text as string
}

const PODS_HEADER = 'NAME                        READY   STATUS      RESTARTS   AGE'
const healthyPod = (i: number): string => `web-${String(i).padStart(3, '0')}-abcde        1/1     Running     0          4d`

describe('kubectl get keeps rows whose READY column is short', () => {
  it('shows a pod with none of its one container ready, row 15 of 20', () => {
    const rows = Array.from({ length: 20 }, (_, i) => healthyPod(i))
    rows[14] = 'ledger-5d8f7-q7w2z        0/1     Running     0          3m'
    const out = kubectl([PODS_HEADER, ...rows].join('\n'), ['kubectl', 'get', 'pods'])
    expect(out).toContain('ledger-5d8f7-q7w2z')
    expect(out).toContain('NAME')
  })

  it('does not count a Completed pod as unhealthy', () => {
    const rows = Array.from({ length: 20 }, (_, i) => healthyPod(i))
    rows[14] = 'migrate-28821-abcde       0/1     Completed   0          3m'
    const out = kubectl([PODS_HEADER, ...rows].join('\n'), ['kubectl', 'get', 'pods'])
    expect(out).not.toContain('migrate-28821-abcde')
    expect(out).not.toContain('not-ready')
  })

  it('reads only the READY column, never a ratio in another column', () => {
    const header = 'NAME           STATUS    COMPLETIONS   DURATION   AGE'
    const rows = Array.from({ length: 20 }, (_, i) => `batch-${String(i).padStart(2, '0')}       Complete  1/1           5s         2d`)
    rows[14] = 'batch-slow       Running   0/1           3m         3m'
    const out = kubectl([header, ...rows].join('\n'), ['kubectl', 'get', 'jobs'])
    expect(out).not.toContain('batch-slow')
  })

  it('cuts each table of a multi-table listing with its own header', () => {
    const podRows = Array.from({ length: 20 }, (_, i) => healthyPod(i))
    const depHeader = 'NAME        READY   UP-TO-DATE   AVAILABLE   AGE'
    const depRows = Array.from({ length: 20 }, (_, i) => `dep-${String(i).padStart(2, '0')}      1/1     1            1           9d`)
    depRows[14] = 'dep-broken    1/3     3            1           9d'
    const body = [[PODS_HEADER, ...podRows].join('\n'), [depHeader, ...depRows].join('\n')].join('\n\n')
    const out = kubectl(body, ['kubectl', 'get', 'pods,deployments'])
    expect(out).toContain('dep-broken')
    expect(out).toContain(depHeader)
    expect(out).toContain(PODS_HEADER)
    // The second header must not have been treated as a row of the first table.
    expect(out.split('\n').filter((l) => l === depHeader)).toHaveLength(1)
  })

  it('counts every not-ready row in the note and shows at least 30 of them', () => {
    const rows = Array.from({ length: 100 }, (_, i) => healthyPod(i))
    for (let i = 0; i < 45; i++) rows[i * 2] = `bad-${String(i).padStart(3, '0')}-abcde        0/1     Running     0          1m`
    const out = kubectl([PODS_HEADER, ...rows].join('\n'), ['kubectl', 'get', 'pods'])
    expect(out.split('\n').filter((l) => l.startsWith('bad-')).length).toBeGreaterThanOrEqual(30)
    expect(out).toContain('45 rows')
  })

  it('leaves a listing of 200 healthy pods as short as before', () => {
    const rows = Array.from({ length: 200 }, (_, i) => healthyPod(i))
    const out = kubectl([PODS_HEADER, ...rows].join('\n'), ['kubectl', 'get', 'pods'])
    expect(out.split('\n')).toHaveLength(12)
    expect(out).toContain('190 more rows')
    expect(out).not.toContain('not-ready')
  })
})
