#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
node scripts/prepush-green.mjs run lint -- npm run lint
# The cached lint above replays a test file's result while that file's own text is unchanged, though no-floating-promises reads types in other files; this run has its own green record, which a cached run never writes.
node scripts/prepush-green.mjs run lint-tests-uncached -- node scripts/lint-shards.mjs --no-cache tests
