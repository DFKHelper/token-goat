// Only flags that stand before the script name belong to node: a script with its own `-p` or `-e` flag is no one-liner (w401 bug 5).

import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'

import { resolveFilter } from '../src/bash_runner.js'
import { compressOutput, selectFilter } from '../src/tool_filters/index.js'

// PROVENANCE FORMAT-DERIVED: the option syntax is from `node --help` (v26.13.1), whose usage line is `node [options] [ script.js ] [arguments]`, so everything after the script name is the script's own argument; the output is a plain server log built by repetition.
function serverLog(): string {
  const lines = Array.from({ length: 400 }, (_, i) => `[server] request ${i} served route /api/items/${i} status 200 in ${i % 40} ms`)
  lines.splice(200, 0, '[server] FATAL port 3000 is already in use, retrying on 3001')
  return lines.join('\n')
}

function shortened(command: string, output: string): string {
  const { filter, argv } = resolveFilter(command, undefined, tmpdir())
  return filter === null ? output : compressOutput(filter, output, '', 0, argv).text
}

describe('node: flags of the script are not node flags', () => {
  const scriptRows = [
    'node server.js -p 3000',
    'node server.js --port 3000 -e production',
    'node --require ./setup.js server.js -p 3000',
    'node --max-old-space-size=4096 server.js --print',
    'PORT=3000 node server.js -p 3000',
  ]
  for (const command of scriptRows) {
    it(`${command} is left whole`, () => {
      expect(selectFilter(command.split(' '))?.name).not.toBe('node')
      expect(shortened(command, serverLog())).toBe(serverLog())
    })
  }
})

describe('node: a true one-liner is still shortened', () => {
  const oneLiners = [
    'node -p process.versions',
    'node -e console.log(1)',
    'node --eval console.log(1)',
    'node --print process.versions',
    'node -r ./setup.js -e console.log(1)',
    'node --require ./setup.js --print 1',
    'node --max-old-space-size=4096 -p 1',
    'NODE_ENV=test node -p 1',
  ]
  for (const command of oneLiners) {
    it(`${command} reaches the node filter`, () => {
      expect(selectFilter(command.split(' '))?.name).toBe('node')
      expect(shortened(command, serverLog()).length).toBeLessThan(serverLog().length)
    })
  }
})
