#!/usr/bin/env bash
# Read-only release drain preflight for migration 191 (card f3322b25, E767).
#
# Run from the repository root of the deployment that is about to ship,
# immediately before ship. It runs database/release-review-drain-preflight.sql
# in a READ ONLY transaction against this Compose project's database and
# prints every live review row that would see its input change.
#
# Exit status:
#   0  drained: nothing blocks; ship may proceed
#   3  HOLD: live review rows exist (listed); do not ship, re-run once they drain
#   1  the check itself could not run (no .env, database down, SQL error)
# It never writes and never fails the release: a hold is not a failure.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SQL="$HERE/release-review-drain-preflight.sql"

if [ ! -f .env ]; then
  echo "Error: .env not found. Run from the RelayHall repository root." >&2
  exit 1
fi
if [ -z "$(docker compose ps --status running -q relayhall-db)" ]; then
  echo "Error: the relayhall-db Compose service is not running." >&2
  exit 1
fi

if ! OUTPUT=$(docker compose exec -T relayhall-db sh -eu -c \
    'psql -X -v ON_ERROR_STOP=1 -q -A -F "|" -t -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$SQL"); then
  echo "Error: the drain preflight query did not run." >&2
  exit 1
fi

BLOCKING=$(printf '%s\n' "$OUTPUT" | grep -c '|' || true)
if [ "$BLOCKING" -gt 0 ]; then
  echo "HOLD: $BLOCKING live review row(s) would see their input change (kind|id|task|state|live until):"
  printf '%s\n' "$OUTPUT" | grep '|'
  exit 3
fi
echo "DRAINED: no live review rows; ship may proceed."
