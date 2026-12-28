/** The two things that happen to text on its way from an editor selection into a chat message: personal data is taken out of it, and what is left is fenced. Both had a hole. The email pattern's domain part let one character class match the separator that follows it, so a long run that never completes an address was re-tried from every position -- quadratic, on the extension host's own thread, with the editor frozen for the duration. And the compressor returned the text unfenced whenever the decoder was not set up, which is the branch a user hits before they have ever installed anything: raw editor content landing between two sentences the composer wrote, with nothing marking where it starts or stops. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { compressText, fencePayload, resetDecoderCheckedForTests, scrubPii } from '../src/extension'

// 'vscode' only exists inside a real extension host; faked wholesale the way decoder_setup.test.ts does. `get` answers every setting with its own default so scrubbing and stats stay on.
const { setStatusBarMessage, showWarningMessage, showInformationMessage, showErrorMessage } = vi.hoisted(() => ({
  setStatusBarMessage: vi.fn(),
  showWarningMessage: vi.fn(),
  showInformationMessage: vi.fn(),
  showErrorMessage: vi.fn(),
}))

vi.mock('vscode', () => ({
  workspace: {
    workspaceFolders: undefined,
    isTrusted: true,
    getConfiguration: () => ({ get: <T>(_key: string, fallback: T): T => fallback, update: vi.fn() }),
  },
  window: { setStatusBarMessage, showWarningMessage, showInformationMessage, showErrorMessage },
  ConfigurationTarget: { Global: 1 },
}))

const runTokenGoat = vi.hoisted(() => vi.fn())
vi.mock('../src/launcher', () => ({
  runTokenGoat,
  assertSafeArgSegment: vi.fn(),
  runGitDiff: vi.fn(),
  resolveNodeExecutable: vi.fn(),
  resolveTokenGoatEntrypoint: vi.fn(),
}))

afterEach(() => {
  vi.clearAllMocks()
  resetDecoderCheckedForTests()
})

/** What one scrub of `text` costs: averaged over `runs`, and the cheapest of `batches` such averages. Taken off the high-resolution clock because the assertion is a ratio and a `Date.now()` scrub of the smaller input measures 0 or 1 ms; the cheapest batch rather than one batch because the smaller input costs under a tenth of a millisecond, so a single collector pause or preemption landing in it moved the ratio past its bound on a shared macOS runner. Noise only ever adds time, so the minimum is the estimate it touches least. */
function scrubMillis(text: string, runs: number, batches = 7): number {
  let cheapest = Infinity
  for (let b = 0; b < batches; b++) {
    const started = performance.now()
    for (let i = 0; i < runs; i++) scrubPii(text)
    cheapest = Math.min(cheapest, (performance.now() - started) / runs)
  }
  return cheapest
}

describe('scrubbing personal data out of a selection', () => {
  it('still finds the addresses it is there to find', () => {
    const scrubbed = scrubPii('mail bob.smith+tag@example.co.uk and a@b.io about it')
    expect(scrubbed.text).toBe('mail [email removed] and [email removed] about it')
    expect(scrubbed.redactions, 'the count travels with the text it describes, not in a module global').toBe(2)
  })

  it('leaves text that only looks like an address alone', () => {
    expect(scrubPii('write to nobody@ or @nowhere.com')).toEqual({ text: 'write to nobody@ or @nowhere.com', redactions: 0 })
  })

  it('takes the other three kinds out too, so the bounded pattern did not narrow the sweep', () => {
    const scrubbed = scrubPii('ssn 123-45-6789 card 4111 1111 1111 1111 tel 555-867-5309')
    expect(scrubbed.text).toContain('[id-number removed]')
    expect(scrubbed.text).toContain('[card-number removed]')
    expect(scrubbed.text).toContain('[phone removed]')
    expect(scrubbed.redactions).toBe(3)
  })

  it('takes the whole address or none of it, never the tail of one beside a notice saying it went', () => {
    // A local part past the bound used to re-anchor inside itself and match only its last 64 characters, so the first characters of a real address shipped intact, immediately left of the marker claiming it had been removed. That is worse than a miss: a miss is visible.
    const scrubbed = scrubPii(`mail ${'b'.repeat(70)}@example.com now`)
    expect(scrubbed.text).not.toContain('bb')
    expect(scrubbed.text).toContain('[email removed]')
  })

  it('costs the same per character however long the near-match run is', () => {
    // HAND-DERIVED from the pattern's shape, not from any output of it: `a-` repeated is a domain label that never reaches a dot, so every starting position is a partial match that fails at the end of the run. Under the unbounded pattern this was measured at 6 / 22 / 83 / 337 ms for 2k / 4k / 8k / 16k -- four times the work for twice the input, which is the signature. Bounded, all four are single-digit milliseconds, so the ratio is the assertion, not a wall-clock threshold that a loaded CI runner could trip on its own.
    const runOf = (pairs: number): string => `a@${'a-'.repeat(pairs)}!`
    scrubMillis(runOf(1000), 20) // warm the JIT, so the first measurement is not the slow one
    const small = scrubMillis(runOf(4000), 20)
    const large = scrubMillis(runOf(32000), 5)
    // Eight times the input. Linear allows roughly eight times the time; quadratic needs sixty-four. No wall-clock floor beside the ratio: a floor is loosest exactly where the small measurement is smallest, which is where a quadratic implementation slips under it.
    expect(large).toBeLessThan(small * 24)
  })
})

// Provenance: the card numbers are the published test numbers of each network (Stripe and PayPal test-card pages, the Visa, Mastercard, Amex, Discover, Diners, JCB and UnionPay ranges), with the 19-digit and Mir rows completed by a Luhn sum computed apart from the code under test. What counts as a card: 13 to 19 digits, a first digit of 3, 4, 5 or 6 (Amex, Diners, JCB, Visa, Mastercard, Discover, UnionPay, Maestro) or a first four digits of 2200 to 2204 (Mir) or 2221 to 2720 (Mastercard 2-series), and a valid Luhn sum; digits may be written plain, with single spaces or with single dashes.
describe('card numbers', () => {
  const CARDS: Array<[string, string]> = [
    ['Visa 16', '4111111111111111'],
    ['Visa 16 (2)', '4012888888881881'],
    ['Visa 13', '4222222222222'],
    ['Visa 19', '4000000000000000006'],
    ['Mastercard', '5555555555554444'],
    ['Mastercard (2)', '5105105105105100'],
    ['Mastercard 2-series', '2223003122003222'],
    ['Amex 15', '378282246310005'],
    ['Amex 15 (2)', '371449635398431'],
    ['Discover', '6011111111111117'],
    ['Diners 14', '30569309025904'],
    ['Diners 14 (2)', '38520000023237'],
    ['JCB', '3530111333300000'],
    ['UnionPay 16', '6200000000000005'],
    ['UnionPay 19', '6000000000000000004'],
    ['Maestro', '6759649826438453'],
    ['Mir', '2200000000000004'],
  ]
  const grouped = (digits: string, separator: string): string =>
    (digits.length === 15 ? [4, 6, 5] : digits.length === 14 ? [4, 6, 4] : [4, 4, 4, 4, 3]).reduce<string[]>((parts, size) => {
      const used = parts.join('').length
      if (used < digits.length) parts.push(digits.slice(used, used + size))
      return parts
    }, []).join(separator)

  for (const [name, digits] of CARDS) {
    for (const [style, written] of [['plain', digits], ['spaces', grouped(digits, ' ')], ['dashes', grouped(digits, '-')]]) {
      it(`removes ${name} written with ${style}`, () => {
        const scrubbed = scrubPii(`paid with ${written} today`)
        expect(scrubbed.text).toBe('paid with [card-number removed] today')
        expect(scrubbed.redactions).toBe(1)
      })
    }
  }

  it('removes a card written beside a date, and leaves the date', () => {
    expect(scrubPii('on 2026-12-28 4111 1111 1111 1111 paid').text).toBe('on 2026-12-28 [card-number removed] paid')
  })

  it('removes two cards on one line', () => {
    expect(scrubPii('4111 1111 1111 1111 and 378282246310005').text).toBe('[card-number removed] and [card-number removed]')
  })

  it('leaves a time in milliseconds in a JSON log line as written', () => {
    const line = '{"ts":1735380000000,"level":"error","msg":"disk full"}'
    expect(scrubPii(line)).toEqual({ text: line, redactions: 0 })
  })

  it('leaves two dates side by side as written', () => {
    expect(scrubPii('2026-12-28 2026-12-29')).toEqual({ text: '2026-12-28 2026-12-29', redactions: 0 })
  })

  it('leaves 16 digits that fail the Luhn sum, and digits with no card prefix, as written', () => {
    expect(scrubPii('id 4111111111111112').redactions).toBe(0)
    // First digits 1 and 7 are no card network, whatever the sum says.
    expect(scrubPii('id 1111111111111117').redactions).toBe(0)
    expect(scrubPii('id 7000000000000008').redactions).toBe(0)
  })

  it('keeps the phone, mail and id rows answering as before', () => {
    expect(scrubPii('tel (555) 867-5309 or 555-867-5309').text).toBe('tel [phone removed] or [phone removed]')
    expect(scrubPii('mail a.b@example.com').text).toBe('mail [email removed]')
    expect(scrubPii('ssn 123-45-6789').text).toBe('ssn [id-number removed]')
    expect(scrubPii('call +14155550123').text).toBe('call [phone removed]')
  })
})

describe('what reaches the chat message', () => {
  it('is fenced when the decoder is set up and the payload came back compressed', async () => {
    runTokenGoat.mockResolvedValue(JSON.stringify({ configured: true, checkedPaths: [] }))
    runTokenGoat.mockResolvedValueOnce(JSON.stringify({ configured: true, checkedPaths: [] }))
    runTokenGoat.mockResolvedValueOnce('compact_bytes: 12\nrecovery: token-goat retrieve abc')
    const out = await compressText('some selected text', '.txt')
    expect(out).toBe(fencePayload('compact_bytes: 12\nrecovery: token-goat retrieve abc'))
  })

  it('is fenced when there is no decoder and the text goes through as it is', async () => {
    // The branch every user hits before installing anything. It used to return the bare string, so editor content ran straight into the composer's own sentence on both sides.
    runTokenGoat.mockResolvedValue(JSON.stringify({ configured: false, checkedPaths: [] }))
    showWarningMessage.mockResolvedValue('Not now')
    const out = await compressText('some selected text', '.txt')
    expect(out).toBe(fencePayload('some selected text'))
    expect(out.startsWith('```\n')).toBe(true)
    expect(out.endsWith('\n```')).toBe(true)
  })

  it('has the personal data out of it on that branch too, and says so', async () => {
    runTokenGoat.mockResolvedValue(JSON.stringify({ configured: false, checkedPaths: [] }))
    showWarningMessage.mockResolvedValue('Not now')
    const out = await compressText('reach me at bob@example.com', '.txt')
    expect(out).toContain('[email removed]')
    expect(out).not.toContain('bob@example.com')
    // Told, not silently done: pre-fix this branch returned before the notice was ever reached.
    expect(setStatusBarMessage.mock.calls.some(([message]) => String(message).includes('personal-data'))).toBe(true)
  })

  it('fences a file that is mostly backticks, rather than throwing on the count of them', () => {
    // Sizing the fence once meant spreading one argument per backtick run into Math.max, and V8 refuses past roughly 125,000 arguments -- so an ordinary file of about 260 KB turned a fence into a RangeError. The runs are attacker-supplied by anyone who can put a file in the repo.
    const payload = 'a`'.repeat(130_000)
    const out = fencePayload(payload)
    expect(out).toContain(payload)
    // Every run here is a single backtick, so the ordinary three-backtick fence is wide enough.
    expect(out.split('\n')[0]).toBe('```')
  })
})
