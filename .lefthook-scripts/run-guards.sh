#!/usr/bin/env bash
# Pre-commit guard suite (about 2900 tests, takes minutes): on success it prints the worker line and totals.

# About half its output is the tests' own console writes, which an agent pays for in context per commit.

# Output is captured; replayed in full only on failure, failure path unchanged, as run-all-checks.sh does.
set -euo pipefail

source "$(git rev-parse --show-toplevel)/.lefthook-scripts/tmp-base.sh"
LOG="$(mktemp "${TMP_BASE}/token-goat-guards.XXXXXX")"

if node scripts/prepush-green.mjs run guards --publish index -- npm run test:guards:fast >"$LOG" 2>&1; then
  # Keeps the worker count and vitest totals in the hook output; the rest of the log is deleted.
  grep -E '^token-goat tests: maxWorkers=|^ *(Test Files|Tests|Duration) ' "$LOG" || true
  rm -f -- "$LOG"
  exit 0
fi

# The failing tests come first, so a long log does not bury them; a log with no readable name, or a missing node, prints nothing here.
node "$(git rev-parse --show-toplevel)/scripts/test-durations.mjs" "$LOG" --failed-names 20 2>/dev/null || true
# Kept on disk as well as printed, so a failed commit's log stays inspectable after the hook run.
echo "pre-commit: guards FAILED (full output below; log: $LOG)"
cat "$LOG"
exit 1
