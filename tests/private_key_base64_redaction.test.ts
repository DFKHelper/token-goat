import { describe, expect, it } from 'vitest'
import { redactSecrets } from '../src/secret_redact.js'
import { KubectlFilter } from '../src/tool_filters/containers.js'
import { getBashOutput, storeBashOutputResultSync } from '../src/bash_output_cache.js'

// Provenance, all HAND-DERIVED: `kubectl config view --raw` prints `client-key-data:` and `kubectl get secret -o yaml` prints `tls.key:`, each holding the base64 of the PEM file, one unbroken run in kubectl output and wrapped at 64 or 76 columns where a tool folds it. Each key body is built here at run time from repeated filler (no key material in the repo) and every fixed prefix is recomputed here with Buffer from the PEM header, never typed by hand.

const PRIVATE_HEADERS = ['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'DSA PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'ENCRYPTED PRIVATE KEY']

function pemBase64(label: string, bodyBytes = 300): string {
  const filler = `${label.toLowerCase().replace(/ /g, '-')}-bytes-`
  const body = Buffer.from(filler.repeat(Math.ceil(bodyBytes / filler.length)).slice(0, bodyBytes)).toString('base64')
  const lines = body.match(/.{1,64}/g) ?? []
  const pem = `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
  return Buffer.from(pem).toString('base64')
}

function wrap(run: string, width: number, indent = ''): string {
  return (run.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).map((line) => indent + line).join('\n')
}

const kubectlConfig = (key: string): string => ['users:', '- name: admin', '  user:', '    client-certificate-data: ' + pemBase64('CERTIFICATE', 120), '    client-key-data: ' + key, 'current-context: prod', ''].join('\n')

describe('a private key stored as base64', () => {
  for (const label of PRIVATE_HEADERS) {
    describe(label, () => {
      const run = pemBase64(label)
      const keepProbe = run.slice(40, 60)

      it('is hidden as one run, count 1, with the text around it kept', () => {
        const r = redactSecrets(kubectlConfig(run))
        expect(r.text).not.toContain(keepProbe)
        expect(r.text).toContain('    client-key-data: [REDACTED:private_key_base64]\ncurrent-context: prod')
        expect(r.text).toContain('client-certificate-data: ' + pemBase64('CERTIFICATE', 120))
        expect(r.count).toBe(1)
      })

      it('is hidden when wrapped at 64 and at 76 columns on indented lines', () => {
        for (const width of [64, 76]) {
          const r = redactSecrets(kubectlConfig(wrap(run, width, '      ').trimStart()))
          expect(r.text).not.toContain(run.slice(width + 4, width + 24))
          expect(r.text).not.toContain(run.slice(-30))
          expect(r.text).toContain('current-context: prod')
          expect(r.count).toBe(1)
        }
      })

      it('is hidden in a JSON secret and in a YAML block of tls.key', () => {
        const json = redactSecrets(`{"data": {"tls.crt": "${pemBase64('CERTIFICATE', 90)}", "tls.key": "${run}"}, "kind": "Secret"}`)
        expect(json.text).not.toContain(keepProbe)
        expect(json.text).toContain('"kind": "Secret"')
        expect(json.count).toBe(1)
        const yaml = redactSecrets(`data:\n  tls.key: ${run}\nkind: Secret\n`)
        expect(yaml.text).toBe('data:\n  tls.key: [REDACTED:private_key_base64]\nkind: Secret\n')
      })

      it('is hidden when only a cut of it is present', () => {
        const cut = run.slice(0, 90)
        const r = redactSecrets(`client-key-data: ${cut}`)
        expect(r.text).toBe('client-key-data: [REDACTED:private_key_base64]')
        const cutWrapped = redactSecrets(`client-key-data: ${wrap(run, 64)}\n`.slice(0, 160))
        expect(cutWrapped.text).not.toContain(run.slice(70, 90))
      })

      it('keeps the line count with keepLineCount', () => {
        const text = kubectlConfig(wrap(run, 64))
        const r = redactSecrets(text, undefined, { keepLineCount: true })
        expect(r.text.split('\n').length).toBe(text.split('\n').length)
        expect(r.text).not.toContain(keepProbe)
      })
    })
  }

  it('leaves a certificate, a CA, a public key and a short word line readable', () => {
    const cert = pemBase64('CERTIFICATE', 200)
    const pub = pemBase64('PUBLIC KEY', 200)
    const rsaPub = pemBase64('RSA PUBLIC KEY', 200)
    const text = ['certificate-authority-data: ' + cert, 'client-certificate-data: ' + wrap(cert, 64), 'tls.crt: ' + cert, 'public: ' + pub, 'rsa-public: ' + rsaPub, 'name: Done'].join('\n')
    const r = redactSecrets(text)
    expect(r.text).toBe(text)
    expect(r.count).toBe(0)
  })

  it('does not take the next bare word line for part of an unwrapped key', () => {
    const run = pemBase64('PRIVATE KEY')
    const r = redactSecrets(`client-key-data: ${run}\nDone\nnext\n`)
    expect(r.text).toBe('client-key-data: [REDACTED:private_key_base64]\nDone\nnext\n')
  })

  it('is hidden in the filter output and in the stored copy of kubectl config view --raw', () => {
    const run = pemBase64('RSA PRIVATE KEY')
    const secret = `apiVersion: v1\ndata:\n  tls.key: ${run}\nkind: Secret\n`
    const out = [kubectlConfig(run), secret].join('---\n')
    const filtered = new KubectlFilter().apply(out, '', 0, ['kubectl', 'config', 'view', '--raw']).text
    expect(filtered).not.toContain(run.slice(40, 60))
    expect(filtered).not.toContain(run.slice(-30))
    const stored = storeBashOutputResultSync('kubectl config view --raw # w470-key-b64', out, 0, null)
    const back = getBashOutput(stored.id)
    expect(back).not.toBeNull()
    expect(back?.output).not.toContain(run.slice(40, 60))
    expect(back?.output).not.toContain(run.slice(-30))
    expect(back?.output).toContain('[REDACTED:private_key_base64]')
  })
})

describe('a private key stored as base64 after one or two other bytes', () => {
  // HAND-DERIVED: the base64 of (bytes + PEM text) is computed here with Buffer; a PEM file that starts after a newline, or after a newline and a space, shifts the header off a 3-byte group.
  const pem = (label: string): string => `-----BEGIN ${label}-----\n${(Buffer.from(`${label}-bytes-`.repeat(40)).toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`
  for (const label of PRIVATE_HEADERS) {
    for (const lead of ['\n', ' \n', 'x', '  ', '\t\n']) {
      it(`${label} after ${JSON.stringify(lead)} is hidden as one run`, () => {
        const run = Buffer.from(lead + pem(label)).toString('base64')
        const r = redactSecrets(`client-key-data: ${run}\ncurrent-context: prod`)
        expect(r.text).not.toContain(run.slice(30, 50))
        expect(r.text).not.toContain(run.slice(-30))
        expect(r.text).toContain('current-context: prod')
        expect(r.count).toBe(1)
      })
    }
  }

  it('leaves an ordinary base64 picture and a long identifier alone', () => {
    const picture = Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 37 + 11) % 251)).toString('base64')
    const id = 'a1b2c3d4'.repeat(8)
    const text = `image: ${picture}\nid: ${id}\n`
    expect(redactSecrets(text).text).toContain(picture)
    expect(redactSecrets(text).text).toContain(id)
  })
})
