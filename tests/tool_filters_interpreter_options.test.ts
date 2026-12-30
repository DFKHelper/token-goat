/** A Python module run behind interpreter options reaches the filter of the module; a script's own arguments never do. Provenance: HAND-DERIVED from the interpreter's documented option grammar (`python -h`: -P, -u, -X value, -W value; the Windows launcher takes -3.11 style version options). */
import { describe, expect, it } from 'vitest'

import { detectFromCommand } from '../src/tool_filters/dispatch.js'
import { stripPrefixes } from '../src/tool_filters/helpers.js'

function nameOf(command: string): string | undefined {
  return detectFromCommand(command)?.filter.name
}

describe('interpreter options before the module flag', () => {
  it('finds pytest behind the safe-path option', () => {
    expect(stripPrefixes(['python', '-P', '-m', 'pytest', '-q'])).toEqual(['pytest', '-q'])
    expect(nameOf('python -P -m pytest tests')).toBe(nameOf('python -m pytest tests'))
    expect(nameOf('python -P -m pytest tests')).not.toBe('generic')
  })

  it('finds pytest behind options with values and through the Windows launcher', () => {
    expect(stripPrefixes(['python3', '-u', '-X', 'dev', '-W', 'error', '-m', 'pytest'])).toEqual(['pytest'])
    expect(stripPrefixes(['py', '-3.11', '-m', 'pytest', '-x'])).toEqual(['pytest', '-x'])
    expect(nameOf('py -3.11 -m pytest')).toBe(nameOf('pytest'))
  })

  it('leaves a script that carries -m in its own arguments alone', () => {
    expect(stripPrefixes(['python', 'script.py', '-m', 'pytest'])).toEqual(['python', 'script.py', '-m', 'pytest'])
    expect(stripPrefixes(['python', '-P', 'script.py', '-m', 'pytest'])).toEqual(['python', '-P', 'script.py', '-m', 'pytest'])
  })

  it('leaves inline code followed by -m alone', () => {
    expect(stripPrefixes(['python', '-c', 'print(1)', '-m', 'pytest'])).toEqual(['python', '-c', 'print(1)', '-m', 'pytest'])
    expect(stripPrefixes(['python', '-c', '-m', 'pytest'])).toEqual(['python', '-c', '-m', 'pytest'])
  })

  it('leaves an option it does not know alone', () => {
    expect(stripPrefixes(['python', '--weird', '-m', 'pytest'])).toEqual(['python', '--weird', '-m', 'pytest'])
  })
})
