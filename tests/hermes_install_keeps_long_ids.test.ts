/** A Hermes config.yaml with no comment took the dump rewrite, and js-yaml reads an integer past 2^53 as a rounded number, so an unquoted Discord id such as 1234567890123456789 came back as 1234567890123456800 and the bot stopped matching its channel; install and uninstall both reported success. Both directions must leave the user's own lines byte for byte. PROVENANCE: HAND-DERIVED, config text written here; the ids are 19-digit Discord snowflakes, which exceed Number.MAX_SAFE_INTEGER (9007199254740991). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installHermes, uninstallHermes } from '../src/bridges/hermes_install.js'

const USER_LINES = ['discord:', '  free_response_channels: [1234567890123456789]', '  home_channel: 9007199254740993', 'model: gpt-5']

describe('Hermes install and uninstall keep integers too large for a JavaScript number', () => {
  let tmp = ''
  let configPath = ''
  let savedHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-ids-'))
    const home = path.join(tmp, 'hermes')
    fs.mkdirSync(home, { recursive: true })
    savedHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
    configPath = path.join(home, 'config.yaml')
  })

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = savedHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const lines = (): string[] => fs.readFileSync(configPath, 'utf8').split('\n')

  it('install leaves every user line exactly as written', () => {
    fs.writeFileSync(configPath, USER_LINES.join('\n') + '\n')
    installHermes()
    const after = lines()
    for (const line of USER_LINES) expect(after, `the line ${JSON.stringify(line)} did not survive`).toContain(line)
    expect(after.join('\n')).toContain('hooks:')
  })

  it('uninstall leaves every user line exactly as written', () => {
    // A comment makes install take the line edit, which keeps the ids; removing the comment afterwards gives a comment-free config that holds token-goat rows.
    fs.writeFileSync(configPath, ['# kept for the setup', ...USER_LINES].join('\n') + '\n')
    installHermes()
    fs.writeFileSync(configPath, lines().filter((l) => l !== '# kept for the setup').join('\n'))
    expect(lines()).toContain('  home_channel: 9007199254740993')
    expect(uninstallHermes()).toBe(true)
    const after = lines()
    for (const line of USER_LINES) expect(after, `the line ${JSON.stringify(line)} did not survive`).toContain(line)
    expect(after.join('\n')).not.toContain('token-goat')
  })
})
