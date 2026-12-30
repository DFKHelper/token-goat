/** The one rule for a file `token-goat index` leaves alone, shared by the index command and the reconcile sweep. */
import { isEmbeddableDocument } from './doc_embed_extract.js'
import { detectLanguageOfFile } from './parser_types.js'

/** True when `token-goat index` has nothing to do with the file: no known language (read from the file's head, so a sniffed `.cls` counts) and not a document whose text is embedded. The `index` command and the reconcile sweep both call this, so a sweep never adds a file that `index` would skip. */
export function indexSkipsFile(filePath: string): boolean {
  return detectLanguageOfFile(filePath) === 'unknown' && !isEmbeddableDocument(filePath)
}
