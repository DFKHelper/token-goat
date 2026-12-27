// kubectl describe keeps every line it does not name as noise, and counts what it drops (w197 case 4).

import { describe, expect, it } from 'vitest'

import { KubectlFilter } from '../src/tool_filters/index.js'

function run(text: string, argv: string[]): string {
  return new KubectlFilter().apply(text, '', 0, argv).text
}

// PROVENANCE FORMAT-DERIVED: labels from kubernetes/kubectl pkg/describe/describe.go (describeService prints Endpoints, Port and TargetPort; describeNode prints Taints; describeContainers prints Liveness); no cluster was available to capture one.
describe('kubectl describe keeps lines it has no reason to drop', () => {
  it('keeps a service Endpoints, Port and TargetPort', () => {
    const text = [
      'Name:              web',
      'Namespace:         prod',
      'Type:              ClusterIP',
      'IP:                10.96.0.10',
      'Port:              http  80/TCP',
      'TargetPort:        8080/TCP',
      'Endpoints:         <none>',
      'Session Affinity:  None',
      'Events:            <none>',
    ].join('\n')
    const out = run(text, ['kubectl', 'describe', 'svc', 'web'])
    expect(out).toContain('Endpoints:         <none>')
    expect(out).toContain('Port:              http  80/TCP')
    expect(out).toContain('TargetPort:        8080/TCP')
  })

  it('keeps node Taints and pod Liveness', () => {
    const text = [
      'Name:               node-1',
      'Taints:             dedicated=gpu:NoSchedule',
      'Unschedulable:      false',
      'Name:         pod-a',
      'Containers:',
      '  app:',
      '    Image:          nginx:1.27',
      '    Liveness:       http-get http://:8080/healthz delay=10s timeout=1s period=10s #success=1 #failure=3',
    ].join('\n')
    const out = run(text, ['kubectl', 'describe', 'node,pod'])
    expect(out).toContain('Taints:             dedicated=gpu:NoSchedule')
    expect(out).toContain('Liveness:       http-get')
  })

  it('counts the noise it does drop in a note', () => {
    const text = [
      'Name:         pod-a',
      'Namespace:    default',
      'Mounts:',
      '  /var/run/secrets from kube-api-access (ro)',
      '  /data from vol (rw)',
      'Session Affinity:  None',
      'Status:       Running',
    ].join('\n')
    const out = run(text, ['kubectl', 'describe', 'pod', 'pod-a'])
    expect(out).not.toContain('/data from vol')
    expect(out).toMatch(/\[token-goat: 4 lines elided \(Mounts, Session Affinity\)\]/)
    expect(out).toContain('Status:       Running')
  })

  it('keeps a field it has never heard of', () => {
    const text = ['Name:   pod-a', 'Zorp Level:  high', 'Status:  Running'].join('\n')
    expect(run(text, ['kubectl', 'describe', 'pod', 'pod-a'])).toContain('Zorp Level:  high')
  })
})
