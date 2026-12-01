#!/usr/bin/env bash
# Pre-commit guard suite: on success it prints only the worker line and the vitest totals.
#
# `npm run test:guards` runs about 2900 tests in about 220 files and takes minutes, not seconds (360 s wall at --maxWorkers=4 on a quiet host, 2026-11-09; the slowest files spawn a process per row). The
# commands those guards exercise print their own stdout as they run, so a clean
# run still emits ~150 lines nobody reads. Switching vitest reporters does not
# fix it -- roughly half that output is the tests' own console writes, which
# every reporter passes through. That is merely untidy for a human and
# genuinely expensive for an agent, which puts all of it into a model's context
# on every single commit.
#
# So the output is captured and replayed in full only when the suite fails. The
# failure path is strictly unchanged: same lines, same order, same exit code.
# Mirrors the capture-then-report-on-failure shape of run-all-checks.sh, which
# does the same thing for the pre-push tier.
set -euo pipefail

source "$(git rev-parse --show-toplevel)/.lefthook-scripts/tmp-base.sh"
LOG="$(mktemp "${TMP_BASE}/token-goat-guards.XXXXXX")"

if node scripts/prepush-green.mjs run guards -- npm run test:guards >"$LOG" 2>&1; then
  # Keeps the worker count and vitest totals in the hook output; the rest of the log is deleted.
  grep -E '^token-goat tests: maxWorkers=|^ *(Test Files|Tests|Duration) ' "$LOG" || true
  rm -f -- "$LOG"
  exit 0
fi

# Kept on disk as well as printed: a failure here blocks a commit, and the log
# outliving the hook run is what makes it inspectable afterwards.
echo "pre-commit: guards FAILED (full output below; log: $LOG)"
cat "$LOG"
exit 1
