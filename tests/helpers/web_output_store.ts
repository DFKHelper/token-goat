import { storeWebOutput } from '../../src/web_cache.js'

/** Store a web body for a test; throws, rather than returning null, when the store is refused. */
export function storeWebOutputOrThrow(url: string, content: string, dedupKey?: string, rawContent?: string): string {
  const id = storeWebOutput(url, content, dedupKey, rawContent)
  if (id === null) throw new Error(`storeWebOutput refused the blob for ${url}`)
  return id
}
