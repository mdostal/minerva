#!/usr/bin/env bash
# Run pantheon-v2's shared conformance suites against Minerva (PANT-1250).
#
# The suites live in pantheon-v2, a private repo pulled in as an optional dependency pinned to a
# dev sha (package.json optionalDependencies). A clone without access to it installs fine, and this
# script then skips loudly instead of failing. Set MINERVA_REQUIRE_LIFECYCLE_CONTRACT=1 to make a
# missing suite a failure (the Pantheon lane and the review squad do).
#
# It typechecks the contract tests against the real contract types (tests/contract/tsconfig.json),
# then runs them under vitest with at most 2 workers. No network, board or credential is needed.
set -euo pipefail

cd "$(dirname "$0")/.."
suite="node_modules/pantheon-v2/contracts/l1/interaction-lifecycle.contract.ts"

if [[ ! -f "$suite" ]]; then
  echo "SKIPPED: pantheon-v2 contract suite not installed ($suite)." >&2
  echo "  It is an optional git dependency on a private repo; npm install with access to it, or" >&2
  echo "  set MINERVA_REQUIRE_LIFECYCLE_CONTRACT=1 to fail instead of skipping." >&2
  if [[ "${MINERVA_REQUIRE_LIFECYCLE_CONTRACT:-}" == "1" ]]; then
    exit 1
  fi
  exit 0
fi

npx tsc --noEmit -p tests/contract/tsconfig.json
npx vitest run --maxWorkers=2 --minWorkers=1 "$@"
