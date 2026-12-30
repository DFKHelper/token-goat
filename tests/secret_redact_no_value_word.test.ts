// Provenance: HAND-DERIVED. Every value is made up; the inputs are written from the brief's cases, not read off the matcher.
import { describe, expect, it } from 'vitest'
import { redactSecrets } from '../src/secret_redact.js'

const MASK = '[REDACTED:generic_secret_assignment]'
const tail = 'x9f2' + 'kq7'

describe('a bare None, null, true, false or undefined after a secret-named key stays readable', () => {
  it.each([
    'password=None, timeout=5',
    'password=None,\ntimeout=5',
    'password = None',
    'password: false',
    'secret=undefined',
    'api_key=null\nnext=1',
    'config = {"password": true}',
    'opts = [password=None]',
    'let hasToken = false',
    'token=null, retries=3',
    'token: true',
    'auth_token=None; other=1',
    'password=None&timeout=5',
  ])('shows %j', (input) => {
    const { text, count } = redactSecrets(input)
    expect(text).toBe(input)
    expect(count).toBe(0)
  })
})

describe('a value that merely starts with one of those words, or holds more than the word, stays hidden', () => {
  it.each([
    ['password=None' + tail, 'None' + tail],
    ['password=nullable' + tail, 'nullable' + tail],
    ['password=true-' + tail, 'true-' + tail],
    ['password=false.' + tail, 'false.' + tail],
    ['password=None,' + tail, 'None,' + tail],
    ['password=None;' + tail, 'None;' + tail],
    ['password=None:' + tail, 'None:' + tail],
    ['password=None&' + tail, 'None&' + tail],
    ['password=None#' + tail, 'None#' + tail],
    ['token=null' + tail, 'null' + tail],
    ['token=undefined' + tail, 'undefined' + tail],
    ['let hasToken = true' + tail, 'true' + tail],
    ['secret=false,' + tail, 'false,' + tail],
  ])('hides %s', (input, secret) => {
    const { text, count } = redactSecrets(input)
    expect(text).not.toContain(secret)
    expect(text).toContain(MASK)
    expect(count).toBeGreaterThan(0)
  })

  it.each([
    ['password="None"', 'None'],
    ["password='true'", 'true'],
    ['password="false"', 'false'],
    ['"password": "null"', 'null'],
    ['token="undefined"', 'undefined'],
    ['password="None' + tail + '"', 'None' + tail],
  ])('hides the quoted %s', (input, secret) => {
    const { text } = redactSecrets(input)
    expect(text).not.toContain(secret)
    expect(text).toContain(MASK)
  })
})

describe('long hostile input costs about the same per character as short input', () => {
  it('leaves a long run of the word and separators in the same size class', () => {
    const unit = 'password=None,' + 'None,'.repeat(40)
    const small = redactSecrets(unit.repeat(20))
    const large = redactSecrets(unit.repeat(200))
    // The output is the input with the masked spans replaced, so its size grows linearly with the input.
    expect(large.text.length / small.text.length).toBeLessThan(11)
    expect(large.count).toBe(small.count * 10)
  })
})
