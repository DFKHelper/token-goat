// Provenance: HAND-DERIVED. Each sample is a small original program; the expected sub lists are read off the source text, not off the extractor. Perl quote-like and heredoc rules: perlop "Quote and Quote-like Operators" and "<<EOF" sections.
import { describe, expect, it } from 'vitest'
import { extractPerl } from '../src/languages/perl.js'
import { parseSymbolsAsIndexed } from '../src/parser.js'

const names = (src: string): string[] => extractPerl(src, 'a.pl').symbols.filter((s) => s.kind === 'sub').map((s) => s.name)

const withTail = (literal: string): string => `package P;\nsub before { 1 }\nmy $x = ${literal};\nsub after_one { 2 }\nsub after_two {\n  return 3;\n}\n`

describe('a quote inside a quote-like body is not a string start', () => {
  const literals: Array<[string, string]> = [
    ['q one quote', "q{ it's }"],
    ['q double quote', 'q{ say "hi }'],
    ['qq one quote', 'qq{ don\'t }'],
    ['qq double quote', 'qq{ a " b }'],
    ['q square', "q[ it's ]"],
    ['qw one quote', "qw{ it's }"],
    ['qr one quote', "qr{it's}"],
    ['m one quote', "$y =~ m{it's}"],
    ['s one quote', "$y =~ s{it's}{x}"],
    ['s plain delimiter', "$y =~ s/it's/x/"],
    ['tr one quote', "$y =~ tr/'/x/"],
    ['y one quote', "$y =~ y/'/x/"],
    ['q nested brackets', "q{ a { it's } b }"],
    ['qq nested brackets', 'qq{ a { " } b }'],
    ['s nested brackets', "$y =~ s{a {it's} b}{c {d}}"],
    ['q paren delimiter', "q( it's )"],
    ['q angle delimiter', "q< it's >"],
    ['qw bracket pair', "qw[ it's two ]"],
    ['s bracket pair with space', "$y =~ s{it's} {x}"],
  ]
  for (const [label, literal] of literals) {
    it(label, () => {
      expect(names(withTail(literal))).toEqual(['before', 'after_one', 'after_two'])
    })
  }

  it('a heredoc marker inside a quote-like body opens nothing', () => {
    expect(names(withTail('q{ print <<EOF; it\'s }'))).toEqual(['before', 'after_one', 'after_two'])
  })

  it('a multi-line q body holding a quote still ends at its closer', () => {
    const src = "sub a { 1 }\nmy $t = q{\n it's\n};\nsub b { 2 }\n"
    expect(names(src)).toEqual(['a', 'b'])
  })
})

describe('nearby shapes stay as they were', () => {
  it('keeps hash keys, fat commas, method names and sub names named q, s, m, y', () => {
    const src = [
      'sub first { 1 }',
      "my %h = (s => 1, y => 2, q => 3, m => 4);",
      'my $v = $h{s} . $h{y} . $h{q} . $h{m};',
      'my $r = $o->y(1) . $o->s(2);',
      "my $text = \"it's\";",
      'sub q { return 1 }',
      'sub y { return 2 }',
      'sub last_one { 3 }',
      '',
    ].join('\n')
    expect(names(src)).toEqual(['first', 'q', 'y', 'last_one'])
  })

  it('a quote string still hides a heredoc marker inside it', () => {
    const src = 'sub a { my $m = "pass <<EOF to the shell"; 1 }\nsub b { 2 }\n'
    expect(names(src)).toEqual(['a', 'b'])
  })

  it('a real heredoc with a bare word still hides its body', () => {
    const src = 'sub a {\n  print <<EOT;\nsub not_a_sub {\nEOT\n  return 1;\n}\nsub b { 2 }\n'
    expect(names(src)).toEqual(['a', 'b'])
  })

  it('a real heredoc after a print to a handle still hides its body', () => {
    const src = 'sub a {\n  print $fh <<EOT;\nsub not_a_sub {\nEOT\n  return 1;\n}\nsub b { 2 }\n'
    expect(names(src)).toEqual(['a', 'b'])
  })

  it('a quoted and an indented heredoc still hide their bodies', () => {
    const src = "sub a {\n  my $t = <<~'EOT';\n  sub not_a_sub {\n  EOT\n  return 1;\n}\nsub b { 2 }\n"
    expect(names(src)).toEqual(['a', 'b'])
  })
})

describe('a shift by a bare word is not a heredoc', () => {
  it('lists the subs after `1<<FOO`', () => {
    const src = 'sub a {\n  my $f = 1<<SHIFT;\n  return $f;\n}\nsub b {\n  return 2;\n}\n'
    expect(names(src)).toEqual(['a', 'b'])
  })
  it('lists the subs after `$n<<FOO` and `(1)<<FOO`', () => {
    const src = 'sub a {\n  my $n = 2;\n  my $f = $n<<SHIFT;\n  my $g = (1)<<SHIFT;\n  return $f;\n}\nsub b { 2 }\n'
    expect(names(src)).toEqual(['a', 'b'])
  })
})

describe('a sub closed with a brace and a semicolon', () => {
  it('ends at its own last line', () => {
    const src = 'sub a {\n  if (1) {\n    $x = 1;\n  }\n  return 1;\n};\n\nsub b {\n  return 2;\n}\n'
    const a = extractPerl(src, 'a.pl').symbols.find((s) => s.name === 'a')!
    expect([a.lineStart, a.lineEnd]).toEqual([1, 6])
    expect(a.body.endsWith('};')).toBe(true)
  })
  it('a package block closed with a semicolon is unaffected', () => {
    const src = 'sub a {\n  return 1;\n}\n\nsub b {\n  if (1) {\n    $x = 1;\n  }\n}\n'
    const b = extractPerl(src, 'a.pl').symbols.find((s) => s.name === 'b')!
    expect([b.lineStart, b.lineEnd]).toEqual([5, 9])
  })
})

describe('through the indexing entry point', () => {
  it('lists every sub after a quote inside a q literal', () => {
    const src = withTail("q{ it's }")
    const got = parseSymbolsAsIndexed(src, 'a.pl', 'perl')
    expect(got.filter((s) => s.kind === 'sub').map((s) => s.name)).toEqual(['before', 'after_one', 'after_two'])
  })
})
