/** Terraform: a heredoc opener in a comment or string opens nothing, and a quote inside a template hole does not end its string. */
import { describe, expect, it } from 'vitest'

import { extractTerraform } from '../src/languages/terraform_idx.js'

function spans(lines: string[]): string[] {
  return extractTerraform(lines.join('\n'), 'main.tf').map((s) => `${s.name} ${s.lineStart}-${s.lineEnd}`)
}

describe('Terraform heredoc openers', () => {
  // HAND-DERIVED: line numbers counted by hand; the heredoc and comment forms follow the HCL native syntax spec (https://github.com/hashicorp/hcl/blob/main/hclsyntax/spec.md).
  it.each([
    ['a # comment', '  # user_data = <<EOF'],
    ['a // comment', '  // user_data = <<EOF'],
    ['a one-line block comment', '  /* user_data = <<EOF */'],
    ['a multi-line block comment', '  /* user_data = <<EOF'],
    ['a quoted string', '  description = "see <<EOF"'],
  ])('ignores an opener inside %s', (_label, opener) => {
    const lines = ['resource "aws_instance" "a" {', opener, '  # echo hi', '  # EOF', '  ami = "x"']
    if (opener.endsWith('<<EOF')) lines.push('  */')
    lines.push('}', '', 'resource "aws_instance" "b" {', '}')
    const got = spans(lines)
    const last = lines.length
    expect(got).toContain(`aws_instance.a 1-${last - 3}`)
    expect(got).toContain(`aws_instance.b ${last - 1}-${last}`)
  })

  it('still masks a real heredoc body, braces and quotes included', () => {
    const got = spans([
      'resource "aws_instance" "c" {', // 1
      '  user_data = <<-EOT', // 2
      '  { "a": "}" ', // 3
      '  EOT', // 4
      '}', // 5
      'resource "aws_instance" "d" {', // 6
      '}', // 7
    ])
    expect(got).toEqual(['aws_instance.c 1-5', 'aws_instance.d 6-7'])
  })
})

describe('Terraform comment openers inside template holes', () => {
  // HAND-DERIVED: HCL template sequences `${ ... }` and `%{ ... }` may hold quoted strings (spec, "Templates"); counted by hand.
  it.each([
    ['an interpolation hole', '  policy = "${replace(aws_s3_bucket.b.arn, "/*", "")}"'],
    ['a directive hole', '  policy = "%{ if var.a == "/*" }x%{ endif }"'],
    ['nested holes', '  policy = "${join(",", ["${var.a}/*", "${lower("/*")}"])}"'],
    ['an escaped dollar before a hole', '  policy = "$${x}${replace(var.a, "/*", "")}"'],
  ])('keeps later blocks after %s', (_label, line) => {
    const got = spans(['resource "aws_iam_policy" "p" {', line, '}', '', 'resource "aws_s3_bucket" "b" {', '}'])
    expect(got).toEqual(['aws_iam_policy.p 1-3', 'aws_s3_bucket.b 5-6'])
  })

  it('still reads a slash-star comment outside strings and a url in a string', () => {
    const got = spans([
      'resource "aws_iam_policy" "p" {', // 1
      '  url = "https://example.com/*"', // 2
      '  /* resource "aws_x" "gone" {} */', // 3
      '}', // 4
      'resource "aws_s3_bucket" "b" {', // 5
      '}', // 6
    ])
    expect(got).toEqual(['aws_iam_policy.p 1-4', 'aws_s3_bucket.b 5-6'])
  })

  it('stays linear on many unclosed holes', () => {
    const lines = ['resource "aws_x" "a" {']
    for (let i = 0; i < 4000; i++) lines.push('  a = "${f(')
    lines.push('}', 'resource "aws_x" "b" {', '}')
    const t0 = process.hrtime.bigint()
    spans(lines)
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(5000)
  })
})
