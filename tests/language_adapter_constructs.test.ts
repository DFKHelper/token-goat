import { describe, expect, it } from 'vitest'
import { extractFortran } from '../src/languages/fortran.js'
import { extractMakefile } from '../src/languages/makefile_idx.js'
import { extractPerl } from '../src/languages/perl.js'
import { extractClojure } from '../src/languages/clojure.js'
import { extractCommonLisp } from '../src/languages/common_lisp.js'
import { extractEmacsLisp } from '../src/languages/emacs_lisp.js'
import { extractRacket } from '../src/languages/racket.js'
import { extractScheme } from '../src/languages/scheme.js'
import { extractZig } from '../src/languages/zig.js'
import { extractVb } from '../src/languages/vb.js'
import { extractNginx } from '../src/languages/nginx.js'
import { extractCaddy } from '../src/languages/caddy.js'

// Each sample is HAND-DERIVED from the syntax named in its provenance line, written from that syntax and not from the extractor's output. Assertions pin name, first line and last line of the symbol that follows the odd construct.
const span = (symbols: { name: string; lineStart: number; lineEnd: number }[], name: string): string => {
  const found = symbols.find((s) => s.name === name)
  return found === undefined ? 'missing' : `${found.lineStart}-${found.lineEnd}`
}

describe('makefile adapter: a target with no prerequisites', () => {
  // Provenance: GNU Make manual, Rules (https://www.gnu.org/software/make/manual/make.html#Rules).
  it('keeps the first letter of the next target line', () => {
    const content = 'all:\nbuild:\n\techo build\n'
    expect(span(extractMakefile(content, 'Makefile'), 'build')).toBe('2-3')
  })
})

describe('fortran interface blocks', () => {
  // Provenance: Fortran 2008 standard, INTERFACE block with OPERATOR generic-spec (ISO/IEC 1539-1:2010, 12.4.3.2).
  it('end interface operator(+) closes the interface and the next procedure is found', () => {
    const content = [
      'module ops',
      '  interface operator(+)',
      '    module procedure add_vec',
      '  end interface operator(+)',
      'contains',
      '  integer function after_iface(x)',
      '    integer, intent(in) :: x',
      '    after_iface = x',
      '  end function after_iface',
      'end module ops',
      '',
    ].join('\n')
    expect(span(extractFortran(content, 'ops.f90').symbols, 'after_iface')).toBe('6-9')
  })
})

describe('perl quote-like operators containing hash or braces', () => {
  // Provenance: perlop, Quote-Like Operators (https://perldoc.perl.org/perlop#Quote-and-Quote-like-Operators).
  it('qw(#ff0000) and qr{#} do not start a comment, and the sub after them is found', () => {
    const content = [
      'my @colors = qw(#ff0000 #00ff00);',
      'my $re = qr{#};',
      'sub after_color {',
      '    return 1;',
      '}',
      '',
    ].join('\n')
    expect(span(extractPerl(content, 'a.pl').symbols, 'after_color')).toBe('3-5')
  })
})

// Provenance: perlop, Quote-Like Operators (https://perldoc.perl.org/perlop#Quote-and-Quote-like-Operators): m, s, tr, y and q-family operators take any punctuation delimiter, and s/tr/y take a second body.
describe('perl m, s, tr, y and non-bracket delimiters do not start a comment', () => {
  // The closing brace of the sub sits after the literal, so a `#` read as a comment leaves the sub open.
  const subAfter = (literal: string): string =>
    ['sub after_x {', `    my $v = ${literal}; return 1 }`, '', 'sub next_one {', '    1', '}', ''].join('\n')

  it('m{#} keeps the brace after it', () => {
    const symbols = extractPerl(subAfter('$x =~ m{#}'), 'a.pl').symbols
    expect(span(symbols, 'after_x')).toBe('1-2')
    expect(span(symbols, 'next_one')).toBe('4-6')
  })

  it('s{#}{-} keeps the brace after it', () => {
    const symbols = extractPerl(subAfter('$x =~ s{#}{-}g'), 'a.pl').symbols
    expect(span(symbols, 'after_x')).toBe('1-2')
    expect(span(symbols, 'next_one')).toBe('4-6')
  })

  it('tr{#}{-} keeps the brace after it', () => {
    const symbols = extractPerl(subAfter('$x =~ tr{#}{-}'), 'a.pl').symbols
    expect(span(symbols, 'after_x')).toBe('1-2')
    expect(span(symbols, 'next_one')).toBe('4-6')
  })

  it('y/#/-/ keeps the brace after it', () => {
    const symbols = extractPerl(subAfter('$x =~ y/#/-/'), 'a.pl').symbols
    expect(span(symbols, 'after_x')).toBe('1-2')
    expect(span(symbols, 'next_one')).toBe('4-6')
  })

  it('s/#/-/ keeps the brace after it', () => {
    const symbols = extractPerl(subAfter('$x =~ s/#/-/'), 'a.pl').symbols
    expect(span(symbols, 'after_x')).toBe('1-2')
    expect(span(symbols, 'next_one')).toBe('4-6')
  })

  it('qw/#a #b/ keeps the brace after it', () => {
    const symbols = extractPerl(subAfter('qw/#a #b/'), 'a.pl').symbols
    expect(span(symbols, 'after_x')).toBe('1-2')
    expect(span(symbols, 'next_one')).toBe('4-6')
  })

  it('qr!#! keeps the brace after it', () => {
    const symbols = extractPerl(subAfter('qr!#!'), 'a.pl').symbols
    expect(span(symbols, 'after_x')).toBe('1-2')
    expect(span(symbols, 'next_one')).toBe('4-6')
  })

  it('a hash key s or y, a fat-comma s and a method y stay code, and a real comment still ends the line', () => {
    const content = [
      'my $v = $h{s} # keep',
      'sub after_hs {',
      '    1',
      '}',
      'my $z = $h{y}; # note',
      'sub after_hy {',
      '    1',
      '}',
      'my %o = (s => 1); # note',
      'sub after_fat {',
      '    return 1 }',
      'my $m = $obj->y(1); # note',
      'sub after_arrow {',
      '    1',
      '}',
      '',
    ].join('\n')
    const symbols = extractPerl(content, 'a.pl').symbols
    expect(span(symbols, 'after_hs')).toBe('2-4')
    expect(span(symbols, 'after_hy')).toBe('6-8')
    expect(span(symbols, 'after_fat')).toBe('10-11')
    expect(span(symbols, 'after_arrow')).toBe('13-15')
  })
})

// Provenance: HAND-DERIVED from the Zig syntax as zig.ts describes it (a multiline string line begins with `\\` and holds only string content; Zig has no /* */ block comment), not checked against the Zig manual this run.
describe('zig multiline strings and the absence of block comments', () => {
  it('a multiline string line that opens like a block comment does not swallow the code after it', () => {
    const content = ['const banner =', '    \\\\/* not a comment', '    \\\\  fn fake() void {}', ';', 'pub fn after() void {}', ''].join('\n')
    const symbols = extractZig(content, 'a.zig').symbols
    expect(span(symbols, 'after')).toBe('5-5')
    expect(span(symbols, 'fake')).toBe('missing')
  })

  it('a multiline string line holding a closing brace does not end the enclosing container early', () => {
    const content = ['const Doc = struct {', '    const text =', '        \\\\}', '    ;', '    pub fn method() void {}', '};', 'pub fn after() void {}', ''].join('\n')
    const symbols = extractZig(content, 'a.zig').symbols
    expect(span(symbols, 'method')).toBe('5-5')
    expect(span(symbols, 'after')).toBe('7-7')
  })
})

// The string in the first row closes on its fourth line, so it is a VB 14 multi-line literal (provenance: see the rows below). The stray-quote row covers a quote nothing closes.
describe('vb string literal left open at the end of a line', () => {
  it('a string literal split across lines does not let an open parenthesis join the following Subs', () => {
    const content = ['Public Class Repo', '    Sub Load(conn As Object)', '        Dim cmd = New SqlCommand("SELECT *', 'FROM T", conn)', '    End Sub', '    Sub After()', '    End Sub', 'End Class', ''].join('\n')
    const symbols = extractVb(content, 'Repo.vb').symbols
    expect(span(symbols, 'Load')).toBe('2-5')
    expect(span(symbols, 'After')).toBe('6-7')
  })

  it('a parameter list broken over lines without a string still joins its continuation line', () => {
    const content = ['Public Class Repo', '    Sub Load(conn As Object, label As String,', '        flag As Boolean)', '    End Sub', '    Sub After()', '    End Sub', 'End Class', ''].join('\n')
    const symbols = extractVb(content, 'Repo.vb').symbols
    expect(span(symbols, 'Load')).toBe('2-4')
    expect(span(symbols, 'After')).toBe('5-6')
  })

  // FORMAT-DERIVED: VB 14 allows a string literal to contain newlines. Source: Microsoft, "What's new in Visual Basic", Visual Basic 14 section, "Multi-line string literals" (raw.githubusercontent.com/dotnet/docs/main/docs/visual-basic/whats-new/index.md line 235). Grammar: vblang lexical-grammar.md, StringCharacter (line 574).
  it('a string literal that runs over lines holding Sub and End Class is one literal, not code', () => {
    const content = ['Public Class Repo', '    Sub Load()', '        Dim text = "first line', '    Sub Fake()', '    End Class', '    End Sub"', '    End Sub', '    Sub After()', '    End Sub', 'End Class', ''].join('\n')
    const symbols = extractVb(content, 'Repo.vb').symbols
    expect(span(symbols, 'Load')).toBe('2-7')
    expect(span(symbols, 'After')).toBe('8-9')
    expect(symbols.map((s) => s.name)).not.toContain('Fake')
  })

  it('a quote that no later line closes is stray and does not swallow the Subs after it', () => {
    const content = ['Public Class Repo', '    Sub Load()', '        Dim text = "unfinished', '    End Sub', '    Sub After()', '    End Sub', 'End Class', ''].join('\n')
    const symbols = extractVb(content, 'Repo.vb').symbols
    expect(span(symbols, 'Load')).toBe('2-4')
    expect(span(symbols, 'After')).toBe('5-6')
  })
})

// Provenance: HAND-DERIVED from how nginx reads its config (tokens are separated by whitespace, so a newline may sit between a block name and its `{`; a quoted argument may hold braces), not checked against the nginx docs this run.
describe('nginx blocks whose brace or argument sits off the usual line', () => {
  it('a server whose opening brace is on the next line keeps its symbol and its server_name label', () => {
    const content = ['http {', '    server', '    {', '        listen 80;', '        server_name example.com;', '    }', '}', ''].join('\n')
    const symbols = extractNginx(content, 'nginx.conf')
    expect(span(symbols, 'server (example.com)')).toBe('2-6')
    expect(span(symbols, 'http')).toBe('1-7')
  })

  it('a location whose quoted pattern holds braces is named, and the braces do not end it', () => {
    const content = ['http {', '    server {', '        listen 80;', '    }', '    location ~ "^/[0-9]{3}/" {', '        return 404;', '    }', '    location /after {', '        return 200;', '    }', '}', ''].join('\n')
    const symbols = extractNginx(content, 'nginx.conf')
    expect(span(symbols, 'location ~ "^/[0-9]{3}/"')).toBe('5-7')
    expect(span(symbols, 'location /after')).toBe('8-10')
  })

  it('a # inside a quoted pattern is not a comment, so the block after it is kept', () => {
    const content = ['http {', '    location ~ "^/a#b/" {', '        return 404;', '    }', '}', ''].join('\n')
    const symbols = extractNginx(content, 'nginx.conf')
    expect(span(symbols, 'location ~ "^/a#b/"')).toBe('2-4')
  })

  it('a lone quote in the middle of a word is an ordinary character, so the block after it is kept', () => {
    const content = ['http {', '    location ~ /a"b/ {', '        return 404;', '    }', '    location /after {', '        return 200;', '    }', '}', ''].join('\n')
    const symbols = extractNginx(content, 'nginx.conf')
    expect(span(symbols, 'location ~ /a"b/')).toBe('2-4')
    expect(span(symbols, 'location /after')).toBe('5-7')
  })
})

// Provenance: HAND-DERIVED from the Caddyfile's own rule (a placeholder such as {$DOMAIN} or {host} is one word, and only a standalone `{` opens a block), not checked against the Caddy docs this run.
describe('caddy site addresses that hold placeholders', () => {
  it('a site address starting with a placeholder keeps its name and its block', () => {
    const content = ['{$DOMAIN} {', '    reverse_proxy localhost:8080', '}', 'http://{$ALT_HOST}:80 {', '    respond "ok"', '}', ''].join('\n')
    const symbols = extractCaddy(content, 'Caddyfile')
    expect(span(symbols, '{$DOMAIN}')).toBe('1-3')
    expect(span(symbols, 'http://{$ALT_HOST}:80')).toBe('4-6')
  })
})

// Provenance: HAND-DERIVED from each dialect's string syntax (a string literal may hold a newline and ends at its closing quote), not checked against the manual this run.
describe('lisp-family docstrings over several lines', () => {
  it('clojure: a docstring whose closing quote sits before a paren keeps its form closed', () => {
    const symbols = extractClojure(['(def greet "Says hi (politely.', '  Second line.")', '', '(defn after [] 1)', ''].join('\n'), 'a.clj').symbols
    expect(span(symbols, 'greet')).toBe('1-2')
    expect(span(symbols, 'after')).toBe('4-4')
  })

  it('clojure: a code example inside a docstring is not a symbol', () => {
    const content = ['(defn greet', '  "Usage:', '  (defn example [] 2)', '  done."', '  [n] n)', '', '(defn after [] 1)', ''].join('\n')
    const symbols = extractClojure(content, 'a.clj').symbols
    expect(span(symbols, 'example')).toBe('missing')
    expect(span(symbols, 'after')).toBe('7-7')
  })

  it('common lisp: a docstring whose closing quote sits before a paren keeps its form closed', () => {
    const symbols = extractCommonLisp(['(defvar *greet* nil', '  "Says hi (politely.', '  Second line.")', '', '(defun after () 1)', ''].join('\n'), 'a.lisp').symbols
    expect(span(symbols, '*greet*')).toBe('1-3')
    expect(span(symbols, 'after')).toBe('5-5')
  })

  it('common lisp: a code example inside a docstring is not a symbol', () => {
    const content = ['(defun greet (n)', '  "Usage:', '  (defun example () 2)', '  done."', '  n)', '', '(defun after () 1)', ''].join('\n')
    const symbols = extractCommonLisp(content, 'a.lisp').symbols
    expect(span(symbols, 'example')).toBe('missing')
    expect(span(symbols, 'after')).toBe('7-7')
  })

  it('emacs lisp: a docstring whose closing quote sits before a paren keeps its form closed', () => {
    const symbols = extractEmacsLisp(['(defvar greet nil', '  "Says hi (politely.', '  Second line.")', '', '(defun after () 1)', ''].join('\n'), 'a.el').symbols
    expect(span(symbols, 'greet')).toBe('1-3')
    expect(span(symbols, 'after')).toBe('5-5')
  })

  it('emacs lisp: a code example inside a docstring is not a symbol', () => {
    const content = ['(defun greet (n)', '  "Usage:', '  (defun example () 2)', '  done."', '  n)', '', '(defun after () 1)', ''].join('\n')
    const symbols = extractEmacsLisp(content, 'a.el').symbols
    expect(span(symbols, 'example')).toBe('missing')
    expect(span(symbols, 'after')).toBe('7-7')
  })

  it('racket: a docstring whose closing quote sits before a paren keeps its form closed', () => {
    const symbols = extractRacket(['(define greet "Says hi (politely.', '  Second line.")', '', '(define (after) 1)', ''].join('\n'), 'a.rkt').symbols
    expect(span(symbols, 'greet')).toBe('1-2')
    expect(span(symbols, 'after')).toBe('4-4')
  })

  it('racket: a code example inside a docstring is not a symbol', () => {
    const content = ['(define (greet n)', '  "Usage:', '  (define (example) 2)', '  done."', '  n)', '', '(define (after) 1)', ''].join('\n')
    const symbols = extractRacket(content, 'a.rkt').symbols
    expect(span(symbols, 'example')).toBe('missing')
    expect(span(symbols, 'after')).toBe('7-7')
  })

  it('scheme: a docstring whose closing quote sits before a paren keeps its form closed', () => {
    const symbols = extractScheme(['(define greet "Says hi (politely.', '  Second line.")', '', '(define (after) 1)', ''].join('\n'), 'a.scm').symbols
    expect(span(symbols, 'greet')).toBe('1-2')
    expect(span(symbols, 'after')).toBe('4-4')
  })

  it('scheme: a code example inside a docstring is not a symbol', () => {
    const content = ['(define (greet n)', '  "Usage:', '  (define (example) 2)', '  done."', '  n)', '', '(define (after) 1)', ''].join('\n')
    const symbols = extractScheme(content, 'a.scm').symbols
    expect(span(symbols, 'example')).toBe('missing')
    expect(span(symbols, 'after')).toBe('7-7')
  })
})
