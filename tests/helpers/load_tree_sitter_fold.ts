/** Importing this file loads the tree-sitter parse code the hook's sync folds need, for a test that calls a sync handler directly. The hook loads it on first need (src/tree_sitter_fold.ts), and its async owners await that load before folding; a test that skips the owner has to do the same, and it does it here once per test file, so the files that never fold do not pay for it. tests/tree_sitter_fold_lazy.test.ts proves the unloaded state and never imports this. */
import { loadTreeSitterFold } from '../../src/tree_sitter_fold.js'

await loadTreeSitterFold()
