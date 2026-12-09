#!/usr/bin/env bash
# Hostile-path checks for setup secrets and database recovery boundaries.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
# setup.sh asks the real Compose what it would pass to the backend before it
# generates a key set (scripts/test-first-install.py covers that path), so
# the mock below hands `compose config` to the real CLI; it needs no daemon.
REAL_DOCKER=$(command -v docker) || { echo 'the docker CLI (with compose) is required' >&2; exit 1; }
export REAL_DOCKER

cat > "$TMP/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [ "${1:-}" = "--version" ]; then echo 'Docker version test'; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "version" ]; then echo 'Docker Compose test'; exit 0; fi
if [ "${1:-}" = "run" ]; then
  printf '%s\n' '$2b$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuu'
  exit 0
fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "config" ]; then exec "$REAL_DOCKER" "$@"; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "ps" ]; then echo 'fake-db-id'; exit 0; fi
if [ "${1:-}" = "compose" ] && { [ "${2:-}" = "stop" ] || [ "${2:-}" = "start" ]; }; then
  if [ -n "${MOCK_DOCKER_LOG:-}" ]; then printf '%s\n' "$2" >> "$MOCK_DOCKER_LOG"; fi
  exit 0
fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "exec" ]; then
  case "$*" in
    *pg_dump*)
      printf '%s\n' 'partial-or-complete-sql'
      exit "${MOCK_DUMP_EXIT:-0}"
      ;;
    *psql*)
      count=0
      if [ -n "${MOCK_PSQL_STATE:-}" ] && [ -f "$MOCK_PSQL_STATE" ]; then count=$(cat "$MOCK_PSQL_STATE"); fi
      count=$((count + 1))
      if [ -n "${MOCK_PSQL_STATE:-}" ]; then printf '%s\n' "$count" > "$MOCK_PSQL_STATE"; fi
      if [ "$count" -eq 1 ]; then exit "${MOCK_PSQL_PRIMARY_EXIT:-0}"; fi
      exit "${MOCK_PSQL_ROLLBACK_EXIT:-0}"
      ;;
  esac
fi
echo "unexpected mock docker invocation: $*" >&2
exit 99
MOCK
chmod 755 "$TMP/bin/docker"

SETUP="$TMP/setup"
mkdir -p "$SETUP"
cp "$ROOT/setup.sh" "$ROOT/.env.example" "$ROOT/relayhall.config.example.json"   "$ROOT/docker-compose.yml" "$ROOT/relayhall.plugins.json" "$SETUP/"
(
  cd "$SETUP"
  printf '\n\n%s\n%s\n' 'test-password-only' '58084' | PATH="$TMP/bin:$PATH" ./setup.sh >"$TMP/first-install.out"
  [ "$(stat -c '%a' .env)" = 600 ]
  [ "$(stat -c '%a' relayhall.keys.env)" = 600 ]
  [ "$(stat -c '%a' data)" = 700 ]
  [ "$(stat -c '%a' backups)" = 700 ]
)

echo 'setup_secret_modes=pass'
# Owner ruling E543: the first-run Next Steps offer the default knowledge connector.
grep -q 'Default knowledge connector (RelayBrain' "$TMP/first-install.out"
grep -q '\./setup\.sh --with-default-knowledge' "$TMP/first-install.out"
grep -q 'sudo \./setup\.sh --with-knowledge-exporter' "$TMP/first-install.out"
echo 'setup_next_steps_default_knowledge=pass'

# Follow the generated setup env through the real Compose service declaration:
# a feature implemented in the backend is unreachable if Compose drops it.
# PyYAML is installed by the repository-contract job before this suite.
python3 - "$ROOT/docker-compose.yml" "$SETUP/.env" <<'PYSESSIONS'
import pathlib, sys, yaml
compose = yaml.safe_load(pathlib.Path(sys.argv[1]).read_text())
backend = compose["services"]["relayhall-backend"]["environment"]
health = compose["services"]["relayhall-backend"]["healthcheck"]
assert health["start_period"] == "180s", "cold first-install migration grace must be preserved"
assert (health["interval"], health["timeout"], health["retries"]) == ("30s", "10s", 3)
assert backend.get("RELAYHALL_SESSIONS") == "${RELAYHALL_SESSIONS:-on}", (
    "public Compose must forward the Account-session flag, default on, with explicit opt-out")
env = dict(line.split("=", 1) for line in pathlib.Path(sys.argv[2]).read_text().splitlines()
           if line and not line.startswith("#") and "=" in line)
assert env.get("RELAYHALL_SESSIONS") == "on", "fresh setup must enable named Account login"
PYSESSIONS
echo 'fresh_account_session_carriage=pass'

# The OTLP/gRPC receiver (card dac2ca71 slice 2): OFF by default and
# empty-safe in the base file, so a fresh install binds no extra host port;
# the opt-in overlay turns it on at container port 4317 and publishes it on
# loopback unless the operator names another interface.
python3 - "$ROOT/docker-compose.yml" "$ROOT/docker-compose.otlp-grpc.yml" "$SETUP/.env" <<'PYOTLPGRPC'
import pathlib, sys, yaml
base = yaml.safe_load(pathlib.Path(sys.argv[1]).read_text())["services"]["relayhall-backend"]
overlay = yaml.safe_load(pathlib.Path(sys.argv[2]).read_text())["services"]["relayhall-backend"]
assert base["environment"].get("RELAYHALL_OTLP_GRPC_PORT") == "${RELAYHALL_OTLP_GRPC_PORT:-}", (
    "the base Compose file must forward the OTLP/gRPC port empty-safe (empty = no listener)")
assert not any("4317" in str(port) for port in base.get("ports", [])), (
    "the base Compose file must not publish the OTLP/gRPC port: a fresh install binds no extra host port")
assert overlay["environment"] == {"RELAYHALL_OTLP_GRPC_PORT": "4317"}, "the overlay turns the receiver on at 4317"
assert overlay["ports"] == ["${OTLP_GRPC_BIND_ADDRESS:-127.0.0.1}:${OTLP_GRPC_HOST_PORT:-4317}:4317"], (
    "the overlay publishes container port 4317 on loopback by default")
env = dict(line.split("=", 1) for line in pathlib.Path(sys.argv[3]).read_text().splitlines()
           if line and not line.startswith("#") and "=" in line)
assert env.get("RELAYHALL_OTLP_GRPC_PORT", "") == "", "fresh setup must leave the OTLP/gRPC receiver off"
PYOTLPGRPC
echo 'otlp_grpc_receiver_opt_in=pass'

BACKUP_ROOT="$TMP/backup"
mkdir -p "$BACKUP_ROOT"
printf '%s\n' 'BACKUP_DIR=./backups' 'KEEP_BACKUPS=7' > "$BACKUP_ROOT/.env"
set +e
(
  cd "$BACKUP_ROOT"
  PATH="$TMP/bin:$PATH" MOCK_DUMP_EXIT=42 "$ROOT/database/backup.sh" >/dev/null 2>&1
)
FAIL_RC=$?
set -e
[ "$FAIL_RC" = 42 ]
shopt -s nullglob
FAILED_FINALS=("$BACKUP_ROOT"/backups/relayhall_*.sql.gz)
FAILED_TEMPS=("$BACKUP_ROOT"/backups/.relayhall_*.sql.gz)
[ "${#FAILED_FINALS[@]}" = 0 ]
[ "${#FAILED_TEMPS[@]}" = 0 ]

echo 'failed_backup_cleanup=pass'

(
  cd "$BACKUP_ROOT"
  PATH="$TMP/bin:$PATH" MOCK_DUMP_EXIT=0 "$ROOT/database/backup.sh" >/dev/null
)
SUCCESSFUL=("$BACKUP_ROOT"/backups/relayhall_*.sql.gz)
[ "${#SUCCESSFUL[@]}" = 1 ]
gzip -t "${SUCCESSFUL[0]}"
[ "$(stat -c '%a' "${SUCCESSFUL[0]}")" = 600 ]
[ "$(stat -c '%a' "$BACKUP_ROOT/backups")" = 700 ]

echo 'atomic_backup_modes=pass'

run_restore_probe() {
  local root=$1 rollback_exit=$2 expected_rc=$3 expected_starts=$4
  mkdir -p "$root"
  printf '%s\n' 'BACKUP_DIR=./backups' > "$root/.env"
  printf '%s\n' 'requested-restore-sql' | gzip > "$root/requested.sql.gz"
  : > "$root/docker.log"
  rm -f "$root/psql.count"
  set +e
  (
    cd "$root"
    PATH="$TMP/bin:$PATH" \
      MOCK_DOCKER_LOG="$root/docker.log" \
      MOCK_PSQL_STATE="$root/psql.count" \
      MOCK_PSQL_PRIMARY_EXIT=17 \
      MOCK_PSQL_ROLLBACK_EXIT="$rollback_exit" \
      "$ROOT/database/restore.sh" --yes requested.sql.gz >stdout.log 2>stderr.log
  )
  local rc=$?
  set -e
  [ "$rc" = "$expected_rc" ]
  local starts
  starts=$(grep -c '^start$' "$root/docker.log" || true)
  [ "$starts" = "$expected_starts" ]
  [ "$(cat "$root/psql.count")" = 2 ]
  local safety=("$root"/backups/pre-restore_*.sql.gz)
  [ "${#safety[@]}" = 1 ]
  [ "$(stat -c '%a' "${safety[0]}")" = 600 ]
  [ "$(stat -c '%a' "$root/backups")" = 700 ]
}

run_restore_probe "$TMP/restore-rollback-pass" 0 17 1
echo 'restore_rollback_restart=pass'

run_restore_probe "$TMP/restore-rollback-fail" 23 23 0
grep -q 'backend remains stopped for manual recovery' "$TMP/restore-rollback-fail/stderr.log"
echo 'restore_double_failure_stays_stopped=pass'

cat > "$TMP/bin/node" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [ "$1" = "dist/db/migrate.js" ]; then
  count=0
  [ ! -f "$MOCK_NODE_STATE" ] || count=$(cat "$MOCK_NODE_STATE")
  count=$((count + 1))
  printf '%s\n' "$count" > "$MOCK_NODE_STATE"
  [ "$count" -ge 3 ]
  exit
fi
if [ "$1" = "dist/server.js" ]; then
  : > "$MOCK_SERVER_STARTED"
  exit 0
fi
exit 99
MOCK
cat > "$TMP/bin/sleep" <<'MOCK'
#!/usr/bin/env sh
exit 0
MOCK
chmod 755 "$TMP/bin/node" "$TMP/bin/sleep"
PATH="$TMP/bin:$PATH" MOCK_NODE_STATE="$TMP/node.count" MOCK_SERVER_STARTED="$TMP/server.started" \
  MIGRATION_STARTUP_ATTEMPTS=3 MIGRATION_STARTUP_DELAY_SECONDS=0 "$ROOT/backend/start.sh" >/dev/null 2>&1
[ "$(cat "$TMP/node.count")" = 3 ]
[ -f "$TMP/server.started" ]
echo 'bounded_migration_readiness_retry=pass'

run_invalid_migration_config_probe() {
  local label=$1
  local attempts=$2
  local delay=$3
  local state="$TMP/${label}.node.count"
  local started="$TMP/${label}.server.started"
  local stderr="$TMP/${label}.stderr.log"
  set +e
  PATH="$TMP/bin:$PATH" MOCK_NODE_STATE="$state" MOCK_SERVER_STARTED="$started" \
    MIGRATION_STARTUP_ATTEMPTS="$attempts" MIGRATION_STARTUP_DELAY_SECONDS="$delay" \
    "$ROOT/backend/start.sh" >/dev/null 2>"$stderr"
  local rc=$?
  set -e
  [ "$rc" = 1 ]
  [ ! -e "$state" ]
  [ ! -e "$started" ]
}

run_invalid_migration_config_probe invalid-attempts-text abc 0
grep -q 'MIGRATION_STARTUP_ATTEMPTS must be an integer from 1 to 100' "$TMP/invalid-attempts-text.stderr.log"
run_invalid_migration_config_probe invalid-attempts-zero 0 0
grep -q 'MIGRATION_STARTUP_ATTEMPTS must be an integer from 1 to 100' "$TMP/invalid-attempts-zero.stderr.log"
run_invalid_migration_config_probe invalid-attempts-overflow 999999999999999999999999999999999999 0
grep -q 'MIGRATION_STARTUP_ATTEMPTS must be an integer from 1 to 100' "$TMP/invalid-attempts-overflow.stderr.log"
run_invalid_migration_config_probe invalid-attempts-over-limit 101 0
grep -q 'MIGRATION_STARTUP_ATTEMPTS must be an integer from 1 to 100' "$TMP/invalid-attempts-over-limit.stderr.log"
run_invalid_migration_config_probe invalid-delay 3 abc
grep -q 'MIGRATION_STARTUP_DELAY_SECONDS must be an integer from 0 to 300' "$TMP/invalid-delay.stderr.log"
run_invalid_migration_config_probe invalid-delay-overflow 3 999999999999999999999999999999999999
grep -q 'MIGRATION_STARTUP_DELAY_SECONDS must be an integer from 0 to 300' "$TMP/invalid-delay-overflow.stderr.log"
run_invalid_migration_config_probe invalid-delay-over-limit 3 301
grep -q 'MIGRATION_STARTUP_DELAY_SECONDS must be an integer from 0 to 300' "$TMP/invalid-delay-over-limit.stderr.log"
echo 'migration_retry_config_validation=pass'
grep -Fq 'RUN chmod 0755 /entrypoint.sh /start.sh' "$ROOT/backend/Dockerfile"
grep -Fq '&& chmod -R a+rX /app/dist/migrations /app/scripts' "$ROOT/backend/Dockerfile"
echo 'container_runtime_asset_modes=pass'

python3 "$ROOT/scripts/lifecycle-state-digest.py" --self-test
echo 'lifecycle_state_digest_contract=pass'

# ── D1-d (owner ruling E500): sudo ./setup.sh --with-knowledge-exporter --service <id> ──
#
# The root act runs against a mocked Docker (the backend's main process, the
# database read, the volume seed) and mocked `id`/`chown`, so it needs neither
# a daemon nor root; `compose config` is the real CLI, so the override is read
# back the way Compose reads it. Each guard has a negative control, and the
# seed-once and root guards each a mutant that must turn this check red.
EXP_BIN="$TMP/exporter-bin"
mkdir -p "$EXP_BIN"
cat > "$EXP_BIN/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
log() { printf '%s\n' "$*" >> "$MOCK_EXPORTER_LOG"; }
if [ "${1:-}" = "--version" ]; then echo 'Docker version test'; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "version" ]; then echo 'Docker Compose test'; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "config" ]; then exec "$REAL_DOCKER" "$@"; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "ps" ]; then echo 'fake-backend-id'; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "exec" ]; then
  case "$*" in
    *"relayhall-backend cat /proc/1/status"*) printf 'Name:\tnode\nUid:\t1002\t1002\t1002\t1002\nGid:\t1003\t1003\t1003\t1003\n'; exit 0 ;;
    *relayhall-db*psql*) sql=$(cat); log "psql $sql"
      case "$sql" in
        *"s.slug = 'relaybrain'"*) printf '%b' "${MOCK_DEFAULT_ROWS:-}"; exit "${MOCK_DEFAULT_EXIT:-0}" ;;
      esac
      printf '%s\n' "${MOCK_SERVICE_STATE:-}"; exit 0 ;;
  esac
fi
if [ "${1:-}" = "volume" ] && [ "${2:-}" = "create" ]; then log "volume-create $3"; exit 0; fi
if [ "${1:-}" = "inspect" ]; then echo 'sha256:fakebackendimage'; exit 0; fi
if [ "${1:-}" = "run" ]; then log "seed ${*: -2}"; exit "${MOCK_SEED_EXIT:-0}"; fi
echo "unexpected mock docker invocation: $*" >&2
exit 99
MOCK
cat > "$EXP_BIN/id" <<'MOCK'
#!/usr/bin/env sh
if [ "$1" = "-u" ]; then echo "${MOCK_UID:-0}"; exit 0; fi
exec /usr/bin/id "$@"
MOCK
cat > "$EXP_BIN/chown" <<'MOCK'
#!/usr/bin/env bash
printf 'chown %s\n' "$*" >> "$MOCK_EXPORTER_LOG"
MOCK
chmod 755 "$EXP_BIN/docker" "$EXP_BIN/id" "$EXP_BIN/chown"

EXP_SERVICE=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
EXP_ACCOUNT=11111111-2222-4333-8444-555555555555
cat > "$TMP/exp-descriptor.json" <<'EOF'
{"options":[],"knowledgeSource":{"protocol_version":2,"compartment_mode":"dynamic-opaque","classes":[{"key":"notes","label":"Shared notes","content":"docs"}],"categories":["brain:note"]}}
EOF
cat > "$TMP/exp-owner-plane.json" <<'EOF'
{"knowledgeQueryEndpoint":"https://relaybrain-gateway:8443/knowledge/search","knowledgeGetEndpoint":"https://relaybrain-gateway:8443/knowledge/get","knowledgeWriteEndpoint":null,"knowledgeCoreCredentialRef":"knowledge-source/relaybrain","knowledgeClaimsMode":"asserted","knowledgeSubjectMode":"pairwise","knowledgeRelevantGroups":[],"knowledgeAllowedNetworks":null}
EOF
EXP_STATE_DIGEST=$(python3 "$ROOT/scripts/lifecycle-state-digest.py" --service-id "$EXP_SERVICE" --descriptor "$TMP/exp-descriptor.json" --owner-plane "$TMP/exp-owner-plane.json")
EXP_SERVICE_STATE=$(python3 - "$TMP/exp-descriptor.json" "$TMP/exp-owner-plane.json" <<'PYEXPSTATE'
import json, pathlib, sys
print(json.dumps({
    "descriptor": json.loads(pathlib.Path(sys.argv[1]).read_text()),
    "ownerPlane": json.loads(pathlib.Path(sys.argv[2]).read_text()),
}))
PYEXPSTATE
)

# One run of the root act in a fresh copy of the stack directory.
# <dir> <setup.sh to run> <service> <stdin answers> [env...]
run_exporter() {
  local dir=$1 script=$2 service=$3 answers=$4
  shift 4
  set +e
  (
    cd "$dir"
    printf '%b' "$answers" | env PATH="$EXP_BIN:$PATH" REAL_DOCKER="$REAL_DOCKER" MOCK_EXPORTER_LOG="$dir/exporter.log" \
      MOCK_SERVICE_STATE="$EXP_SERVICE_STATE" RELAYHALL_KNOWLEDGE_EXPORTER_ROOT="$dir/etc/relayhall/knowledge-exporter" "$@" \
      "$script" --with-knowledge-exporter --service "$service" >"$dir/stdout.log" 2>"$dir/stderr.log"
  )
  local rc=$?
  set -e
  return "$rc"
}

new_stack() {
  local dir=$1
  rm -rf "$dir"
  mkdir -p "$dir/scripts"
  cp "$ROOT/setup.sh" "$ROOT/docker-compose.yml" "$SETUP/.env" "$dir/"
  cp "$ROOT/scripts/lifecycle-state-digest.py" "$dir/scripts/"
  : > "$dir/exporter.log"
}

ANSWERS="https://board.example.org/api\nsource-config-7\n\n$EXP_ACCOUNT\n\n"

# Not root: refused, nothing written.
new_stack "$TMP/exp-nonroot"
if run_exporter "$TMP/exp-nonroot" ./setup.sh "$EXP_SERVICE" "$ANSWERS" MOCK_UID=1000; then exit 1; fi
grep -q 'run it as root' "$TMP/exp-nonroot/stderr.log"
[ ! -e "$TMP/exp-nonroot/etc" ]
[ ! -e "$TMP/exp-nonroot/docker-compose.knowledge-exporter.yml" ]
# A malformed id, an unregistered Service, and an invalid Service state: refused, nothing written.
new_stack "$TMP/exp-bad"
if run_exporter "$TMP/exp-bad" ./setup.sh not-a-uuid "$ANSWERS"; then exit 1; fi
grep -q -- '--service needs the Service id' "$TMP/exp-bad/stderr.log"
if run_exporter "$TMP/exp-bad" ./setup.sh "$EXP_SERVICE" "$ANSWERS" MOCK_SERVICE_STATE=; then exit 1; fi
grep -q 'not a published, registered knowledge source' "$TMP/exp-bad/stderr.log"
if run_exporter "$TMP/exp-bad" ./setup.sh "$EXP_SERVICE" "$ANSWERS" MOCK_SERVICE_STATE='{"descriptor":{"unknownField":1},"ownerPlane":{}}'; then exit 1; fi
grep -q 'Could not compute a valid state digest' "$TMP/exp-bad/stderr.log"
[ ! -e "$TMP/exp-bad/etc" ]
if grep -q '^seed' "$TMP/exp-bad/exporter.log"; then exit 1; fi
echo 'knowledge_exporter_refusals=pass'

# The act.
EXP="$TMP/exp-good"
new_stack "$EXP"
run_exporter "$EXP" ./setup.sh "$EXP_SERVICE" "$ANSWERS"
EXP_DIR="$EXP/etc/relayhall/knowledge-exporter/$EXP_SERVICE"
[ "$(stat -c '%a' "$EXP_DIR")" = 755 ]
[ "$(stat -c '%a' "$EXP/etc/relayhall/knowledge-exporter")" = 755 ]
[ "$(stat -c '%a' "$EXP_DIR/config.json")" = 640 ]
[ "$(stat -c '%a' "$EXP_DIR/lifecycle-key.pem")" = 640 ]
grep -q "^chown root:1003 $EXP_DIR/lifecycle-key.pem$" "$EXP/exporter.log"
# Written under a pending name, owned and moded, then renamed once the volume is seeded.
grep -q "^chown root:1003 $EXP_DIR/config.json.pending$" "$EXP/exporter.log"
[ ! -e "$EXP_DIR/config.json.pending" ]
openssl pkey -in "$EXP_DIR/lifecycle-key.pem" -noout -text 2>/dev/null | grep -q 'ED25519'
# The key is never printed.
if grep -q 'PRIVATE KEY' "$EXP/stdout.log" "$EXP/stderr.log"; then exit 1; fi
# The volume is created and seeded once, as PUID:PGID read from the backend.
grep -q '^volume-create relayhall-lifecycle$' "$EXP/exporter.log"
[ "$(grep -c '^seed 1002 1003$' "$EXP/exporter.log")" = 1 ]
grep -q "WHERE s.id = '$EXP_SERVICE'" "$EXP/exporter.log"
python3 - "$EXP_DIR/config.json" "$EXP_SERVICE" "$EXP_STATE_DIGEST" "$EXP_ACCOUNT" <<'PYEXPORTER'
import json, sys
c = json.load(open(sys.argv[1]))
assert "expectedServiceRevision" not in c, c
assert c == {
    "enabled": True, "sourceId": sys.argv[2], "sourceConfigVersion": "source-config-7",
    "acceptedServiceStates": [sys.argv[3]], "issuer": "https://board.example.org/api",
    "actorRef": "relayhall-knowledge-exporter", "accountSelection": "explicit", "projectSelection": "explicit",
    "accountIds": [sys.argv[4]], "projectIds": [], "projectGrants": [], "personalConsents": [],
    "keyRef": "file:/etc/relayhall-knowledge-exporter/lifecycle-key.pem", "kid": c["kid"],
    "outputPath": "/var/lib/relayhall-lifecycle/snapshot.jwt", "generationPath": "/var/lib/relayhall-lifecycle/generation.json",
}, c
assert c["kid"].startswith("lifecycle-")
PYEXPORTER
# The override is in COMPOSE_FILE, and Compose hands the backend the exporter.
grep -q '^COMPOSE_FILE=docker-compose.yml:docker-compose.knowledge-exporter.yml$' "$EXP/.env"
( cd "$EXP" && "$REAL_DOCKER" compose config --format json relayhall-backend ) > "$EXP/rendered.json"
python3 - "$EXP/rendered.json" "$EXP_DIR" <<'PYRENDER'
import json, sys
backend = json.load(open(sys.argv[1]))["services"]["relayhall-backend"]
assert backend["environment"]["RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG"] == "/etc/relayhall-knowledge-exporter/config.json"
mounts = {(m.get("source"), m["target"], m.get("read_only", False)) for m in backend["volumes"]}
assert (sys.argv[2], "/etc/relayhall-knowledge-exporter", True) in mounts, mounts
assert ("relayhall-lifecycle", "/var/lib/relayhall-lifecycle", False) in mounts, mounts
PYRENDER
echo 'knowledge_exporter_root_act=pass'

# A re-run for the same Service changes nothing and never seeds again.
KEY_BEFORE=$(sha256sum "$EXP_DIR/lifecycle-key.pem" "$EXP_DIR/config.json")
run_exporter "$EXP" ./setup.sh "$EXP_SERVICE" ""
[ "$(sha256sum "$EXP_DIR/lifecycle-key.pem" "$EXP_DIR/config.json")" = "$KEY_BEFORE" ]
[ "$(grep -c '^seed' "$EXP/exporter.log")" = 1 ]
[ "$(grep -c '^COMPOSE_FILE=' "$EXP/.env")" = 1 ]
grep -q 'kept unchanged' "$EXP/stdout.log"
# A second Service is refused: the core runs one exporter.
if run_exporter "$EXP" ./setup.sh bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee "$ANSWERS"; then exit 1; fi
grep -q 'already set up for Service' "$EXP/stderr.log"
[ ! -e "$EXP/etc/relayhall/knowledge-exporter/bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee" ]
# A volume that already holds a generation is never reseeded, and nothing is written.
new_stack "$TMP/exp-seeded"
if run_exporter "$TMP/exp-seeded" ./setup.sh "$EXP_SERVICE" "$ANSWERS" MOCK_SEED_EXIT=3; then exit 1; fi
grep -q 'already holds a generation' "$TMP/exp-seeded/stderr.log"
[ ! -e "$TMP/exp-seeded/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" ]
# The seeded refusal left no key and no pending configuration behind, so a
# re-run once the volume is sorted out completes (the act is resumable).
[ ! -e "$TMP/exp-seeded/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem" ]
[ ! -e "$TMP/exp-seeded/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json.pending" ]
run_exporter "$TMP/exp-seeded" ./setup.sh "$EXP_SERVICE" "$ANSWERS"
[ -e "$TMP/exp-seeded/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" ]
# A failed key generation before the volume is touched seeds nothing and blocks no re-run.
new_stack "$TMP/exp-nokey"
mkdir -p "$TMP/exp-nokey/bin"
printf '#!/bin/sh\nif [ "$1" = genpkey ]; then exit 1; fi\nexec /usr/bin/openssl "$@"\n' > "$TMP/exp-nokey/bin/openssl"
chmod 755 "$TMP/exp-nokey/bin/openssl"
if run_exporter "$TMP/exp-nokey" ./setup.sh "$EXP_SERVICE" "$ANSWERS" PATH="$TMP/exp-nokey/bin:$EXP_BIN:$PATH"; then exit 1; fi
grep -q 'could not generate the Ed25519 key' "$TMP/exp-nokey/stderr.log"
if grep -q '^seed' "$TMP/exp-nokey/exporter.log"; then exit 1; fi
run_exporter "$TMP/exp-nokey" ./setup.sh "$EXP_SERVICE" "$ANSWERS"
[ -e "$TMP/exp-nokey/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" ]
echo 'knowledge_exporter_seed_once=pass'

# A parent directory that already exists (an operator-chosen exporter root's
# parent) keeps its owner and mode: only what the act creates is touched.
new_stack "$TMP/exp-parent"
mkdir -p "$TMP/exp-parent/etc/relayhall"
chmod 0750 "$TMP/exp-parent/etc/relayhall"
run_exporter "$TMP/exp-parent" ./setup.sh "$EXP_SERVICE" "$ANSWERS"
[ "$(stat -c '%a' "$TMP/exp-parent/etc/relayhall")" = 750 ]
if grep -q "^chown root:root $TMP/exp-parent/etc/relayhall$" "$TMP/exp-parent/exporter.log"; then exit 1; fi
grep -q "^chown root:root $TMP/exp-parent/etc/relayhall/knowledge-exporter$" "$TMP/exp-parent/exporter.log"
[ "$(stat -c '%a' "$TMP/exp-parent/etc/relayhall/knowledge-exporter")" = 755 ]
echo 'knowledge_exporter_existing_parent_untouched=pass'

# MUTANTS: each guard withdrawn from a copy of setup.sh turns its check red.
new_stack "$TMP/exp-mutant-rerun"
sed 's/^    \[ -f "\$config" \] && rerun=1$/    : no rerun detection/' "$ROOT/setup.sh" > "$TMP/exp-mutant-rerun/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/exp-mutant-rerun/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/exp-mutant-rerun/setup-mutant.sh"
run_exporter "$TMP/exp-mutant-rerun" ./setup-mutant.sh "$EXP_SERVICE" "$ANSWERS"
run_exporter "$TMP/exp-mutant-rerun" ./setup-mutant.sh "$EXP_SERVICE" "$ANSWERS" || true
[ "$(grep -c '^seed' "$TMP/exp-mutant-rerun/exporter.log")" = 2 ]
new_stack "$TMP/exp-mutant-root"
sed 's/^    \[ "\$(id -u)" = 0 \] || exporter_refuse/    true || exporter_refuse/' "$ROOT/setup.sh" > "$TMP/exp-mutant-root/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/exp-mutant-root/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/exp-mutant-root/setup-mutant.sh"
run_exporter "$TMP/exp-mutant-root" ./setup-mutant.sh "$EXP_SERVICE" "$ANSWERS" MOCK_UID=1000
[ -e "$TMP/exp-mutant-root/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" ]
new_stack "$TMP/exp-mutant-parent"
mkdir -p "$TMP/exp-mutant-parent/etc/relayhall"
chmod 0750 "$TMP/exp-mutant-parent/etc/relayhall"
sed 's/^        created=\$(missing_directories "\$dir")$/        created="$(dirname "$EXPORTER_ROOT") $EXPORTER_ROOT $dir"/' "$ROOT/setup.sh" > "$TMP/exp-mutant-parent/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/exp-mutant-parent/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/exp-mutant-parent/setup-mutant.sh"
run_exporter "$TMP/exp-mutant-parent" ./setup-mutant.sh "$EXP_SERVICE" "$ANSWERS"
[ "$(stat -c '%a' "$TMP/exp-mutant-parent/etc/relayhall")" = 755 ]
new_stack "$TMP/exp-mutant-digest"
sed "s/grep -Eq '\\^sha256:\\[0-9a-f\\]{64}\\$'/true/" "$ROOT/setup.sh" > "$TMP/exp-mutant-digest/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/exp-mutant-digest/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/exp-mutant-digest/setup-mutant.sh"
run_exporter "$TMP/exp-mutant-digest" ./setup-mutant.sh "$EXP_SERVICE" "$ANSWERS" MOCK_SERVICE_STATE='{"descriptor":{"unknownField":1},"ownerPlane":{}}'
[ -e "$TMP/exp-mutant-digest/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" ]
echo 'knowledge_exporter_mutants=pass'

# ── Owner ruling E543: --service left out of --with-knowledge-exporter ──
#
# Exactly one published, registered Service with the slug relaybrain: setup
# shows its name, endpoint and pinned fingerprint and writes nothing until a
# person answers y. Two rows or none are refused; anything but y writes nothing.
DEF_FP=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
DEF_ROW="$EXP_SERVICE|https://relaybrain-gateway:8443/knowledge/search|$DEF_FP|RelayBrain\n"
written_nothing() {
  local dir=$1
  [ ! -e "$dir/etc/relayhall/knowledge-exporter" ]
  [ ! -e "$dir/docker-compose.knowledge-exporter.yml" ]
  if grep -q '^seed\|^volume-create' "$dir/exporter.log"; then return 1; fi
}
new_stack "$TMP/def-yes"
run_exporter "$TMP/def-yes" ./setup.sh "" "y\n$ANSWERS" MOCK_DEFAULT_ROWS="$DEF_ROW"
grep -q "s.slug = 'relaybrain' AND s.status = 'published' AND s.retired_at IS NULL LIMIT 2" "$TMP/def-yes/exporter.log"
grep -q "Service:     RelayBrain ($EXP_SERVICE)" "$TMP/def-yes/stdout.log"
grep -q 'Endpoint:    https://relaybrain-gateway:8443/knowledge/search' "$TMP/def-yes/stdout.log"
grep -q "Fingerprint: $DEF_FP" "$TMP/def-yes/stdout.log"
grep -q "Using default knowledge connector 'relaybrain' (service $EXP_SERVICE)" "$TMP/def-yes/stdout.log"
[ -e "$TMP/def-yes/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" ]
grep -q "WHERE s.id = '$EXP_SERVICE'" "$TMP/def-yes/exporter.log"
new_stack "$TMP/def-no"
if run_exporter "$TMP/def-no" ./setup.sh "" "n\n$ANSWERS" MOCK_DEFAULT_ROWS="$DEF_ROW"; then exit 1; fi
grep -q 'Not confirmed. Nothing was changed.' "$TMP/def-no/stderr.log"
written_nothing "$TMP/def-no"
new_stack "$TMP/def-empty-answer"
if run_exporter "$TMP/def-empty-answer" ./setup.sh "" "\n$ANSWERS" MOCK_DEFAULT_ROWS="$DEF_ROW"; then exit 1; fi
written_nothing "$TMP/def-empty-answer"
new_stack "$TMP/def-two"
if run_exporter "$TMP/def-two" ./setup.sh "" "y\n$ANSWERS" MOCK_DEFAULT_ROWS="$DEF_ROW$DEF_ROW"; then exit 1; fi
grep -q 'More than one registered' "$TMP/def-two/stderr.log"
written_nothing "$TMP/def-two"
new_stack "$TMP/def-none"
if run_exporter "$TMP/def-none" ./setup.sh "" "y\n$ANSWERS" MOCK_DEFAULT_ROWS=""; then exit 1; fi
grep -q -- '--with-default-knowledge' "$TMP/def-none/stderr.log"
grep -q 'relaybrain install register' "$TMP/def-none/stderr.log"
written_nothing "$TMP/def-none"
new_stack "$TMP/def-dbdown"
if run_exporter "$TMP/def-dbdown" ./setup.sh "" "y\n$ANSWERS" MOCK_DEFAULT_ROWS="" MOCK_DEFAULT_EXIT=2; then exit 1; fi
grep -q 'Could not read the registered knowledge sources' "$TMP/def-dbdown/stderr.log"
written_nothing "$TMP/def-dbdown"
# Not root is still refused first, before any database read.
new_stack "$TMP/def-nonroot"
if run_exporter "$TMP/def-nonroot" ./setup.sh "" "y\n$ANSWERS" MOCK_DEFAULT_ROWS="$DEF_ROW" MOCK_UID=1000; then exit 1; fi
if grep -q "s.slug = 'relaybrain'" "$TMP/def-nonroot/exporter.log"; then exit 1; fi
echo 'knowledge_exporter_default_service=pass'

# MUTANTS: the y/N confirmation and the one-row rule, each withdrawn, turn their checks red.
new_stack "$TMP/def-mutant-confirm"
sed 's/^        \*) exporter_refuse "Not confirmed. Nothing was changed." ;;$/        *) ;;/' "$ROOT/setup.sh" > "$TMP/def-mutant-confirm/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/def-mutant-confirm/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/def-mutant-confirm/setup-mutant.sh"
run_exporter "$TMP/def-mutant-confirm" ./setup-mutant.sh "" "n\n$ANSWERS" MOCK_DEFAULT_ROWS="$DEF_ROW"
if written_nothing "$TMP/def-mutant-confirm"; then exit 1; fi
new_stack "$TMP/def-mutant-two"
sed 's/^    \[ "\$count" = 1 \] || exporter_refuse/    true || exporter_refuse/' "$ROOT/setup.sh" > "$TMP/def-mutant-two/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/def-mutant-two/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/def-mutant-two/setup-mutant.sh"
run_exporter "$TMP/def-mutant-two" ./setup-mutant.sh "" "y\n$ANSWERS" MOCK_DEFAULT_ROWS="$DEF_ROW$DEF_ROW" || true
if grep -q 'More than one registered' "$TMP/def-mutant-two/stderr.log"; then exit 1; fi
echo 'knowledge_exporter_default_service_mutants=pass'

# ── Owner ruling E543: ./setup.sh --with-default-knowledge (read-only) ──
DK_BIN="$TMP/default-knowledge-bin"
mkdir -p "$DK_BIN"
cat > "$DK_BIN/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [ "${1:-}" = "--version" ]; then echo 'Docker version test'; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "version" ]; then echo 'Docker Compose test'; exit 0; fi
if [ "${1:-}" = "info" ]; then
  case "$*" in *OperatingSystem*) printf '%s\n' "${MOCK_OS:-Ubuntu 24.04 LTS}"; exit 0 ;; esac
  printf '%s\n' "${MOCK_SECURITY:-[\"name=seccomp,profile=builtin\"]}"; exit 0
fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "ps" ]; then printf '%s\n' "${MOCK_DB_CONTAINER-fake-db-id}"; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "exec" ]; then
  case "$*" in *relayhall-db*psql*) sql=$(cat); printf '%s\n' "psql $sql" >> "$MOCK_DK_LOG"; printf '%s\n' "${MOCK_DEFAULT_ID:-}"; exit 0 ;; esac
fi
echo "unexpected mock docker invocation: $*" >&2
exit 99
MOCK
# Neither time tool answers here (a container): the check warns and carries on.
printf '#!/bin/sh\nexit 1\n' > "$DK_BIN/timedatectl"
printf '#!/bin/sh\nexit 1\n' > "$DK_BIN/chronyc"
# systemd answers as MOCK_SYSTEMD says (running by default); `offline` is a host
# not booted with systemd. sudo never grants here: the check only warns about it.
printf '#!/bin/sh\n[ "$1" = is-system-running ] || exit 99\necho "${MOCK_SYSTEMD:-running}"\n[ "${MOCK_SYSTEMD:-running}" = running ]\n' > "$DK_BIN/systemctl"
printf '#!/bin/sh\nexit 1\n' > "$DK_BIN/sudo"
chmod 755 "$DK_BIN/docker" "$DK_BIN/timedatectl" "$DK_BIN/chronyc" "$DK_BIN/systemctl" "$DK_BIN/sudo"

# <dir> <setup.sh to run> [env...]
run_default_knowledge() {
  local dir=$1 script=$2
  shift 2
  set +e
  ( cd "$dir" && env PATH="$DK_BIN:$PATH" MOCK_DK_LOG="$dir/dk.log" "$@" "$script" --with-default-knowledge </dev/null >"$dir/stdout.log" 2>"$dir/stderr.log" )
  local rc=$?
  set -e
  return "$rc"
}
new_dk_stack() {
  local dir=$1
  rm -rf "$dir"
  mkdir -p "$dir"
  cp "$ROOT/setup.sh" "$ROOT/docker-compose.yml" "$SETUP/.env" "$SETUP/relayhall.keys.env" "$dir/"
  : > "$dir/dk.log"
}
# Every path and every file's bytes under the stack directory, the run's own logs left out.
listing() { (cd "$1" && find . ! -name stdout.log ! -name stderr.log ! -name dk.log | sort && find . -type f ! -name stdout.log ! -name stderr.log ! -name dk.log | sort | xargs -r sha256sum); }

# A fresh install: the checks pass, the time check warns, the six steps print with <service-id>, nothing is written.
new_dk_stack "$TMP/dk-fresh"
before=$(listing "$TMP/dk-fresh")
run_default_knowledge "$TMP/dk-fresh" ./setup.sh
[ "$(listing "$TMP/dk-fresh")" = "$before" ]
grep -q '\[OK\]   RELAYHALL_KNOWLEDGE_ASSERTION_KEYS is set' "$TMP/dk-fresh/stdout.log"
grep -q '\[OK\]   Docker runs without userns-remap' "$TMP/dk-fresh/stdout.log"
grep -q '\[OK\]   Docker is not rootless' "$TMP/dk-fresh/stdout.log"
grep -q '\[OK\]   systemd runs this host' "$TMP/dk-fresh/stdout.log"
grep -q 'sudo relaybrain install init --estate <estate> --profile solo-compose --source-dir' "$TMP/dk-fresh/stdout.log"
grep -q 'sudo relaybrain install embedder --estate <estate> --download' "$TMP/dk-fresh/stdout.log"
grep -q '\[WARN\] Neither timedatectl nor chronyc answers here' "$TMP/dk-fresh/stdout.log"
grep -q 'No Service with the slug relaybrain yet' "$TMP/dk-fresh/stdout.log"
grep -q -- '--with-knowledge-exporter --service <service-id>' "$TMP/dk-fresh/stdout.log"
grep -q 'relaybrain install soak-clock --estate <estate>' "$TMP/dk-fresh/stdout.log"
grep -q 'relaybrain install soak-lifecycle --estate <estate>' "$TMP/dk-fresh/stdout.log"
[ "$(grep -cE '^   [1-6]\. ' "$TMP/dk-fresh/stdout.log")" = 6 ]
grep -q "s.slug = 'relaybrain' AND s.retired_at IS NULL AND s.status <> 'retired'" "$TMP/dk-fresh/dk.log"
# Registered: the Service id is interpolated.
new_dk_stack "$TMP/dk-registered"
run_default_knowledge "$TMP/dk-registered" ./setup.sh MOCK_DEFAULT_ID="$EXP_SERVICE"
grep -q -- "--with-knowledge-exporter --service $EXP_SERVICE," "$TMP/dk-registered/stdout.log"
grep -q "knowledge-status $EXP_SERVICE" "$TMP/dk-registered/stdout.log"
# The database not running: warned, the steps still print.
new_dk_stack "$TMP/dk-nodb"
run_default_knowledge "$TMP/dk-nodb" ./setup.sh MOCK_DB_CONTAINER=
grep -q 'relayhall-db is not running' "$TMP/dk-nodb/stdout.log"
[ "$(grep -cE '^   [1-6]\. ' "$TMP/dk-nodb/stdout.log")" = 6 ]
# userns-remap: a failed check, exit 1, the steps still print.
new_dk_stack "$TMP/dk-userns"
if run_default_knowledge "$TMP/dk-userns" ./setup.sh MOCK_SECURITY='["name=userns"]'; then exit 1; fi
grep -q '\[FAIL\] Docker runs with userns-remap' "$TMP/dk-userns/stdout.log"
[ "$(grep -cE '^   [1-6]\. ' "$TMP/dk-userns/stdout.log")" = 6 ]
# The installer's other refusals (clean-install rehearsal G6): rootless Docker,
# Docker Desktop, and a host not run by systemd each fail the check; steps still print.
new_dk_stack "$TMP/dk-rootless"
if run_default_knowledge "$TMP/dk-rootless" ./setup.sh MOCK_SECURITY='["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]'; then exit 1; fi
grep -q '\[FAIL\] Docker runs rootless' "$TMP/dk-rootless/stdout.log"
grep -q '\[OK\]   Docker runs without userns-remap' "$TMP/dk-rootless/stdout.log"
[ "$(grep -cE '^   [1-6]\. ' "$TMP/dk-rootless/stdout.log")" = 6 ]
new_dk_stack "$TMP/dk-desktop"
if run_default_knowledge "$TMP/dk-desktop" ./setup.sh MOCK_OS='Docker Desktop'; then exit 1; fi
grep -q '\[FAIL\] This is Docker Desktop' "$TMP/dk-desktop/stdout.log"
new_dk_stack "$TMP/dk-nosystemd"
if run_default_knowledge "$TMP/dk-nosystemd" ./setup.sh MOCK_SYSTEMD=offline; then exit 1; fi
grep -q '\[FAIL\] systemd does not run this host' "$TMP/dk-nosystemd/stdout.log"
[ "$(grep -cE '^   [1-6]\. ' "$TMP/dk-nosystemd/stdout.log")" = 6 ]
# A degraded systemd host still runs units: not a failure.
new_dk_stack "$TMP/dk-degraded"
run_default_knowledge "$TMP/dk-degraded" ./setup.sh MOCK_SYSTEMD=degraded
grep -q '\[OK\]   systemd runs this host' "$TMP/dk-degraded/stdout.log"
# An entry already placed under the derived name before registration: warned by NAME, never its value.
new_dk_stack "$TMP/dk-conflict"
printf '%s\n' 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"knowledge-source/relaybrain":{"bearer":"never-print-this-bearer"}}' >> "$TMP/dk-conflict/.env"
run_default_knowledge "$TMP/dk-conflict" ./setup.sh
grep -q 'An entry named knowledge-source/relaybrain is already in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS' "$TMP/dk-conflict/stdout.log"
if grep -q 'never-print-this-bearer' "$TMP/dk-conflict/stdout.log" "$TMP/dk-conflict/stderr.log"; then exit 1; fi
# No key sets: a failed check.
new_dk_stack "$TMP/dk-nokeys"
rm "$TMP/dk-nokeys/relayhall.keys.env"
sed -i '/^RELAYHALL_KNOWLEDGE_ASSERTION_KEYS=/d' "$TMP/dk-nokeys/.env"
if run_default_knowledge "$TMP/dk-nokeys" ./setup.sh; then exit 1; fi
grep -q '\[FAIL\] RELAYHALL_KNOWLEDGE_ASSERTION_KEYS is not set' "$TMP/dk-nokeys/stdout.log"
# The mode stays apart from the root act.
new_dk_stack "$TMP/dk-both"
set +e; (cd "$TMP/dk-both" && PATH="$DK_BIN:$PATH" ./setup.sh --with-default-knowledge --with-knowledge-exporter </dev/null >stdout.log 2>stderr.log); rc=$?; set -e
[ "$rc" = 1 ]
grep -q 'separate modes' "$TMP/dk-both/stderr.log"
echo 'default_knowledge_check=pass'

# MUTANT: the userns-remap check withdrawn passes the userns host.
new_dk_stack "$TMP/dk-mutant-userns"
sed 's/^            \*userns\*) echo "   \[FAIL\]/            *userns-withdrawn*) echo "   [FAIL]/' "$ROOT/setup.sh" > "$TMP/dk-mutant-userns/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/dk-mutant-userns/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/dk-mutant-userns/setup-mutant.sh"
run_default_knowledge "$TMP/dk-mutant-userns" ./setup-mutant.sh MOCK_SECURITY='["name=userns"]'
# MUTANT: the rootless check withdrawn passes the rootless host (the check is what refuses it).
new_dk_stack "$TMP/dk-mutant-rootless"
sed 's/^            \*rootless\*) echo "   \[FAIL\]/            *rootless-withdrawn*) echo "   [FAIL]/' "$ROOT/setup.sh" > "$TMP/dk-mutant-rootless/setup-mutant.sh"
if cmp -s "$ROOT/setup.sh" "$TMP/dk-mutant-rootless/setup-mutant.sh"; then exit 1; fi
chmod 755 "$TMP/dk-mutant-rootless/setup-mutant.sh"
run_default_knowledge "$TMP/dk-mutant-rootless" ./setup-mutant.sh MOCK_SECURITY='["name=rootless"]'
echo 'default_knowledge_check_mutants=pass'

# ── Card f7572d1d (owner ruling E820 C0(b)): sudo ./setup.sh --with-default-knowledge --install ──
grep -q 'sudo \./setup\.sh --with-default-knowledge --install --estate <estate>' "$TMP/first-install.out"
"$ROOT/setup.sh" --help >"$TMP/setup-help.out"
grep -q -- '--with-default-knowledge --install --estate <dir>' "$TMP/setup-help.out"
grep -q -- '--init-arg --source-dir=' "$TMP/setup-help.out"

DKI_BIN="$TMP/dk-install-bin"
mkdir -p "$DKI_BIN"
cat > "$DKI_BIN/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
log() { [ -n "${MOCK_DKI_DOCKER_LOG:-}" ] && printf '%s\n' "$*" >> "$MOCK_DKI_DOCKER_LOG" || true; }
if [ "${1:-}" = "--version" ]; then echo 'Docker version test'; exit 0; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "version" ]; then echo 'Docker Compose test'; exit 0; fi
if [ "${1:-}" = "info" ]; then
  [ "${MOCK_DOCKER_DOWN:-0}" = 1 ] && exit 1
  printf '%s\n' "${MOCK_SECURITY:-[\"name=seccomp,profile=builtin\"]}"
  exit 0
fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "config" ]; then exec "$REAL_DOCKER" "$@"; fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "ps" ]; then
  case "$*" in
    *relayhall-db*) printf '%s\n' "${MOCK_DB_CONTAINER-fake-db-id}"; exit 0 ;;
    *relayhall-backend*) printf '%s\n' "${MOCK_BACKEND_CONTAINER-fake-backend-id}"; exit 0 ;;
  esac
fi
if [ "${1:-}" = "compose" ] && [ "${2:-}" = "exec" ]; then
  case "$*" in
    *"relayhall-backend cat /proc/1/status"*)
      printf 'Name:\tnode\nUid:\t1002\t1002\t1002\t1002\nGid:\t1003\t1003\t1003\t1003\n'
      exit 0 ;;
    *"relayhall-backend node -e"*)
      printf 'cred=%s lc=%s\n' "${MOCK_LIVE_CRED:-0}" "${MOCK_LIVE_LC:-0}"
      exit 0 ;;
    *relayhall-db*psql*)
      sql=$(cat)
      log "psql $sql"
      case "$sql" in
        *"LEFT JOIN knowledge_source_registrations"*)
          printf '%b' "${MOCK_DKI_ROWS:-}"
          exit "${MOCK_DKI_DB_EXIT:-0}" ;;
        *"s.slug = 'relaybrain'"*)
          printf '%b' "${MOCK_DEFAULT_ROWS:-}"
          exit "${MOCK_DEFAULT_EXIT:-0}" ;;
      esac
      printf '%s\n' "${MOCK_SERVICE_STATE:-}"
      exit 0 ;;
  esac
fi
if [ "${1:-}" = "volume" ] && [ "${2:-}" = "create" ]; then log "volume-create $3"; exit 0; fi
if [ "${1:-}" = "inspect" ]; then echo 'sha256:fakebackendimage'; exit 0; fi
if [ "${1:-}" = "run" ]; then log "seed ${*: -2}"; exit "${MOCK_SEED_EXIT:-0}"; fi
echo "unexpected dki mock docker invocation: $*" >&2
exit 99
MOCK
cat > "$DKI_BIN/id" <<'MOCK'
#!/usr/bin/env sh
if [ "$1" = "-u" ]; then echo "${MOCK_UID:-0}"; exit 0; fi
exec /usr/bin/id "$@"
MOCK
cat > "$DKI_BIN/chown" <<'MOCK'
#!/usr/bin/env bash
[ -n "${MOCK_DKI_DOCKER_LOG:-}" ] && printf 'chown %s\n' "$*" >> "$MOCK_DKI_DOCKER_LOG" || true
MOCK
cat > "$DKI_BIN/timedatectl" <<'MOCK'
#!/usr/bin/env sh
[ "${MOCK_NO_TIMEDATECTL:-0}" = 1 ] && exit 1
printf '%s\n' "${MOCK_NTP:-yes}"
MOCK
cat > "$DKI_BIN/chronyc" <<'MOCK'
#!/usr/bin/env sh
exit 1
MOCK
cat > "$DKI_BIN/relaybrain" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [ "${1:-}" = "install" ] && [ "${2:-}" = "--help" ]; then
  printf 'subcommands: %s\n' "${MOCK_RB_HELP:-init soak-clock register-bundle apply-return-bundle soak-lifecycle verify}"
  exit 0
fi
printf '%s\n' "$*" >> "$MOCK_RB_LOG"
[ "${1:-}" = "install" ] || { echo "expected install subcommand" >&2; exit 97; }
sub=${2:-}
shift 2
estate=""
bundle=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --estate) shift; estate=$1 ;;
    --bundle-file|--bundle) shift; bundle=$1 ;;
  esac
  shift || true
done
case "$sub" in
  init)
    mkdir -p "$estate/secrets" "$estate/config" "$estate/tls"
    chmod 700 "$estate/secrets" "$estate/config"
    printf '%s\n' 'SECRET-CANARY-NEVER-PRINT-99182' > "$estate/secrets/channel.secret"
    chmod 600 "$estate/secrets/channel.secret"
    printf '%s\n' 'services: {}' > "$estate/docker-compose.relaybrain.yml"
    printf '%s\n' '{"clock":{"bounds":{}}}' > "$estate/config/api.json"
    printf '%s\n' '{"schema_version":1,"step":"initialized"}' > "$estate/install-state.json"
    exit "${MOCK_INIT_EXIT:-0}" ;;
  register-bundle|register)
    fp=${MOCK_BUNDLE_FP:-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef}
    if [ -z "${MOCK_ALLOWED_JSON:-}" ]; then
      nets='["100.64.10.0/24","198.51.100.0/24"]'
    else
      nets=$MOCK_ALLOWED_JSON
    fi
    if [ "$sub" = "register" ]; then
      cat > "$estate/registration-bundle.json" <<BUNDLEJSON
{
  "schema": "rh.knowledge-source.registration/2",
  "name": "RelayBrain",
  "slug": "relaybrain",
  "description": "RelayBrain Solo-Compose store",
  "endpoint": "https://relaybrain-gateway:8443/knowledge/search",
  "getEndpoint": "https://relaybrain-gateway:8443/knowledge/get",
  "writeEndpoint": null,
  "descriptor": {"options": [], "knowledgeSource": {"protocol_version": 2, "compartment_mode": "dynamic-opaque"}},
  "certificateSha256": "$fp",
  "certificatePem": "-----BEGIN CERTIFICATE-----\nMIIBfakePinnedGatewayCert\n-----END CERTIFICATE-----\n"
}
BUNDLEJSON
      cat > "$estate/install-state.json" <<STATEJSON
{"schema_version":1,"step":"registered","certificate_sha256":"$fp","allowed_networks":$nets}
STATEJSON
      printf 'Registration bundle: %s/registration-bundle.json\n' "$estate"
      printf 'Endpoint: https://relaybrain-gateway:8443/knowledge/search\nCertificate sha256: %s\n' "$fp"
      printf 'allowedNetworks: %s\nEnter exactly these as the Service'\''s allowed networks when you register the bundle.\n' "$nets"
      exit 0
    fi
    cat > "$estate/install-state.json" <<STATEJSON
{"schema_version":1,"step":"registered","certificate_sha256":"$fp","allowed_networks":$nets}
STATEJSON
    cat <<BUNDLE
=== RelayBrain Registration Bundle (format /2, pinned certificate) ===
allowedNetworks: $nets
Confirm fingerprint on Settings -> Services before stepping up.
{
  "schema": "rh.knowledge-source.registration/2",
  "name": "RelayBrain",
  "slug": "relaybrain",
  "description": "RelayBrain Solo-Compose store",
  "endpoint": "https://relaybrain-gateway:8443/knowledge/search",
  "getEndpoint": "https://relaybrain-gateway:8443/knowledge/get",
  "writeEndpoint": null,
  "descriptor": {"options": [], "knowledgeSource": {"protocol_version": 2, "compartment_mode": "dynamic-opaque"}},
  "certificateSha256": "$fp",
  "certificatePem": "-----BEGIN CERTIFICATE-----\nMIIBfakePinnedGatewayCert\n-----END CERTIFICATE-----\n"
}
BUNDLE
    exit 0 ;;
  apply-return-bundle|apply-return|import-return)
    [ -f "$bundle" ] || { echo "missing return bundle $bundle" >&2; exit 96; }
    printf '%s\n' '{"schema_version":1,"step":"returned","certificate_sha256":"'"${MOCK_BUNDLE_FP:-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef}"'"}' > "$estate/install-state.json"
    exit 0 ;;
  verify)
    printf '%s\n' '{"schema_version":1,"step":"ready","certificate_sha256":"'"${MOCK_BUNDLE_FP:-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef}"'"}' > "$estate/install-state.json"
    exit "${MOCK_VERIFY_EXIT:-0}" ;;
  soak-clock|soak-lifecycle)
    echo "HUMAN GATE BYPASSED: $sub must never be auto-executed by setup.sh --install" >&2
    exit 98 ;;
  *)
    echo "unexpected relaybrain subcommand: $sub" >&2
    exit 95 ;;
esac
MOCK
chmod 755 "$DKI_BIN/docker" "$DKI_BIN/id" "$DKI_BIN/chown" "$DKI_BIN/timedatectl" "$DKI_BIN/chronyc" "$DKI_BIN/relaybrain"

DKI_FP=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
# Column order in default_knowledge_install: id | endpoint | fp | registered | status | grant | cred_ref | name (last, pipe-safe)
DKI_REG_ROW="$EXP_SERVICE|https://relaybrain-gateway:8443/knowledge/search|$DKI_FP|t|published|f|knowledge-source/relaybrain|RelayBrain\n"
DKI_DEF_ROW="$EXP_SERVICE|https://relaybrain-gateway:8443/knowledge/search|$DKI_FP|RelayBrain\n"

# Generate two real Ed25519 public JWK `x` values (43-char base64url, accepted by cryptography Ed25519PublicKey.from_public_bytes).
read -r ASSERTION_X LIFECYCLE_X < <(python3 - <<'PYKEYS'
import base64, subprocess, tempfile
xs = []
for _ in range(2):
    with tempfile.NamedTemporaryFile() as kf:
        subprocess.check_call(["openssl", "genpkey", "-algorithm", "ed25519", "-out", kf.name],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pub_der = subprocess.check_output(["openssl", "pkey", "-in", kf.name, "-pubout", "-outform", "DER"],
                                          stderr=subprocess.DEVNULL)
        raw32 = pub_der[-32:]
        xs.append(base64.urlsafe_b64encode(raw32).rstrip(b"=").decode("ascii"))
print(xs[0], xs[1])
PYKEYS
)

build_core_return_bundle() {
  local out_file=$1 sid=$2 fp=$3 with_lc=$4
  python3 - "$out_file" "$sid" "$fp" "$ASSERTION_X" "$LIFECYCLE_X" "$with_lc" <<'PYRET'
import json, pathlib, sys
out_file, sid, fp, ax, lx, with_lc = sys.argv[1:]
doc = {
    "schema": "rh.knowledge-source.return/1",
    "serviceId": sid,
    "audience": sid,
    "issuer": "https://board.example.org/api",
    "certificateSha256": fp,
    "credentialReference": "knowledge-source/relaybrain",
    "assertionKeys": {
        "keys": [{
            "kty": "OKP", "crv": "Ed25519", "x": ax,
            "kid": "assertion-20261118", "alg": "EdDSA", "use": "sig",
        }]
    },
    "lifecycleKey": None if with_lc == "none" else {
        "kid": "lifecycle-20261118",
        "jwk": {
            "kty": "OKP", "crv": "Ed25519", "x": lx,
            "kid": "lifecycle-20261118", "alg": "EdDSA", "use": "sig",
        },
    },
}
pathlib.Path(out_file).write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
PYRET
}

new_dki_stack() {
  local dir=$1
  rm -rf "$dir"
  mkdir -p "$dir/stack/scripts"
  cp "$ROOT/setup.sh" "$ROOT/docker-compose.yml" "$SETUP/.env" "$SETUP/relayhall.keys.env" "$ROOT/relayhall.config.example.json" "$ROOT/relayhall.plugins.json" "$dir/stack/"
  cp "$dir/stack/relayhall.config.example.json" "$dir/stack/relayhall.config.json"
  cp "$ROOT/scripts/lifecycle-state-digest.py" "$dir/stack/scripts/"
  : > "$dir/rb.log"
  : > "$dir/docker.log"
}

run_dki() {
  local dir=$1 script=$2 stdin_text=$3
  shift 3
  local env_args=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
    env_args+=("$1")
    shift
  done
  [ "${1:-}" = "--" ] && shift
  set +e
  (
    cd "$dir/stack"
    printf '%b' "$stdin_text" | env PATH="$DKI_BIN:$PATH" REAL_DOCKER="$REAL_DOCKER" \
      MOCK_RB_LOG="$dir/rb.log" MOCK_DKI_DOCKER_LOG="$dir/docker.log" \
      MOCK_SERVICE_STATE="$EXP_SERVICE_STATE" MOCK_BUNDLE_FP="$DKI_FP" \
      RELAYHALL_KNOWLEDGE_EXPORTER_ROOT="$dir/etc/relayhall/knowledge-exporter" \
      "${env_args[@]}" "$script" "$@" >"$dir/stdout.log" 2>"$dir/stderr.log"
  )
  local rc=$?
  set -e
  return "$rc"
}

assert_no_canary() {
  local dir=$1
  if grep -rn 'SECRET-CANARY-NEVER-PRINT-99182' "$dir/stdout.log" "$dir/stderr.log" "$dir/stack" 2>/dev/null; then
    echo "secret canary leaked into stack or output!" >&2
    exit 1
  fi
}

# 1. Flag isolation: read-only --with-default-knowledge rejects --install-only flags, and --install requires --with-default-knowledge.
new_dki_stack "$TMP/dki-flags"
if run_dki "$TMP/dki-flags" ./setup.sh "" -- --install; then exit 1; fi
grep -q -- '--install is used with --with-default-knowledge' "$TMP/dki-flags/stderr.log"
if run_dki "$TMP/dki-flags" ./setup.sh "" -- --with-default-knowledge --estate "$TMP/dki-flags/estate"; then exit 1; fi
grep -q -- '--estate is used with --with-default-knowledge --install' "$TMP/dki-flags/stderr.log"
if run_dki "$TMP/dki-flags" ./setup.sh "" -- --with-default-knowledge --non-interactive; then exit 1; fi
grep -q -- '--non-interactive is used with --with-default-knowledge --install' "$TMP/dki-flags/stderr.log"
if run_dki "$TMP/dki-flags" ./setup.sh "" -- --with-default-knowledge --dry-run; then exit 1; fi
grep -q -- '--dry-run is used with --with-default-knowledge --install' "$TMP/dki-flags/stderr.log"

# 2. Missing-prerequisite refusals (exit 1, zero relaybrain calls).
new_dki_stack "$TMP/dki-nonroot"
rc=0; run_dki "$TMP/dki-nonroot" ./setup.sh "" MOCK_UID=1000 -- --with-default-knowledge --install --estate "$TMP/dki-nonroot/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'run it as root' "$TMP/dki-nonroot/stderr.log"
[ ! -s "$TMP/dki-nonroot/rb.log" ]

new_dki_stack "$TMP/dki-noestate"
rc=0; run_dki "$TMP/dki-noestate" ./setup.sh "" -- --with-default-knowledge --install --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q -- '--estate <dir> is required' "$TMP/dki-noestate/stderr.log"

new_dki_stack "$TMP/dki-badpath"
rc=0; run_dki "$TMP/dki-badpath" ./setup.sh "" -- --with-default-knowledge --install --estate "relative/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q "Invalid --estate path 'relative/estate'" "$TMP/dki-badpath/stderr.log"
rc=0; run_dki "$TMP/dki-badpath" ./setup.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-badpath/stack/sub" --non-interactive || rc=$?
[ "$rc" = 1 ]
ln -s "$TMP/dki-badpath" "$TMP/dki-badpath/link-estate"
rc=0; run_dki "$TMP/dki-badpath" ./setup.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-badpath/link-estate" --non-interactive || rc=$?
[ "$rc" = 1 ]

new_dki_stack "$TMP/dki-prereqs"
rc=0; run_dki "$TMP/dki-prereqs" ./setup.sh "" MOCK_SECURITY='["name=userns"]' -- --with-default-knowledge --install --estate "$TMP/dki-prereqs/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'userns-remap' "$TMP/dki-prereqs/stderr.log"
rc=0; run_dki "$TMP/dki-prereqs" ./setup.sh "" MOCK_NTP=no -- --with-default-knowledge --install --estate "$TMP/dki-prereqs/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'not synchronised' "$TMP/dki-prereqs/stderr.log"
rc=0; run_dki "$TMP/dki-prereqs" ./setup.sh "" RELAYHALL_DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN=/nonexistent/relaybrain -- --with-default-knowledge --install --estate "$TMP/dki-prereqs/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'CLI is not on PATH' "$TMP/dki-prereqs/stderr.log"
rc=0; run_dki "$TMP/dki-prereqs" ./setup.sh "" MOCK_BACKEND_CONTAINER= -- --with-default-knowledge --install --estate "$TMP/dki-prereqs/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'relayhall-backend is not running' "$TMP/dki-prereqs/stderr.log"

# Pre-registration credential conflict (including NFKD/case/separator lookalike) refuses exit 1 without printing value.
new_dki_stack "$TMP/dki-cred-conflict"
printf '%s\n' 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"Knowledge_Source/relaybrain":{"bearer":"SECRET-CANARY-NEVER-PRINT-99182"}}' >> "$TMP/dki-cred-conflict/stack/relayhall.keys.env"
rc=0; run_dki "$TMP/dki-cred-conflict" ./setup.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-cred-conflict/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'REGISTRATION_CREDENTIAL_REFERENCE_TAKEN' "$TMP/dki-cred-conflict/stderr.log"
if grep -q 'SECRET-CANARY-NEVER-PRINT-99182' "$TMP/dki-cred-conflict/stdout.log" "$TMP/dki-cred-conflict/stderr.log"; then exit 1; fi
[ ! -s "$TMP/dki-cred-conflict/rb.log" ]

# Pre-existing by-hand Service row refuses exit 1 without overwriting.
new_dki_stack "$TMP/dki-byhand"
BYHAND_ROW="$EXP_SERVICE|https://relaybrain-gateway:8443/knowledge/search||f|published|f|knowledge-source/relaybrain|RelayBrain\n"
rc=0; run_dki "$TMP/dki-byhand" ./setup.sh "" MOCK_DKI_ROWS="$BYHAND_ROW" -- --with-default-knowledge --install --estate "$TMP/dki-byhand/estate" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'registered by hand' "$TMP/dki-byhand/stderr.log"
echo 'default_knowledge_install_refusals=pass'

# 3. --dry-run runs without root, writes nothing, invokes no mutating command, and reports next step.
new_dki_stack "$TMP/dki-dry"
run_dki "$TMP/dki-dry" ./setup.sh "" MOCK_UID=1000 -- --with-default-knowledge --install --estate "$TMP/dki-dry/estate" --dry-run
grep -q '\[DRY-RUN\] Next driven step: relaybrain install init --estate' "$TMP/dki-dry/stdout.log"
[ ! -e "$TMP/dki-dry/estate" ]
[ ! -s "$TMP/dki-dry/rb.log" ]

# 4. Full step-by-step driven flow, human-gate stops (exit 2), B1/B2/B3/S1 regressions, N5 protection, and idempotent resume.
FLOW="$TMP/dki-flow"
EST="$FLOW/estate"
new_dki_stack "$FLOW"

# Run 1: drives `init`, then stops cleanly (exit 2) at [GATE:soak-clock].
rc=0; run_dki "$FLOW" ./setup.sh "" -- --with-default-knowledge --install --estate "$EST" --non-interactive --init-arg=--accept-docker-group || rc=$?
[ "$rc" = 2 ]
grep -q "^install init --estate $EST --profile solo-compose --accept-docker-group$" "$FLOW/rb.log"
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 1 ]
grep -q '\[GATE:soak-clock\]' "$FLOW/stdout.log"
grep -q "relaybrain install soak-clock --estate $EST" "$FLOW/stdout.log"
assert_no_canary "$FLOW"

# B3 regression: declined soak-clock leaves config/clock-measurement.json on disk while install-state.json stays `initialized`
# and bounds `{}` — MUST still pause at [GATE:soak-clock] (exit 2), NEVER treat measurement file as acceptance!
printf '%s\n' '{"measured":true,"accepted":false}' > "$EST/config/clock-measurement.json"
rc=0; run_dki "$FLOW" ./setup.sh "" -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 1 ]
grep -q 'Step 1a: Estate at .* is already initialised' "$FLOW/stdout.log"
grep -q '\[GATE:soak-clock\]' "$FLOW/stdout.log"

# Operator accepts soak-clock (`install-state.json` advances to `clock-accepted`) ->
# Run 3 drives `register-bundle`, echoes `allowedNetworks`, writes clean JSON bundle, prints N5 warning,
# and pauses at [GATE:register-step-up] with exact `--allowed-network` flags (B2)!
printf '%s\n' '{"schema_version":1,"step":"clock-accepted"}' > "$EST/install-state.json"
rc=0; run_dki "$FLOW" ./setup.sh "" -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q "^install register-bundle --estate $EST$" "$FLOW/rb.log"
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 2 ]
[ -f "$EST/relaybrain-registration.json" ]
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["schema"]=="rh.knowledge-source.registration/2" and d["certificateSha256"]==sys.argv[2]' "$EST/relaybrain-registration.json" "$DKI_FP"
grep -q 'allowedNetworks: \["100.64.10.0/24","198.51.100.0/24"\]' "$FLOW/stdout.log"
grep -q 'Allowed networks:        100.64.10.0/24, 198.51.100.0/24' "$FLOW/stdout.log"
grep -q -- "--bundle-file $EST/relaybrain-registration.json --slug relaybrain --allowed-network 100.64.10.0/24 --allowed-network 198.51.100.0/24" "$FLOW/stdout.log"
grep -q '(N5)' "$FLOW/stdout.log"
grep -q '\[GATE:register-step-up\]' "$FLOW/stdout.log"
assert_no_canary "$FLOW"

# Run 4 (before Core registration): N5 idempotence AND B2 allowedNetworks preserved on resume!
rc=0; run_dki "$FLOW" ./setup.sh "" -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 2 ]
grep -q "skipping 'register-bundle' so secrets/channel.secret and tls/gateway.pem are not regenerated" "$FLOW/stdout.log"
grep -q -- '--allowed-network 100.64.10.0/24 --allowed-network 198.51.100.0/24' "$FLOW/stdout.log"
grep -q '\[GATE:register-step-up\]' "$FLOW/stdout.log"

# S1 regression: --estate containing `|` (and `register` subcommand at 0785e086) preserves bundle path, sha256, and allowedNetworks ungarbled!
PIPE_FLOW="$TMP/dki-pipe"
PIPE_EST="$PIPE_FLOW/est|pipe"
new_dki_stack "$PIPE_FLOW"
mkdir -p "$PIPE_EST/config"
printf '%s\n' '{"schema_version":1,"step":"clock-accepted"}' > "$PIPE_EST/install-state.json"
rc=0; run_dki "$PIPE_FLOW" ./setup.sh "" MOCK_RB_HELP="check init soak-clock register apply-return soak-lifecycle verify" \
  -- --with-default-knowledge --install --estate "$PIPE_EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q "^install register --estate $PIPE_EST$" "$PIPE_FLOW/rb.log"
grep -Fq "Bundle file:             $PIPE_EST/relaybrain-registration.json" "$PIPE_FLOW/stdout.log"
grep -Fq "Certificate SHA-256:     $DKI_FP" "$PIPE_FLOW/stdout.log"
grep -Fq "Allowed networks:        100.64.10.0/24, 198.51.100.0/24" "$PIPE_FLOW/stdout.log"
grep -Fq "'$PIPE_EST/relaybrain-registration.json'" "$PIPE_FLOW/stdout.log"

# N5 SHA-256 drift detection: if Core pinned a different fingerprint than the estate bundle, refuse exit 1.
DRIFT_ROW="$EXP_SERVICE|https://relaybrain-gateway:8443/knowledge/search|ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff|t|published|f|knowledge-source/relaybrain|RelayBrain\n"
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DRIFT_ROW" -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'Certificate SHA-256 mismatch (N5)' "$FLOW/stderr.log"

# Run 5a (--non-interactive after registration): stops cleanly (exit 2) at [GATE:knowledge-exporter] (N4).
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q '\[GATE:knowledge-exporter\]' "$FLOW/stdout.log"
grep -q "Fingerprint: $DKI_FP" "$FLOW/stdout.log"

# Run 5b (interactive answering 'n' to N4 exporter prompt): refuses exit 1, writes nothing.
rc=0; run_dki "$FLOW" ./setup.sh "n\n" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_DEFAULT_ROWS="$DKI_DEF_ROW" -- --with-default-knowledge --install --estate "$EST" || rc=$?
[ "$rc" = 1 ]
grep -q 'Not confirmed. Nothing was changed.' "$FLOW/stderr.log"
[ ! -e "$FLOW/etc" ]

# Run 5c (interactive answering 'y' + exporter config): configures exporter, then stops cleanly (exit 2) at [GATE:place-channel-bearer]!
rc=0; run_dki "$FLOW" ./setup.sh "y\n$ANSWERS" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_DEFAULT_ROWS="$DKI_DEF_ROW" -- --with-default-knowledge --install --estate "$EST" || rc=$?
[ "$rc" = 2 ]
[ -f "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" ]
[ -f "$FLOW/stack/docker-compose.knowledge-exporter.yml" ]
grep -q '\[GATE:place-channel-bearer\]' "$FLOW/stdout.log"
assert_no_canary "$FLOW"

# Placing bearer in .env ONLY (not forwarded by docker-compose.yml): still stops at [GATE:place-channel-bearer] with guidance.
printf '%s\n' 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"knowledge-source/relaybrain":{"bearer":"placed-in-dotenv-only"}}' >> "$FLOW/stack/.env"
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q '\[GATE:place-channel-bearer\]' "$FLOW/stdout.log"
grep -q 'docker-compose.yml does not pass to relayhall-backend' "$FLOW/stdout.log"
if grep -q 'placed-in-dotenv-only' "$FLOW/stdout.log" "$FLOW/stderr.log"; then exit 1; fi
sed -i '/^RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS=/d' "$FLOW/stack/.env"

# Root places bearer in relayhall.keys.env, before restarting relayhall-backend (MOCK_LIVE_CRED=0): stops at [GATE:restart-core] (exit 2).
printf '%s\n' 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"knowledge-source/relaybrain":{"bearer":"manually-placed-bearer-token"}}' >> "$FLOW/stack/relayhall.keys.env"
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=0 MOCK_LIVE_LC=0 -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q '\[GATE:restart-core\]' "$FLOW/stdout.log"
if grep -q 'manually-placed-bearer-token' "$FLOW/stdout.log" "$FLOW/stderr.log"; then exit 1; fi

# After restarting relayhall-backend (MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1), before return bundle exported: stops at [GATE:return-bundle] (exit 2).
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q '\[GATE:return-bundle\]' "$FLOW/stdout.log"
grep -q "knowledge-source-registrations return-bundle $EXP_SERVICE --json > $EST/relaybrain-return.json" "$FLOW/stdout.log"

# B1 check 1: Stale Core return bundle (all 8 fields, lifecycleKey: null) is refused exit 1 with missing_lifecycle_key message.
build_core_return_bundle "$EST/relaybrain-return.json" "$EXP_SERVICE" "$DKI_FP" "none"
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'no lifecycleKey' "$FLOW/stderr.log"
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 2 ]

# B1 check 2: Malformed flat lifecycleKey shape (missing `{kid, jwk}` wrapper or missing RETURN_FIELDS) is refused exit 1 as invalid!
cat > "$EST/relaybrain-return.json" <<EOF
{"schema":"rh.knowledge-source.return/1","serviceId":"$EXP_SERVICE","lifecycleKey":{"kty":"OKP","crv":"Ed25519","kid":"lifecycle-20261118","x":"$LIFECYCLE_X"}}
EOF
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 1 ]
grep -q 'lifecycleKey {kid, jwk}' "$FLOW/stderr.log"

# B1 check 3: Real Core 8-field return bundle with `lifecycleKey: {kid, jwk}` is accepted -> drives `apply-return-bundle`,
# then pauses cleanly (exit 2) at [GATE:soak-lifecycle]!
build_core_return_bundle "$EST/relaybrain-return.json" "$EXP_SERVICE" "$DKI_FP" "present"
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q "^install apply-return-bundle --estate $EST --bundle-file $EST/relaybrain-return.json$" "$FLOW/rb.log"
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 3 ]
grep -q '\[GATE:soak-lifecycle\]' "$FLOW/stdout.log"
grep -q "relaybrain install soak-lifecycle --estate $EST" "$FLOW/stdout.log"

# B3 regression for lifecycle soak: declined lifecycle soak leaves `config/lifecycle-measurement.json` on disk while
# `install-state.json` stays `returned` — MUST still pause at [GATE:soak-lifecycle] (exit 2), NEVER run `verify`!
printf '%s\n' '{"measured":true,"accepted":false}' > "$EST/config/lifecycle-measurement.json"
rc=0; run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$EST" --non-interactive || rc=$?
[ "$rc" = 2 ]
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 3 ]
grep -q '\[GATE:soak-lifecycle\]' "$FLOW/stdout.log"

# Operator accepts 20-minute lifecycle soak (`install-state.json` advances to `lifecycle-accepted`) ->
# Run 9 drives `verify` and completes (exit 0)!
printf '%s\n' '{"schema_version":1,"step":"lifecycle-accepted","certificate_sha256":"'"$DKI_FP"'"}' > "$EST/install-state.json"
run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$EST" --non-interactive
grep -q "^install verify --estate $EST$" "$FLOW/rb.log"
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 4 ]
grep -q 'Driven Solo-Compose host set-up complete for RelayBrain' "$FLOW/stdout.log"
grep -q 'Give knowledge-contents:read on Service' "$FLOW/stdout.log"
assert_no_canary "$FLOW"

# Run 10: idempotent re-run after completion with a live grant present -> 0 new relaybrain calls, exit 0!
DKI_GRANTED_ROW="$EXP_SERVICE|https://relaybrain-gateway:8443/knowledge/search|$DKI_FP|t|published|t|knowledge-source/relaybrain|RelayBrain\n"
run_dki "$FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_GRANTED_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$EST" --non-interactive
[ "$(wc -l < "$FLOW/rb.log" | tr -d ' ')" = 4 ]
grep -q "Step 6: At least one live grant names Service $EXP_SERVICE" "$FLOW/stdout.log"

# Pluggable command hook + CLI subcommand adaptation (`apply-return --bundle` and `import-return --bundle-file`).
HOOK_FLOW="$TMP/dki-hook"
new_dki_stack "$HOOK_FLOW"
cp "$DKI_BIN/relaybrain" "$HOOK_FLOW/custom-rb"
mkdir -p "$HOOK_FLOW/estate/config" "$HOOK_FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE"
printf '%s\n' '{"schema_version":1,"step":"registered","certificate_sha256":"'"$DKI_FP"'"}' > "$HOOK_FLOW/estate/install-state.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" "$HOOK_FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem" "$HOOK_FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem"
cp "$FLOW/stack/docker-compose.knowledge-exporter.yml" "$HOOK_FLOW/stack/"
printf 'COMPOSE_FILE=docker-compose.yml:docker-compose.knowledge-exporter.yml\n' >> "$HOOK_FLOW/stack/.env"
printf '%s\n' 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"knowledge-source/relaybrain":{"bearer":"hook-bearer"}}' >> "$HOOK_FLOW/stack/relayhall.keys.env"
cp "$EST/relaybrain-return.json" "$HOOK_FLOW/estate/relaybrain-return.json"
rc=0; run_dki "$HOOK_FLOW" ./setup.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 \
  RELAYHALL_DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN="$HOOK_FLOW/custom-rb" \
  MOCK_RB_HELP="check init soak-clock register apply-return soak-lifecycle verify" \
  -- --with-default-knowledge --install --estate "$HOOK_FLOW/estate" --non-interactive || rc=$?
[ "$rc" = 2 ]
grep -q "^install apply-return --estate $HOOK_FLOW/estate --bundle $HOOK_FLOW/estate/relaybrain-return.json$" "$HOOK_FLOW/rb.log"
echo 'default_knowledge_install_flow=pass'

# 5. Single-guard mutation proofs (8 real single-guard mutants killed alone, including B1/B2/B3 guards).
make_dki_mutant() {
  local target_dir=$1 sed_expr=$2
  sed "$sed_expr" "$ROOT/setup.sh" > "$target_dir/stack/setup-mutant.sh"
  if cmp -s "$ROOT/setup.sh" "$target_dir/stack/setup-mutant.sh"; then
    echo "mutant produced no diff: $sed_expr" >&2
    exit 1
  fi
  chmod 755 "$target_dir/stack/setup-mutant.sh"
}

# MUTANT M1: root guard withdrawn -> non-root --install runs `init` instead of refusing exit 1.
new_dki_stack "$TMP/dki-m1-root"
make_dki_mutant "$TMP/dki-m1-root" 's/\[ "\$dry_run" = 1 \] || \[ "\$(id -u)" = 0 \] || dk_install_refuse/true || dk_install_refuse/'
m_rc=0; run_dki "$TMP/dki-m1-root" ./setup-mutant.sh "" MOCK_UID=1000 -- --with-default-knowledge --install --estate "$TMP/dki-m1-root/estate" --non-interactive || m_rc=$?
if [ "$m_rc" = 1 ] && [ ! -s "$TMP/dki-m1-root/rb.log" ]; then echo "M1 survived" >&2; exit 1; fi

# MUTANT M2: soak-clock gate withdrawn -> --install skips soak-clock and runs register-bundle immediately.
new_dki_stack "$TMP/dki-m2-clock"
make_dki_mutant "$TMP/dki-m2-clock" 's/if \[ "\$core_registered" = 0 \] && \[ "\$est_clock_accepted" != 1 \]; then/if false; then/'
m_rc=0; run_dki "$TMP/dki-m2-clock" ./setup-mutant.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-m2-clock/estate" --non-interactive || m_rc=$?
if ! grep -q '^install register-bundle' "$TMP/dki-m2-clock/rb.log"; then echo "M2 survived" >&2; exit 1; fi

# MUTANT M3: fingerprint step-up registration gate withdrawn -> --install does not pause at [GATE:register-step-up].
new_dki_stack "$TMP/dki-m3-stepup"
mkdir -p "$TMP/dki-m3-stepup/estate/config"
printf '%s\n' '{"schema_version":1,"step":"clock-accepted"}' > "$TMP/dki-m3-stepup/estate/install-state.json"
make_dki_mutant "$TMP/dki-m3-stepup" 's/if \[ "\$core_registered" != 1 \]; then/if false; then/'
m_rc=0; run_dki "$TMP/dki-m3-stepup" ./setup-mutant.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-m3-stepup/estate" --non-interactive || m_rc=$?
if grep -q '\[GATE:register-step-up\]' "$TMP/dki-m3-stepup/stdout.log"; then echo "M3 survived" >&2; exit 1; fi

# MUTANT M4: channel.secret placement gate withdrawn -> --install skips [GATE:place-channel-bearer] with no placed bearer.
new_dki_stack "$TMP/dki-m4-bearer"
mkdir -p "$TMP/dki-m4-bearer/estate" "$TMP/dki-m4-bearer/etc/relayhall/knowledge-exporter/$EXP_SERVICE"
printf '%s\n' '{"schema_version":1,"step":"registered","certificate_sha256":"'"$DKI_FP"'"}' > "$TMP/dki-m4-bearer/estate/install-state.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" "$TMP/dki-m4-bearer/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem" "$TMP/dki-m4-bearer/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem"
cp "$FLOW/stack/docker-compose.knowledge-exporter.yml" "$TMP/dki-m4-bearer/stack/"
printf 'COMPOSE_FILE=docker-compose.yml:docker-compose.knowledge-exporter.yml\n' >> "$TMP/dki-m4-bearer/stack/.env"
make_dki_mutant "$TMP/dki-m4-bearer" 's/if \[ "\$compose_cred_state" != valid \]; then/if false; then/'
m_rc=0; run_dki "$TMP/dki-m4-bearer" ./setup-mutant.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$TMP/dki-m4-bearer/estate" --non-interactive || m_rc=$?
if grep -q '\[GATE:place-channel-bearer\]' "$TMP/dki-m4-bearer/stdout.log"; then echo "M4 survived" >&2; exit 1; fi

# MUTANT M5: N5 re-register guard withdrawn -> resuming at registration gate re-runs register-bundle and regenerates secrets.
new_dki_stack "$TMP/dki-m5-n5"
mkdir -p "$TMP/dki-m5-n5/estate/config"
printf '%s\n' '{"schema_version":1,"step":"clock-accepted"}' > "$TMP/dki-m5-n5/estate/install-state.json"
cp "$EST/relaybrain-registration.json" "$TMP/dki-m5-n5/estate/relaybrain-registration.json"
make_dki_mutant "$TMP/dki-m5-n5" 's/if \[ "\$core_registered" = 0 \] && \[ "\$est_bundle_present" != 1 \]; then/if \[ "\$core_registered" = 0 \]; then/'
m_rc=0; run_dki "$TMP/dki-m5-n5" ./setup-mutant.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-m5-n5/estate" --non-interactive || m_rc=$?
if ! grep -q '^install register-bundle' "$TMP/dki-m5-n5/rb.log"; then echo "M5 survived" >&2; exit 1; fi

# MUTANT M6: soak-lifecycle gate withdrawn -> --install runs `verify` before the 20-minute lifecycle soak is accepted.
new_dki_stack "$TMP/dki-m6-lcsoak"
mkdir -p "$TMP/dki-m6-lcsoak/estate" "$TMP/dki-m6-lcsoak/etc/relayhall/knowledge-exporter/$EXP_SERVICE"
printf '%s\n' '{"schema_version":1,"step":"returned","certificate_sha256":"'"$DKI_FP"'"}' > "$TMP/dki-m6-lcsoak/estate/install-state.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" "$TMP/dki-m6-lcsoak/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem" "$TMP/dki-m6-lcsoak/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem"
cp "$FLOW/stack/docker-compose.knowledge-exporter.yml" "$TMP/dki-m6-lcsoak/stack/"
printf 'COMPOSE_FILE=docker-compose.yml:docker-compose.knowledge-exporter.yml\n' >> "$TMP/dki-m6-lcsoak/stack/.env"
printf '%s\n' 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"knowledge-source/relaybrain":{"bearer":"m6-bearer"}}' >> "$TMP/dki-m6-lcsoak/stack/relayhall.keys.env"
make_dki_mutant "$TMP/dki-m6-lcsoak" 's/if \[ "\$est_lifecycle_accepted" != 1 \]; then/if false; then/'
m_rc=0; run_dki "$TMP/dki-m6-lcsoak" ./setup-mutant.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$TMP/dki-m6-lcsoak/estate" --non-interactive || m_rc=$?
if ! grep -q '^install verify' "$TMP/dki-m6-lcsoak/rb.log"; then echo "M6 survived" >&2; exit 1; fi

# MUTANT M7 (B3 guard): treating clock-measurement.json as clock soak acceptance -> skips [GATE:soak-clock] on declined soak!
new_dki_stack "$TMP/dki-m7-b3"
mkdir -p "$TMP/dki-m7-b3/estate/config"
printf '%s\n' '{"schema_version":1,"step":"initialized"}' > "$TMP/dki-m7-b3/estate/install-state.json"
printf '%s\n' '{"measured":true,"accepted":false}' > "$TMP/dki-m7-b3/estate/config/clock-measurement.json"
make_dki_mutant "$TMP/dki-m7-b3" 's/clock_accepted = 1 if step_idx >= 1 else 0/clock_accepted = 1 if (step_idx >= 1 or reg_file("config\/clock-measurement.json") is not None) else 0/'
m_rc=0; run_dki "$TMP/dki-m7-b3" ./setup-mutant.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-m7-b3/estate" --non-interactive || m_rc=$?
if ! grep -q '^install register-bundle' "$TMP/dki-m7-b3/rb.log"; then echo "M7 survived" >&2; exit 1; fi

# MUTANT M8 (B1 guard): dropping `{kid, jwk}` check on lifecycleKey -> accepts invalid flat lifecycleKey shape!
new_dki_stack "$TMP/dki-m8-b1"
mkdir -p "$TMP/dki-m8-b1/estate" "$TMP/dki-m8-b1/etc/relayhall/knowledge-exporter/$EXP_SERVICE"
printf '%s\n' '{"schema_version":1,"step":"registered","certificate_sha256":"'"$DKI_FP"'"}' > "$TMP/dki-m8-b1/estate/install-state.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json" "$TMP/dki-m8-b1/etc/relayhall/knowledge-exporter/$EXP_SERVICE/config.json"
cp "$FLOW/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem" "$TMP/dki-m8-b1/etc/relayhall/knowledge-exporter/$EXP_SERVICE/lifecycle-key.pem"
cp "$FLOW/stack/docker-compose.knowledge-exporter.yml" "$TMP/dki-m8-b1/stack/"
printf 'COMPOSE_FILE=docker-compose.yml:docker-compose.knowledge-exporter.yml\n' >> "$TMP/dki-m8-b1/stack/.env"
printf '%s\n' 'RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS={"knowledge-source/relaybrain":{"bearer":"m8-bearer"}}' >> "$TMP/dki-m8-b1/stack/relayhall.keys.env"
build_core_return_bundle "$TMP/dki-m8-b1/estate/relaybrain-return.json" "$EXP_SERVICE" "$DKI_FP" "present"
python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["lifecycleKey"]={"kid":"bad","x":"notjwk"}; open(p,"w").write(json.dumps(d))' "$TMP/dki-m8-b1/estate/relaybrain-return.json"
make_dki_mutant "$TMP/dki-m8-b1" 's/lk = doc.get("lifecycleKey")/return "valid"/'
m_rc=0; run_dki "$TMP/dki-m8-b1" ./setup-mutant.sh "" MOCK_DKI_ROWS="$DKI_REG_ROW" MOCK_LIVE_CRED=1 MOCK_LIVE_LC=1 -- --with-default-knowledge --install --estate "$TMP/dki-m8-b1/estate" --non-interactive || m_rc=$?
if ! grep -q '^install apply-return-bundle' "$TMP/dki-m8-b1/rb.log"; then echo "M8 survived" >&2; exit 1; fi

# MUTANT M9 (B2 guard): dropping allowed_networks check in register-step-up -> loses exact core network CIDRs!
new_dki_stack "$TMP/dki-m9-b2"
mkdir -p "$TMP/dki-m9-b2/estate/config"
printf '%s\n' '{"schema_version":1,"step":"clock-accepted"}' > "$TMP/dki-m9-b2/estate/install-state.json"
make_dki_mutant "$TMP/dki-m9-b2" 's/if \[ -n "\$est_allowed_networks" \]; then/if false; then/'
m_rc=0; run_dki "$TMP/dki-m9-b2" ./setup-mutant.sh "" -- --with-default-knowledge --install --estate "$TMP/dki-m9-b2/estate" --non-interactive || m_rc=$?
if grep -q -- '--allowed-network 100.64.10.0/24' "$TMP/dki-m9-b2/stdout.log"; then echo "M9 survived" >&2; exit 1; fi
echo 'default_knowledge_install_mutants=pass (9/9 killed)'

# ── 95d7d041 PROD backup retention hardening + duplicate port guard ──

# 1. Symlink BACKUP_DIR and invalid retention/keep values fail closed before touching docker.
BAD_BACKUP="$TMP/backup-refusals"
mkdir -p "$BAD_BACKUP/real-dir"
ln -s "$BAD_BACKUP/real-dir" "$BAD_BACKUP/sym-dir"
printf '%s\n' 'BACKUP_DIR=./sym-dir' 'KEEP_BACKUPS=7' > "$BAD_BACKUP/.env"
: > "$BAD_BACKUP/docker.log"
set +e
(cd "$BAD_BACKUP" && PATH="$TMP/bin:$PATH" MOCK_DOCKER_LOG="$BAD_BACKUP/docker.log" "$ROOT/database/backup.sh" >/dev/null 2>&1)
[ "$?" != 0 ]
(cd "$BAD_BACKUP" && PATH="$TMP/bin:$PATH" MOCK_DOCKER_LOG="$BAD_BACKUP/docker.log" KEEP_BACKUPS="-1" BACKUP_DIR="./real-dir" "$ROOT/database/backup.sh" >/dev/null 2>&1)
[ "$?" != 0 ]
(cd "$BAD_BACKUP" && PATH="$TMP/bin:$PATH" MOCK_DOCKER_LOG="$BAD_BACKUP/docker.log" KEEP_BACKUPS="abc" BACKUP_DIR="./real-dir" "$ROOT/database/backup.sh" >/dev/null 2>&1)
[ "$?" != 0 ]
(cd "$BAD_BACKUP" && PATH="$TMP/bin:$PATH" MOCK_DOCKER_LOG="$BAD_BACKUP/docker.log" "$ROOT/database/restore.sh" --yes >/dev/null 2>&1)
[ "$?" != 0 ]
set -e
[ ! -s "$BAD_BACKUP/docker.log" ]
echo 'backup_symlink_and_bounds_refusals=pass'

# 2. Durable ordering (fsync temp -> replace -> fsync dir BEFORE prune), mtime-tie pin, spaces in BACKUP_DIR, symlink safety.
mkdir -p "$TMP/pytrace"
cat > "$TMP/pytrace/sitecustomize.py" <<'PYTRACE'
import os, stat
trace_path = os.environ.get("BACKUP_TRACE_FILE")
if trace_path:
    orig_fsync = os.fsync
    orig_replace = os.replace
    orig_unlink = os.unlink
    def rec(ev):
        with open(trace_path, "a", encoding="utf-8") as fh:
            fh.write(ev + "\n")
    def wrapped_fsync(fd):
        st = os.fstat(fd)
        rec("fsync_dir" if stat.S_ISDIR(st.st_mode) else "fsync_file")
        return orig_fsync(fd)
    def wrapped_replace(src, dst, **kw):
        rec(f"replace:{dst}")
        return orig_replace(src, dst, **kw)
    def wrapped_unlink(path, **kw):
        rec(f"unlink:{path}")
        return orig_unlink(path, **kw)
    os.fsync = wrapped_fsync
    os.replace = wrapped_replace
    os.unlink = wrapped_unlink
PYTRACE

check_durable_trace() {
  python3 - "$1" <<'PY'
import sys
events = open(sys.argv[1], encoding="utf-8").read().splitlines()
f_idx = next(i for i, e in enumerate(events) if e == "fsync_file")
r_idx = next(i for i, e in enumerate(events) if e.startswith("replace:"))
d_idx = next(i for i, e in enumerate(events) if e == "fsync_dir" and i > r_idx)
unlinks = [i for i, e in enumerate(events) if e.startswith("unlink:")]
assert f_idx < r_idx < d_idx, f"invalid durable publish sequence: {events}"
assert unlinks and all(u > d_idx for u in unlinks), f"unlink occurred before dir fsync: {events}"
PY
}

setup_retention_tree() {
  local dir=$1 suffix=$2
  rm -rf "$dir"
  mkdir -p "$dir/my backups"
  printf '%s\n' 'BACKUP_DIR=./my backups' 'KEEP_BACKUPS=3' > "$dir/.env"
  printf '%s\n' 'do-not-delete' > "$dir/target.txt"
  # Seed 5 older backups all with identical future-adjacent mtime (to prove mtime-tie pin keeps newly created backup)
  local i
  for i in 1 2 3 4 5; do
    printf 'seed-%s\n' "$i" | gzip > "$dir/my backups/${suffix}19990101_00000${i}.sql.gz"
  done
  ln -s "$dir/target.txt" "$dir/my backups/${suffix}19990101_000000.sql.gz"
  # Force identical timestamps onto seeded backups and future-tie stamp matching current second
  touch -d "2099-01-01 00:00:00 UTC" "$dir/my backups/${suffix}19990101_00000"[1-5]".sql.gz"
}

RET_ROOT="$TMP/backup-retention"
setup_retention_tree "$RET_ROOT" "relayhall_"
: > "$RET_ROOT/trace.log"
(
  cd "$RET_ROOT"
  PYTHONPATH="$TMP/pytrace" BACKUP_TRACE_FILE="$RET_ROOT/trace.log" \
    PATH="$TMP/bin:$PATH" MOCK_DUMP_EXIT=0 "$ROOT/database/backup.sh" >/dev/null
)
check_durable_trace "$RET_ROOT/trace.log"
# Exactly 3 regular files remain + the untouched symlink; newest file is present
REMAIN_FILES=$(find "$RET_ROOT/my backups" -maxdepth 1 -type f -name 'relayhall_*.sql.gz' | wc -l)
[ "$REMAIN_FILES" = 3 ]
[ -L "$RET_ROOT/my backups/relayhall_19990101_000000.sql.gz" ]
[ "$(cat "$RET_ROOT/target.txt")" = "do-not-delete" ]
NEWEST_CREATED=$(find "$RET_ROOT/my backups" -maxdepth 1 -type f -name 'relayhall_20*.sql.gz' | wc -l)
[ "$NEWEST_CREATED" = 1 ]
echo 'backup_durable_ordering_and_inode_retention=pass'

# 3. scripts/backup-db.sh atomic dump, symlink/retention safety, and KEEP>=1 guard.
BDB_BIN="$TMP/bdb-bin"
mkdir -p "$BDB_BIN"
cat > "$BDB_BIN/sudo" <<'SUDO'
#!/usr/bin/env bash
exec "$@"
SUDO
cat > "$BDB_BIN/docker" <<'BDOCK'
#!/usr/bin/env bash
set -eu
if [ "${1:-}" = "ps" ]; then
  printf '%s\n' 'relayhall-db'
  exit 0
fi
if [ "${1:-}" = "exec" ]; then
  printf '%s\n' '-- prod sql dump'
  exit "${MOCK_BDB_DUMP_EXIT:-0}"
fi
exit 99
BDOCK
chmod 755 "$BDB_BIN/sudo" "$BDB_BIN/docker"

BDB_ROOT="$TMP/backup-db"
mkdir -p "$BDB_ROOT/out" "$BDB_ROOT/out/nested"
printf '%s\n' 'do-not-touch' > "$BDB_ROOT/target.txt"
ln -s "$BDB_ROOT/target.txt" "$BDB_ROOT/out/relayhall-prod-19990101-000000.sql.gz"
printf 'old\n' | gzip > "$BDB_ROOT/out/relayhall-prod-20000101-000000.sql.gz"
touch -d "2000-01-01 00:00:00 UTC" "$BDB_ROOT/out/relayhall-prod-20000101-000000.sql.gz"
printf 'nested\n' | gzip > "$BDB_ROOT/out/nested/relayhall-prod-20000101-000000.sql.gz"
touch -d "2000-01-01 00:00:00 UTC" "$BDB_ROOT/out/nested/relayhall-prod-20000101-000000.sql.gz"

set +e
BACKUP_DIR="$BDB_ROOT/out" RETENTION_DAYS="-5" PATH="$BDB_BIN:$PATH" bash "$ROOT/scripts/backup-db.sh" >/dev/null 2>&1
[ "$?" != 0 ]
BACKUP_DIR="$BDB_ROOT/out" RETENTION_DAYS="7" MOCK_BDB_DUMP_EXIT=19 PATH="$BDB_BIN:$PATH" bash "$ROOT/scripts/backup-db.sh" >/dev/null 2>&1
[ "$?" != 0 ]
set -e
[ "$(find "$BDB_ROOT/out" -maxdepth 1 -type f -name 'relayhall-prod-202*.sql.gz' | wc -l)" = 0 ]
[ "$(find "$BDB_ROOT/out" -maxdepth 1 -name '.relayhall-prod-*' | wc -l)" = 0 ]

: > "$BDB_ROOT/trace.log"
PYTHONPATH="$TMP/pytrace" BACKUP_TRACE_FILE="$BDB_ROOT/trace.log" \
  BACKUP_DIR="$BDB_ROOT/out" RETENTION_DAYS="0" PATH="$BDB_BIN:$PATH" bash "$ROOT/scripts/backup-db.sh" >/dev/null
check_durable_trace "$BDB_ROOT/trace.log"
[ "$(find "$BDB_ROOT/out" -maxdepth 1 -type f -name 'relayhall-prod-202*.sql.gz' | wc -l)" = 1 ]
[ ! -e "$BDB_ROOT/out/relayhall-prod-20000101-000000.sql.gz" ]
[ -f "$BDB_ROOT/out/nested/relayhall-prod-20000101-000000.sql.gz" ]
[ -L "$BDB_ROOT/out/relayhall-prod-19990101-000000.sql.gz" ]
[ "$(cat "$BDB_ROOT/target.txt")" = "do-not-touch" ]
echo 'backup_db_atomic_and_inode_retention=pass'

# 4. setup.sh duplicate port guard rejects FRONTEND_PORT matching BACKEND_PORT (3001) or POSTGRES_HOST_PORT (5433).
DUP_SETUP="$TMP/setup-dup-port"
mkdir -p "$DUP_SETUP"
cp "$ROOT/setup.sh" "$ROOT/.env.example" "$ROOT/relayhall.config.example.json" "$ROOT/docker-compose.yml" "$ROOT/relayhall.plugins.json" "$DUP_SETUP/"
set +e
(
  cd "$DUP_SETUP"
  printf '\n\n%s\n%s\n' 'test-password-only' '3001' | PATH="$TMP/bin:$PATH" ./setup.sh >"$TMP/dup-port.out" 2>&1
)
[ "$?" != 0 ]
set -e
grep -q 'conflicts with BACKEND_PORT' "$TMP/dup-port.out"
echo 'setup_duplicate_port_guard=pass'

# 5. Backup retention mutant kills (4/4 killed).
# Mutant M1: drop os.fsync(dir_fd) after os.replace -> unlink runs before dir fsync!
M1_DIR="$TMP/bm1"
setup_retention_tree "$M1_DIR" "relayhall_"
cp "$ROOT/database/backup.sh" "$M1_DIR/backup-m1.sh"
sed -i 's/os.replace(temp_name, backup_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)/os.replace(temp_name, backup_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)/; /os.replace/{n;s/os.fsync(dir_fd)/pass/;}' "$M1_DIR/backup-m1.sh"
chmod 755 "$M1_DIR/backup-m1.sh"
(cd "$M1_DIR" && PYTHONPATH="$TMP/pytrace" BACKUP_TRACE_FILE="$M1_DIR/trace.log" PATH="$TMP/bin:$PATH" MOCK_DUMP_EXIT=0 "$M1_DIR/backup-m1.sh" >/dev/null)
if check_durable_trace "$M1_DIR/trace.log" >/dev/null 2>&1; then echo "Backup Mutant M1 survived" >&2; exit 1; fi

# Mutant M2: replace os.lstat with os.stat -> symlink in backup dir gets treated as regular file and unlinked!
M2_DIR="$TMP/bm2"
setup_retention_tree "$M2_DIR" "relayhall_"
cp "$ROOT/database/backup.sh" "$M2_DIR/backup-m2.sh"
sed -i 's/os\.lstat(/os.stat(/g' "$M2_DIR/backup-m2.sh"
chmod 755 "$M2_DIR/backup-m2.sh"
(cd "$M2_DIR" && PATH="$TMP/bin:$PATH" MOCK_DUMP_EXIT=0 "$M2_DIR/backup-m2.sh" >/dev/null)
if [ -L "$M2_DIR/my backups/relayhall_19990101_000000.sql.gz" ]; then echo "Backup Mutant M2 survived" >&2; exit 1; fi

# Mutant M3: drop is_cur pin -> mtime tie lets older 19990101_000005 sort ahead of new backup and prune it!
M3_DIR="$TMP/bm3"
setup_retention_tree "$M3_DIR" "relayhall_"
cp "$ROOT/database/backup.sh" "$M3_DIR/backup-m3.sh"
sed -i 's/name == backup_name/False/g' "$M3_DIR/backup-m3.sh"
chmod 755 "$M3_DIR/backup-m3.sh"
sed -i 's/entries.sort(reverse=True)/entries.sort(key=lambda x: (False, 1, x[2]), reverse=True)/' "$M3_DIR/backup-m3.sh"
# Make seeded names lexicographically AFTER relayhall_202* so tie-break drops newest if unpinned
mv "$M3_DIR/my backups/relayhall_19990101_000001.sql.gz" "$M3_DIR/my backups/relayhall_99990101_000001.sql.gz"
mv "$M3_DIR/my backups/relayhall_19990101_000002.sql.gz" "$M3_DIR/my backups/relayhall_99990101_000002.sql.gz"
mv "$M3_DIR/my backups/relayhall_19990101_000003.sql.gz" "$M3_DIR/my backups/relayhall_99990101_000003.sql.gz"
(cd "$M3_DIR" && PATH="$TMP/bin:$PATH" MOCK_DUMP_EXIT=0 "$M3_DIR/backup-m3.sh" >/dev/null)
if [ "$(find "$M3_DIR/my backups" -maxdepth 1 -type f -name 'relayhall_20*.sql.gz' | wc -l)" = 1 ]; then echo "Backup Mutant M3 survived" >&2; exit 1; fi

# Mutant M4: non-atomic backup-db.sh write directly to final path leaves file after failed dump!
M4_DIR="$TMP/bm4"
mkdir -p "$M4_DIR/out"
cp "$ROOT/scripts/backup-db.sh" "$M4_DIR/backup-db-m4.sh"
sed -i 's/> "\${TEMP_PATH}"/> "\${BACKUP_PATH}"/' "$M4_DIR/backup-db-m4.sh"
chmod 755 "$M4_DIR/backup-db-m4.sh"
set +e
BACKUP_DIR="$M4_DIR/out" RETENTION_DAYS="7" MOCK_BDB_DUMP_EXIT=19 PATH="$BDB_BIN:$PATH" "$M4_DIR/backup-db-m4.sh" >/dev/null 2>&1
set -e
if [ "$(find "$M4_DIR/out" -maxdepth 1 -type f -name 'relayhall-prod-*.sql.gz' | wc -l)" = 0 ]; then echo "Backup Mutant M4 survived" >&2; exit 1; fi
echo 'backup_retention_mutants=pass (4/4 killed)'
# ── ba4c485a deploy tooling hardening checks ──────────────────────────────────
bash -n "$ROOT/scripts/backup-db.sh" "$ROOT/scripts/restore-db.sh" "$ROOT/scripts/repair-tasks-updated-at.sh" "$ROOT/scripts/relayhall-doctor-weekly.sh" "$ROOT/install-stack.sh"

# 1. database/backup.sh & database/restore.sh tolerate CRLF/quoted .env and reject non-numeric KEEP_BACKUPS.
CRLF_ENV="$TMP/crlf-backup"
mkdir -p "$CRLF_ENV/custom-backups"
printf 'BACKUP_DIR="./custom-backups"\r\nKEEP_BACKUPS="2"\r\n' > "$CRLF_ENV/.env"
(
  cd "$CRLF_ENV"
  PATH="$TMP/bin:$PATH" MOCK_DUMP_EXIT=0 "$ROOT/database/backup.sh" >/dev/null
)
[ "$(find "$CRLF_ENV/custom-backups" -maxdepth 1 -name 'relayhall_*.sql.gz' -type f | wc -l)" = 1 ]

BAD_KEEP="$TMP/bad-keep-backup"
mkdir -p "$BAD_KEEP"
printf 'BACKUP_DIR=./backups\nKEEP_BACKUPS=notanint\n' > "$BAD_KEEP/.env"
set +e
(
  cd "$BAD_KEEP"
  PATH="$TMP/bin:$PATH" "$ROOT/database/backup.sh" >"$BAD_KEEP/out" 2>"$BAD_KEEP/err"
)
BAD_KEEP_RC=$?
set -e
[ "$BAD_KEEP_RC" = 1 ]
grep -q 'KEEP_BACKUPS must be a non-negative integer' "$BAD_KEEP/err"

# 2. scripts/backup-db.sh: missing dir fails cleanly before log write, atomic write, and rotation >0 does not abort on ((0++)).
LEGACY_BK="$TMP/legacy-backup"
mkdir -p "$LEGACY_BK"
cat > "$LEGACY_BK/docker" <<'LEGACY_DOCKER'
#!/usr/bin/env bash
set -eu
echo "$*" >> "$LEGACY_DOCKER_LOG"
case "${1:-}" in
  ps) echo "relayhall-db"; exit 0 ;;
  exec)
    if [ "${MOCK_LEGACY_DUMP_EXIT:-0}" != "0" ]; then exit "$MOCK_LEGACY_DUMP_EXIT"; fi
    printf '%s\n' '-- sql dump'
    exit 0 ;;
esac
exit 1
LEGACY_DOCKER
chmod 755 "$LEGACY_BK/docker"
export LEGACY_DOCKER_LOG="$LEGACY_BK/docker.log"
: > "$LEGACY_DOCKER_LOG"

set +e
BACKUP_DIR="$LEGACY_BK/missing-dir" RELAYHALL_DOCKER_CMD="$LEGACY_BK/docker" \
  "$ROOT/scripts/backup-db.sh" >/dev/null 2>"$LEGACY_BK/missing.err"
MISSING_DIR_RC=$?
set -e
[ "$MISSING_DIR_RC" = 1 ]
grep -q 'does not exist' "$LEGACY_BK/missing.err"

mkdir -p "$LEGACY_BK/backups"
set +e
BACKUP_DIR="$LEGACY_BK/backups" RELAYHALL_DOCKER_CMD="$LEGACY_BK/docker" MOCK_LEGACY_DUMP_EXIT=22 \
  "$ROOT/scripts/backup-db.sh" >/dev/null 2>&1
FAIL_LEGACY_RC=$?
set -e
[ "$FAIL_LEGACY_RC" = 1 ]
[ "$(find "$LEGACY_BK/backups" -maxdepth 1 -name 'relayhall-prod-*.sql.gz' -o -name '.relayhall-prod-*.sql.gz.*' | wc -l)" = 0 ]

# Seed 2 old backups (>10 days old) to prove rotation increments past 0 without aborting under set -e.
touch -d '10 days ago' "$LEGACY_BK/backups/relayhall-prod-20200101-000001.sql.gz"
touch -d '10 days ago' "$LEGACY_BK/backups/relayhall-prod-20200101-000002.sql.gz"
BACKUP_DIR="$LEGACY_BK/backups" RELAYHALL_DOCKER_CMD="$LEGACY_BK/docker" \
  "$ROOT/scripts/backup-db.sh" >/dev/null
[ ! -e "$LEGACY_BK/backups/relayhall-prod-20200101-000001.sql.gz" ]
[ ! -e "$LEGACY_BK/backups/relayhall-prod-20200101-000002.sql.gz" ]
NEW_LEGACY=("$LEGACY_BK"/backups/relayhall-prod-*.sql.gz)
[ "${#NEW_LEGACY[@]}" = 1 ]
gzip -t "${NEW_LEGACY[0]}"
[ "$(stat -c '%a' "${NEW_LEGACY[0]}")" = 600 ]

# 3. scripts/restore-db.sh: corrupt gzip payload is refused BEFORE any DROP DATABASE call.
: > "$LEGACY_DOCKER_LOG"
printf 'not-a-gzip-stream\n' > "$LEGACY_BK/backups/corrupt.sql.gz"
set +e
BACKUP_DIR="$LEGACY_BK/backups" RELAYHALL_DOCKER_CMD="$LEGACY_BK/docker" \
  "$ROOT/scripts/restore-db.sh" --yes corrupt.sql.gz >"$LEGACY_BK/restore-bad.out" 2>"$LEGACY_BK/restore-bad.err"
CORRUPT_RC=$?
set -e
[ "$CORRUPT_RC" = 1 ]
grep -q 'not a valid gzip stream' "$LEGACY_BK/restore-bad.err"
[ ! -s "$LEGACY_DOCKER_LOG" ]

BACKUP_DIR="$LEGACY_BK/backups" RELAYHALL_DOCKER_CMD="$LEGACY_BK/docker" \
  "$ROOT/scripts/restore-db.sh" --yes "$(basename "${NEW_LEGACY[0]}")" >/dev/null
grep -q 'ON_ERROR_STOP=1' "$LEGACY_DOCKER_LOG"

# Invalid DB_NAME rejected before running docker.
: > "$LEGACY_DOCKER_LOG"
set +e
DB_NAME='bad;drop' BACKUP_DIR="$LEGACY_BK/backups" RELAYHALL_DOCKER_CMD="$LEGACY_BK/docker" \
  "$ROOT/scripts/restore-db.sh" --yes "$(basename "${NEW_LEGACY[0]}")" >/dev/null 2>"$LEGACY_BK/bad-ident.err"
BAD_IDENT_RC=$?
set -e
[ "$BAD_IDENT_RC" = 1 ]
grep -q 'Invalid database name' "$LEGACY_BK/bad-ident.err"
[ ! -s "$LEGACY_DOCKER_LOG" ]

# 4. scripts/repair-tasks-updated-at.sh rejects missing option value cleanly instead of unbound variable crash.
set +e
"$ROOT/scripts/repair-tasks-updated-at.sh" export --out >"$LEGACY_BK/repair.out" 2>"$LEGACY_BK/repair.err"
REPAIR_RC=$?
set -e
[ "$REPAIR_RC" = 2 ]
grep -q 'requires a value' "$LEGACY_BK/repair.err"
! grep -q 'unbound variable' "$LEGACY_BK/repair.err"

echo 'deploy_tooling_hardening=pass'
