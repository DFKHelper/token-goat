#!/usr/bin/env bash
# Pre-commit secret scan of the staged index, silent on success.

# Mirrors the CI `secrets` job: same binary, config and flags, so a passing commit cannot redden it.

# A missing binary is a hard failure, never a skip: a skip would reopen the gap this closes.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "pre-commit: gitleaks is not installed, so the secret scan cannot run."
  echo "Install it, then commit again:"
  echo "  scoop install gitleaks        # Windows"
  echo "  brew install gitleaks         # macOS"
  echo "Other platforms, and the version and checksum CI pins, are in the"
  echo "'Install gitleaks' step of .github/workflows/ci.yml."
  exit 1
fi

source "$(git rev-parse --show-toplevel)/.lefthook-scripts/tmp-base.sh"
LOG="$(mktemp "${TMP_BASE}/token-goat-secrets.XXXXXX")"

# The config the commit records: the staged copy, else HEAD's. A working-copy edit to it is never read.
CONFIG="$(mktemp "${TMP_BASE}/token-goat-secrets-config.XXXXXX")"
trap 'rm -f -- "$CONFIG"' EXIT
if ! git show ":.gitleaks.toml" >"$CONFIG" 2>/dev/null && ! git show "HEAD:.gitleaks.toml" >"$CONFIG" 2>/dev/null; then
  echo "pre-commit: .gitleaks.toml is neither staged nor committed, so the secret scan cannot run."
  exit 1
fi

# Scans the staged index, the content this commit records; unstaged edits are not part of it.
if gitleaks git . --staged --config="$CONFIG" --redact --exit-code 1 --verbose --no-banner >"$LOG" 2>&1; then
  rm -f -- "$LOG"
  exit 0
fi

# --redact keeps the secret out of the output; the log stays on disk after the hook run for inspection.
echo "pre-commit: gitleaks FOUND SOMETHING (full output below; log: $LOG)"
cat "$LOG"
exit 1
