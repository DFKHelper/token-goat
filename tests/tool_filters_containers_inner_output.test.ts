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
