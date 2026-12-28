/** A stand-in for the token-goat command line tool as the extension talks to it: `mcp-status`, `compress-text --file` (which stores the text and prints only its header lines) and `retrieve <id>` (which prints the stored text). Provenance: FORMAT-DERIVED from src/cli.ts::formatCompression and src/cli.ts::cmdRetrieve; the masking the real tool does is not simulated. */
import * as fs from 'node:fs'

import type { Mock } from 'vitest'

export interface StoredTextToolOptions {
  /** Whether `mcp-status` reports the decoder as configured. */
  decoder: boolean
  /** Answers a command first; `undefined` leaves it to the stand-in. */
  extra?: (args: string[]) => Promise<string | undefined> | string | undefined
}

export function stubStoredTextTool(runTokenGoat: Mock, options: StoredTextToolOptions): void {
  const stored = new Map<string, string>()
  runTokenGoat.mockImplementation(async (args: string[]) => {
    const extra = await options.extra?.(args)
    if (extra !== undefined) return extra
    if (args[0] === 'compress-text') {
      const id = `stub${stored.size}`
      stored.set(id, fs.readFileSync(args[2] as string, 'utf8'))
      return `id: ${id}\nrecovery: token-goat retrieve ${id}\npayload withheld: inlining it would cost more tokens than the original text; pass --payload to print it anyway`
    }
    if (args[0] === 'retrieve') return stored.get(args[1] as string) ?? ''
    return JSON.stringify({ configured: options.decoder, checkedPaths: [] })
  })
}
