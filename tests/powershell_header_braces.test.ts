/** PowerShell: a brace inside the parentheses of a function or Pester header is no body; only a brace outside them opens it. */
import { describe, expect, it } from 'vitest'

import { extractPowershell } from '../src/languages/powershell_idx.js'

function spans(lines: string[]): string[] {
  return extractPowershell(lines.join('\n'), 'x.ps1').symbols.map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
}

// HAND-DERIVED: line numbers counted by hand; the shapes (hash table default, script block default, Pester -ForEach data list, param block) follow about_Functions_Advanced_Parameters and the Pester data-driven tests docs (https://pester.dev/docs/usage/data-driven-tests).
describe('a header brace inside parentheses', () => {
  it('a hash table default and a script block attribute on a multi-line header', () => {
    const got = spans([
      'function Invoke-Thing(', // 1
      '    [string]$Name,', // 2
      '    [hashtable]$Options = @{},', // 3
      '    [ValidateScript({ $_ -gt 0 })]', // 4
      '    [int]$Count = 1', // 5
      ') {', // 6
      '    Write-Output $Name', // 7
      '    Write-Output $Count', // 8
      '}', // 9
      '', // 10
      'function Get-After {', // 11
      '    return 2', // 12
      '}', // 13
    ])
    expect(got).toContain('function Invoke-Thing 1-9')
    expect(got).toContain('function Get-After 11-13')
  })

  it('a script block default with the body brace on its own line', () => {
    const got = spans([
      'function Test-Two(', // 1
      '    [scriptblock]$Filter = { $_ -gt 1 }', // 2
      ')', // 3
      '{', // 4
      '    return 1', // 5
      '}', // 6
      'function Test-Three {', // 7
      '    return 3', // 8
      '}', // 9
    ])
    expect(got).toContain('function Test-Two 1-6')
    expect(got).toContain('function Test-Three 7-9')
  })

  it('a Pester data list in the header of an It block', () => {
    const got = spans([
      "Describe 'Cases' {", // 1
      "    It 'adds <a>' -ForEach @(", // 2
      '        @{ a = 1 }', // 3
      '        @{ a = 2 }', // 4
      '    ) {', // 5
      '        $a | Should -BeGreaterThan 0', // 6
      '    }', // 7
      "    It 'second' {", // 8
      '        $true | Should -BeTrue', // 9
      '    }', // 10
      '}', // 11
    ])
    expect(got).toContain('test adds <a> 2-7')
    expect(got).toContain('test second 8-10')
  })
})

describe('what stays as it was', () => {
  it('a function with a param block, single-line and multi-line, ends at its own brace', () => {
    const got = spans([
      'function Get-Copy {', // 1
      '    param([string]$src, [hashtable]$o = @{ a = 1 })', // 2
      '    Copy-Item $src/* $o', // 3
      '    return 1', // 4
      '}', // 5
      'function Get-Multi {', // 6
      '    param(', // 7
      '        [hashtable]$o = @{', // 8
      '            a = 1', // 9
      '        }', // 10
      '    )', // 11
      '    $o', // 12
      '}', // 13
      'function Get-Last {', // 14
      '    return 2', // 15
      '}', // 16
    ])
    expect(got).toContain('function Get-Copy 1-5')
    expect(got).toContain('function Get-Multi 6-13')
    expect(got).toContain('function Get-Last 14-16')
  })

  it('braces in a body that sit inside parentheses are still balanced by their own closers', () => {
    const got = spans([
      'function Get-Body {', // 1
      '    $x = (1..3 | Where-Object { $_ -gt 1 })', // 2
      '    if ($x) {', // 3
      '        return $x', // 4
      '    }', // 5
      '}', // 6
      'function Get-Next {', // 7
      '    return 1', // 8
      '}', // 9
    ])
    expect(got).toContain('function Get-Body 1-6')
    expect(got).toContain('function Get-Next 7-9')
  })

  it('a class method whose header holds a hash table default', () => {
    const got = spans([
      'class Box {', // 1
      '    [void] Fill([hashtable]$o = @{}) {', // 2
      '        $null = $o', // 3
      '    }', // 4
      '}', // 5
      'function After-Box {', // 6
      '    return 1', // 7
      '}', // 8
    ])
    expect(got).toContain('method Fill 2-4')
    expect(got).toContain('function After-Box 6-8')
  })
})
