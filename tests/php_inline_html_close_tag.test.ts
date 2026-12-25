import { describe, expect, it } from 'vitest'
import { extractPhp } from '../src/languages/php.js'

// Fixtures are HAND-DERIVED from the PHP lexer rules: a `?>` ends PHP mode outside a string, heredoc or /* */ comment, and inside a // or # line comment it does end PHP mode.

describe('PHP close tag inside quoted text does not end PHP mode', () => {
  it('keeps members after a method whose regex literal holds a question mark and angle bracket', () => {
    const source = `<?php
class Strip {
    public function clean($s) {
        return preg_replace('/<.*?>/', '', $s);
    }
    public function after() {}
}
`
    const names = extractPhp(source, 'strip.php').symbols.map((symbol) => symbol.name)
    expect(names).toContain('clean')
    expect(names).toContain('after')
  })

  it('keeps members after an XML declaration held in a double-quoted string', () => {
    const source = `<?php
class Feed {
    public function header() { return "<?xml version=\\"1.0\\"?>"; }
    public function after() {}
}
`
    const names = extractPhp(source, 'feed.php').symbols.map((symbol) => symbol.name)
    expect(names).toContain('after')
  })

  it('keeps a function declared after a block comment that holds a close tag', () => {
    const source = `<?php
/* ?> */
function inBlock() {}
`
    const names = extractPhp(source, 'block.php').symbols.map((symbol) => symbol.name)
    expect(names).toContain('inBlock')
  })

  it('keeps a function declared after a heredoc that holds a close tag', () => {
    const source = `<?php
$h = <<<EOT
?>
EOT;
function afterHeredoc() {}
`
    const names = extractPhp(source, 'heredoc.php').symbols.map((symbol) => symbol.name)
    expect(names).toContain('afterHeredoc')
  })

  it('still ends PHP mode at a real close tag after a quoted string', () => {
    const source = `<?php $a = 'x'; ?>
<p>function markup() {}</p>
<?php
function real() {}
?>
`
    const names = extractPhp(source, 'real.php').symbols.map((symbol) => symbol.name)
    expect(names).toContain('real')
    expect(names).not.toContain('markup')
  })

  it('ends PHP mode at a close tag inside a line comment', () => {
    const source = `<?php // note ?>
<div>function fake() {}</div>
`
    const names = extractPhp(source, 'comment.php').symbols.map((symbol) => symbol.name)
    expect(names).not.toContain('fake')
  })
})

describe('PHP multi-line quoted string does not desync brace depth', () => {
  it('keeps a later property inside its class after a single-quoted string opens a brace on its line', () => {
    const source = `<?php
class Config {
    public $tpl = '{
  name
';
    public $after = 2;
    public function run() {}
}
`
    const symbols = extractPhp(source, 'config.php').symbols
    const after = symbols.find((symbol) => symbol.name === 'after')
    expect(after?.parent).toBe('Config')
    expect(symbols.find((symbol) => symbol.name === 'run')?.parent).toBe('Config')
  })

  it('keeps a method after a method body whose single-quoted string opens a brace on a later line', () => {
    const source = `<?php
class Config {
    public function tpl() {
        $json = '{
  "a": 1
}';
        return $json;
    }
    public function after() {}
}
`
    const symbols = extractPhp(source, 'config.php').symbols
    expect(symbols.find((symbol) => symbol.name === 'after')?.parent).toBe('Config')
  })

  it('keeps a method after a method body whose double-quoted string opens a brace on a later line', () => {
    const source = `<?php
class Config {
    public function tpl() {
        $json = "{
  name
";
        return $json;
    }
    public function after() {}
}
`
    const symbols = extractPhp(source, 'config.php').symbols
    expect(symbols.find((symbol) => symbol.name === 'after')?.parent).toBe('Config')
  })
})
