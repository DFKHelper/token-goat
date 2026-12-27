// Provenance: HAND-DERIVED: the server announces a 200 reply of 1000 bytes, sends 20 of them and destroys the socket, which is how a dropped connection looks to the client.
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import { fetchViaHttp } from '../src/cli_upgrade.js'

describe('fetchViaHttp when the registry drops the connection inside the body', () => {
  let server: http.Server | undefined

  afterEach(async () => {
    const closing = server
    server = undefined
    closing?.closeAllConnections()
    await new Promise<void>((resolve) => (closing === undefined ? resolve() : closing.close(() => resolve())))
  })

  it('answers null at once, not after the idle deadline, and raises no uncaught error', async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' })
      res.write('{"version":"99.0.0",')
      setImmediate(() => res.socket?.destroy())
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`

    const uncaught: unknown[] = []
    const onUncaught = (e: unknown): void => { uncaught.push(e) }
    process.on('uncaughtException', onUncaught)
    const started = Date.now()
    let outcome: string | null | undefined
    try {
      outcome = await fetchViaHttp(url, 20_000)
    } finally {
      process.off('uncaughtException', onUncaught)
    }

    expect(uncaught).toEqual([])
    expect(outcome).toBeNull()
    expect(Date.now() - started, 'the call waited for the idle deadline instead of the drop').toBeLessThan(15_000)
  })
})
