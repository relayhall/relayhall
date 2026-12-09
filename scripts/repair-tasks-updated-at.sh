#!/usr/bin/env bash
# repair-tasks-updated-at.sh -- restore tasks.updated_at that a deploy backfill overwrote in bulk.
#
#   export  Run against a restore of the PRE-deploy backup (never the live database):
#             repair-tasks-updated-at.sh export --out snapshot.csv
#           writes id, updated_at and a row hash for every Task.
#
#   repair  Run against the database to repair, with the snapshot:
#             repair-tasks-updated-at.sh repair --snapshot snapshot.csv \
#               --deploy-at 2026-11-29T05:12:00Z --dump-at 2026-11-29T04:42:46Z \
#               [--expect-sha256 HEX] [--diff-out diff.csv] [--apply]
#           Without --apply it is a DRY RUN: the whole repair runs in one
#           transaction and is rolled back, and the report and the per-Task diff show
#           exactly what --apply would write. With --apply the same transaction commits.
#           --dump-at is the instant the snapshot's backup was taken; --deploy-at is the
#           deploy time (the bulk overwrite is found within -15/+30 minutes of it).
#
# The connection comes from the usual libpq environment (PGHOST, PGPORT, PGUSER,
# PGDATABASE, PGPASSFILE, ...); PSQL names the psql binary. Nothing is printed
# that is secret. See repair-tasks-updated-at.sql for the rules the repair follows.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
psql_bin="${PSQL:-psql}"

die() { echo "repair-tasks-updated-at: $*" >&2; exit 2; }
safe_path() { [[ "$1" =~ ^[A-Za-z0-9_./:@+=-]+$ ]] || die "path '$1' has characters this script will not pass to psql"; }
safe_ts() { [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$ ]] || die "timestamp '$1' must look like 2026-11-29T05:12:00Z (UTC)"; }

mode="${1:-}"; [[ -n "$mode" ]] && shift || die "usage: $0 export|repair ... (see the header of this file)"

need_arg() { [[ $# -ge 2 ]] || die "$1 requires a value"; }
case "$mode" in
  export)
    out=""
    while [[ $# -gt 0 ]]; do case "$1" in
      --out) need_arg "$@"; out="$2"; shift 2;;
      *) die "unknown option $1";;
    esac; done
    [[ -n "$out" ]] || die "export needs --out FILE"
    safe_path "$out"
    [[ ! -e "$out" ]] || die "$out already exists"
    script="$(mktemp)"; trap 'rm -f "$script"' EXIT
    {
      echo "\\set ON_ERROR_STOP on"
      echo "\\i $here/repair-tasks-updated-at-hash.sql"
      echo "SET default_transaction_read_only = on;"
      echo "\\copy (SELECT id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at, pg_temp.repair_task_row_hash(t) AS row_hash FROM tasks t ORDER BY id) TO '$out' CSV HEADER"
    } > "$script"
    "$psql_bin" -X -q -f "$script"
    echo "exported $(($(wc -l < "$out") - 1)) Tasks to $out"
    sha256sum "$out"
    ;;
  repair)
    snapshot=""; deploy_at=""; dump_at=""; expect=""; diff_out=""; finish="ROLLBACK"
    while [[ $# -gt 0 ]]; do case "$1" in
      --snapshot) need_arg "$@"; snapshot="$2"; shift 2;;
      --deploy-at) need_arg "$@"; deploy_at="$2"; shift 2;;
      --dump-at) need_arg "$@"; dump_at="$2"; shift 2;;
      --expect-sha256) need_arg "$@"; expect="${2,,}"; shift 2;;
      --diff-out) need_arg "$@"; diff_out="$2"; shift 2;;
      --apply) finish="COMMIT"; shift;;
      *) die "unknown option $1";;
    esac; done
    [[ -z "$expect" || "$expect" =~ ^[0-9a-f]{64}$ ]] || die "--expect-sha256 must be 64 hexadecimal characters"
    [[ -n "$snapshot" && -n "$deploy_at" && -n "$dump_at" ]] || die "repair needs --snapshot, --deploy-at and --dump-at"
    [[ -r "$snapshot" ]] || die "cannot read $snapshot"
    safe_path "$snapshot"; safe_ts "$deploy_at"; safe_ts "$dump_at"
    [[ -z "$diff_out" ]] || { safe_path "$diff_out"; [[ ! -e "$diff_out" ]] || die "$diff_out already exists"; }
    actual="$(sha256sum "$snapshot" | cut -d' ' -f1)"
    echo "snapshot sha256: $actual"
    if [[ -n "$expect" && "$expect" != "$actual" ]]; then die "snapshot sha256 does not match --expect-sha256"; fi
    script="$(mktemp)"; trap 'rm -f "$script"' EXIT
    {
      echo "\\set ON_ERROR_STOP on"
      echo "\\i $here/repair-tasks-updated-at-hash.sql"
      echo "DROP TABLE IF EXISTS pg_temp.repair_snapshot, pg_temp.repair_params;"
      echo "CREATE TEMP TABLE repair_snapshot (id uuid PRIMARY KEY, updated_at timestamptz NOT NULL, row_hash text NOT NULL);"
      echo "CREATE TEMP TABLE repair_params (dump_at timestamptz NOT NULL, deploy_at timestamptz NOT NULL);"
      echo "INSERT INTO repair_params VALUES ('$dump_at', '$deploy_at');"
      echo "\\copy repair_snapshot FROM '$snapshot' CSV HEADER"
      echo "\\i $here/repair-tasks-updated-at.sql"
      if [[ -n "$diff_out" ]]; then
        echo "\\copy (SELECT id, live_updated_at, snapshot_updated_at, verdict FROM repair_plan ORDER BY id) TO '$diff_out' CSV HEADER"
      fi
      echo "$finish;"
      echo "SELECT 'finished' AS item, '$finish' AS value;"
    } > "$script"
    [[ "$finish" == "COMMIT" ]] && echo "mode: APPLY (commits)" || echo "mode: DRY RUN (rolls back)"
    "$psql_bin" -X -q -f "$script"
    ;;
  *) die "unknown mode '$mode'";;
esac
