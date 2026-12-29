/** What a session that outlived an upgrade should be told when it asks for code that npm removed. The build splits into hashed `token-goat-chunk-*.mjs` files that are loaded the first time they are needed; `upgrade` replaces the install, so a session opened before it names a file that is gone and Node's own message says nothing of why. */

/** A chunk name the build emits (see CHUNK_PREFIX in esbuild.config.mjs). */
const OWN_CHUNK = /token-goat-chunk-[A-Za-z0-9_-]+\.mjs/

/** The message of `err`, and when it is Node failing to find one of token-goat's own chunks, a message that says token-goat was upgraded and the session has to be restarted. Any other error keeps its message. */
export function explainMissingOwnChunk(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const chunk = (err as { code?: unknown }).code === 'ERR_MODULE_NOT_FOUND' ? OWN_CHUNK.exec(err.message)?.[0] : undefined
  if (chunk === undefined) return err.message
  return `token-goat was upgraded while this session was open, so ${chunk} is no longer on disk. Restart this session (or the host that started it) to load the new version.`
}
