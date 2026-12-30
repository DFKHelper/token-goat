import { describe, expect, it } from 'vitest'
import { findShellSafetyViolation } from '../src/write_guards.js'

// Provenance: HAND-DERIVED from the git-config(1) key grammar (the first and last part of a key are case-insensitive); the refused rows are keys that name a program git would run, the allowed rows are the keys the brief lists as harmless. git-config(1) was not read this run.
const PHRASE = 'git reset --hard'

function verdict(config: string): unknown {
  return findShellSafetyViolation(`git -c ${config} commit -m "say why ${PHRASE} is refused"`)
}

describe('an inline git setting before commit keeps the message as data only when it is known harmless', () => {
  it.each([
    ['user.name=x'],
    ['user.email=a@b.invalid'],
    ['color.ui=always'],
    ['color.diff.meta=bold'],
    ['core.quotepath=false'],
    ['core.autocrlf=input'],
    ['core.safecrlf=warn'],
    ['commit.gpgsign=false'],
    ['commit.gpgsign=no'],
    ['commit.gpgsign=off'],
    ['commit.gpgsign=0'],
    ['i18n.commitEncoding=utf-8'],
    ['advice.statusHints=false'],
    ['init.defaultBranch=main'],
    ['USER.NAME=x'],
    ['Core.QuotePath=false'],
    ['Init.DefaultBranch=main'],
    ['Commit.GpgSign=FALSE'],
  ])('passes -c %s', (config) => {
    expect(verdict(config)).toBeNull()
  })

  it.each([
    ['diff.external=sh'],
    ['Diff.External=sh'],
    ['merge.x.driver=sh'],
    ['Merge.x.Driver=sh'],
    ['core.editor=sh'],
    ['core.sshCommand=sh'],
    ['commit.gpgsign=true'],
    ['commit.gpgsign'],
    ['commit.gpgsign='],
    ['some.unknown=1'],
    ['user.name.extra=x'],
    ['core.quotepath.x=false'],
    ['colorful.x=1'],
    ['difftool.x.cmd=sh'],
  ])('refuses -c %s', (config) => {
    expect(verdict(config)).not.toBeNull()
  })

  it('refuses one harmless and one unknown setting together', () => {
    expect(findShellSafetyViolation(`git -c user.name=x -c diff.external=sh commit -m "${PHRASE}"`)).not.toBeNull()
  })

  it('passes two harmless settings together', () => {
    expect(findShellSafetyViolation(`git -c user.name=x -c user.email=a@b.invalid commit -m "${PHRASE}"`)).toBeNull()
  })
})
