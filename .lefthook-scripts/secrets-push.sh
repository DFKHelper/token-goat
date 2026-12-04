#!/usr/bin/env bash
# Pre-push secret scan, the `secrets` leg of run-all-checks.sh: HEAD's tree, then each pushed commit range.

# Usage: secrets-push.sh <repo root> <scratch dir>, with git's pre-push ref lines on stdin.

# Mirrors the CI `secrets` job: same binary, config and flags.

# With no ref lines, HEAD's whole history is scanned.

set -euo pipefail

repo=$1
scratch=$2
zero_re='^0+$'

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "pre-push: gitleaks is not installed, so the secret scan cannot run. Install it, then push again (see the Install gitleaks step in .github/workflows/ci.yml)."
  exit 1
fi

# Removed on exit here; a stop that kills this script skips the trap, so the caller removes it too.
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT TERM HUP

cd "$repo"

# Scans HEAD's tree through a scratch index, so a staged file the push does not carry cannot fail it.
tree="$scratch/tracked"
mkdir -p -- "$tree"
GIT_INDEX_FILE="$scratch/index" git read-tree HEAD
GIT_INDEX_FILE="$scratch/index" git checkout-index -a --prefix="$tree/"
(cd "$tree" && gitleaks dir . --config=.gitleaks.toml --redact --exit-code 1 --no-banner --verbose)

input="$(cat)"
if [[ -z "$input" ]]; then
  input="HEAD $(git rev-parse HEAD) HEAD 0000000000000000000000000000000000000000"
fi

status=0
while read -r local_ref local_sha remote_ref remote_sha; do
  # A deleted ref adds no commits.
  if [[ "$local_sha" =~ $zero_re ]]; then continue; fi
  if [[ "$remote_sha" =~ $zero_re ]]; then
    # A new ref scans its whole history: a remote-tracking ref may hold a commit this push still sends.
    rev=("$local_sha")
  else
    rev=("$remote_sha..$local_sha")
  fi
  # gitleaks exits 0 on an unreadable range, so git lists it first: an unknown remote sha fails the push.
  if ! git rev-list "${rev[@]}" >/dev/null 2>&1; then
    echo "pre-push: cannot list the commits ${rev[*]} for $local_ref, so they cannot be scanned. Fetch the remote, then push again."
    status=1
    continue
  fi
  # Runs from the pushed tree so --config names the .gitleaks.toml being pushed, not the working copy.
  if ! (cd "$tree" && gitleaks git "$repo" --log-opts="${rev[*]}" --config=.gitleaks.toml --redact --exit-code 1 --no-banner --verbose) </dev/null; then
    status=1
  fi
done <<<"$input"

exit "$status"
