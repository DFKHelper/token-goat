import { describe, expect, it } from 'vitest'
import { DockerComposeFilter, HelmFilter, KubectlLogsFilter } from '../src/tool_filters/containers.js'
import { selectFilter } from '../src/tool_filters/dispatch.js'

// Provenance, all HAND-DERIVED: the output shapes are written from the documented formats of `helm list -o yaml` (a list of maps with name, namespace, revision, updated, status, chart, app_version) and of `docker compose exec` (the inner program's stdout is passed through as it is), not from the filters' own matchers.

function helmYaml(count: number): string {
  const out: string[] = []
  for (let i = 1; i <= count; i++) {
    out.push(`- app_version: 1.${i}.0`, `  chart: app-${i}-0.1.${i}`, `  name: release-${i}`, '  namespace: default', `  revision: "${i}"`, `  status: ${i === 7 ? 'failed' : 'deployed'}`, '  updated: 2026-12-01 10:00:00 +0000 UTC')
  }
  return out.join('\n') + '\n'
}

function helmTable(count: number): string {
  const rows = ['NAME\tNAMESPACE\tREVISION\tUPDATED\tSTATUS\tCHART\tAPP VERSION']
  for (let i = 1; i <= count; i++) rows.push(`release-${i}\tdefault\t1\t2026-12-01 10:00:00 +0000 UTC\tdeployed\tapp-0.1.${i}\t1.${i}.0`)
  return rows.join('\n') + '\n'
}

describe('HelmFilter leaves structured output alone', () => {
  const f = new HelmFilter()
  const spellings: ReadonlyArray<readonly string[]> = [
    ['helm', 'list', '-o', 'yaml'],
    ['helm', 'list', '--output', 'yaml'],
    ['helm', 'list', '--output=yaml'],
    ['helm', 'list', '-oyaml'],
    ['helm', 'list', '-A', '-o=yaml'],
  ]
  for (const argv of spellings) {
    it(`${argv.join(' ')}: twelve releases keep every name and status together`, () => {
      const yaml = helmYaml(12)
      const out = f.apply(yaml, '', 0, [...argv]).text
      expect(out).toBe(yaml)
    })
  }
  it('helm list -o json passes through', () => {
    const json = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ name: `release-${i + 1}`, status: 'deployed' })), null, 2) + '\n'
    expect(f.apply(json, '', 0, ['helm', 'list', '-o', 'json']).text).toBe(json)
  })
  it('the table form is still shortened', () => {
    const out = f.apply(helmTable(30), '', 0, ['helm', 'list']).text
    expect(out).toContain('token-goat')
    expect(out).not.toContain('release-30\t')
  })
  it('a table asked for with -o table is still shortened', () => {
    const out = f.apply(helmTable(30), '', 0, ['helm', 'list', '-o', 'table']).text
    expect(out).toContain('token-goat')
  })
})

// HAND-DERIVED: helm 3 `install`/`upgrade`/`status -o json|yaml` print the release object (name, info.status, info.description, info.notes, chart, manifest, version, namespace) as one document, and `get values|manifest|notes|all` print the stored text; none of it is a table to cut.
describe('HelmFilter lets a release document through whole', () => {
  const f = new HelmFilter()
  const releaseYaml = [
    'apiVersion: v1', 'chart:', '  metadata:', '    name: app', '    version: 0.1.0', 'info:', '  description: Install complete', '  first_deployed: "2026-12-01T10:00:00Z"', '  last_deployed: "2026-12-01T10:00:00Z"',
    '  notes: |', '    NOTES:', '    1. Get the application URL by running these commands:', '    export POD_NAME=app-0', '', '  status: deployed',
    'manifest: |', '  ---', '  # Source: app/templates/service.yaml', '  apiVersion: v1', '  kind: Service', '  metadata:', '    name: app',
    'name: app', 'namespace: default', 'version: 1',
  ].join('\n') + '\n'
  const releaseJson = JSON.stringify({ name: 'app', info: { status: 'deployed', description: 'Install complete', notes: 'NOTES:\n1. Get the URL\n' }, chart: { metadata: { name: 'app', version: '0.1.0' } }, manifest: '---\nkind: Service\n', version: 1, namespace: 'default' }, null, 2) + '\n'
  const forms: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['yaml', ['helm', 'install', 'app', './chart', '-o', 'yaml']],
    ['yaml', ['helm', 'upgrade', '--install', 'app', './chart', '--output=yaml']],
    ['yaml', ['helm', 'status', 'app', '-o', 'yaml']],
    ['json', ['helm', 'install', 'app', './chart', '-o', 'json']],
    ['json', ['helm', 'upgrade', 'app', './chart', '-ojson']],
    ['json', ['helm', 'status', 'app', '--output', 'json']],
    ['json', ['helm', 'get', 'all', 'app', '-o', 'json']],
    ['yaml', ['helm', 'get', 'values', 'app', '-o', 'yaml']],
  ]
  for (const [kind, argv] of forms) {
    it(`${argv.join(' ')}: the ${kind} document is returned byte for byte`, () => {
      const doc = kind === 'yaml' ? releaseYaml : releaseJson
      expect(f.apply(doc, '', 0, [...argv]).text).toBe(doc)
    })
  }
})

describe('docker compose exec and run are not service logs', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `open|${i + 1}`).join('\n') + '\n'
  const compose = new DockerComposeFilter()
  const claimed: ReadonlyArray<readonly string[]> = [
    ['docker', 'compose', 'exec', 'db', 'psql', '-c', 'select 1'],
    ['docker', 'compose', 'run', '--rm', 'db', 'psql'],
    ['docker', 'compose', '-f', 'ci.yml', 'exec', 'db', 'psql'],
    ['docker', 'compose', '-p', 'demo', 'run', 'db', 'psql'],
    ['docker', 'compose', '--profile', 'dev', 'exec', '-T', 'db', 'psql'],
    ['docker', 'compose', '--file=ci.yml', 'exec', 'db', 'psql'],
    ['docker-compose', 'exec', 'db', 'psql'],
    ['docker-compose', '-f', 'ci.yml', 'run', 'db', 'psql'],
  ]
  for (const argv of claimed) {
    it(`${argv.join(' ')}: the filter does not match and 60 rows survive in order`, () => {
      expect(compose.matches([...argv])).toBe(false)
      const sel = selectFilter([...argv])
      const out = sel === null ? rows : sel.apply(rows, '', 0, [...argv]).text
      expect(out).toBe(rows)
    })
  }
  const still: ReadonlyArray<readonly string[]> = [
    ['docker', 'compose', 'logs'],
    ['docker', 'compose', 'up'],
    ['docker', 'compose', 'build'],
    ['docker', 'compose', '-f', 'ci.yml', 'logs', 'web'],
    ['docker', 'compose', '-p', 'demo', 'up', '-d'],
    ['docker-compose', 'build'],
  ]
  for (const argv of still) {
    it(`${argv.join(' ')}: still filtered by the compose filter`, () => {
      expect(compose.matches([...argv])).toBe(true)
    })
  }
  it('compose logs still regroups service rows', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `web-1  | line ${i + 1}`).join('\n')
    const out = compose.apply(lines, '', 0, ['docker', 'compose', 'logs']).text
    expect(out).toContain('elided')
  })
})

describe('kubectl logs shows stderr beside a short log', () => {
  const f = new KubectlLogsFilter()
  const warning = 'Warning: ' + 'container "app" is waiting to start: image pull is slow; '.repeat(7)
  it('a 400-byte warning beside ten log lines is shown', () => {
    expect(warning.length).toBeGreaterThanOrEqual(400)
    const logs = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const out = f.apply(logs, warning, 0, ['kubectl', 'logs', 'my-pod']).text
    expect(out).toContain('line 10')
    expect(out).toContain(warning.trim())
  })
  it('a log with nothing on stderr is returned as before', () => {
    const logs = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    expect(f.apply(logs, '', 0, ['kubectl', 'logs', 'my-pod']).text).toBe(logs)
  })
})
