#!/bin/bash
# RelayHall quick setup
# Interactive configuration for a deployment-neutral first install.

set -e  # Exit on error
umask 077

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
PURPLE='\033[0;35m'
NC='\033[0m' # No Color

setup_usage() {
    cat <<'USAGE'
Usage:
  ./setup.sh
      Interactive first-install configuration (.env, relayhall.config.json, relayhall.keys.env).

  ./setup.sh --with-default-knowledge
      Read-only Solo-Compose host check and six-step RelayBrain set-up guide.

  sudo ./setup.sh --with-default-knowledge --install --estate <dir> [--non-interactive] [--accept-measured-bounds] [--with-digester] [--dry-run] [--init-arg <arg>]
      Driven Solo-Compose set-up for the built-in default knowledge connector (RelayBrain, E820 C0(b)).
      Runs RelayBrain installer steps in order, stops cleanly (exit 2) at every human or root gate
      (clock soak acceptance, format /2 registration and fingerprint step-up, lifecycle exporter y/N
      confirmation, manual channel bearer placement and core restart, return-bundle import, and
      lifecycle soak acceptance), and resumes idempotently at the next pending step when re-run.
      --with-digester runs `relaybrain install digester --weight-free` BEFORE the registration bundle
      is generated, so the descriptor the core pins at registration declares document uploads
      (write.document) and the estate serves them (documents.enabled: true).
      Pass RelayBrain `install init` flags (such as --source-dir, --clock-probe, --clock-probe-sha256,
      or --accept-docker-group) with repeatable --init-arg, for example:
        --init-arg --source-dir=/opt/relaybrain --init-arg --clock-probe=/opt/relaybrain/clock_probe --init-arg --clock-probe-sha256=<sha256>
      Exit status: 0 = driven host steps complete; 1 = prerequisite refusal or error; 2 = paused at gate.

  sudo ./setup.sh --with-knowledge-exporter [--service <id>]
      Configure the core lifecycle exporter, volume, and docker-compose.knowledge-exporter.yml.
USAGE
}

for _setup_arg in "$@"; do
    case "$_setup_arg" in
        -h|--help) setup_usage; exit 0 ;;
    esac
done
unset _setup_arg

echo -e "${GREEN}"
echo "╔══════════════════════════════════════╗"
echo "║      🔌 RelayHall Quick Setup       ║"
echo "╚══════════════════════════════════════╝"
echo -e "${NC}"
echo ""

# Check prerequisites
echo -e "${BLUE}Checking prerequisites...${NC}"
echo ""

command -v docker >/dev/null 2>&1 || {
    echo -e "${RED}❌ Docker is required but not installed${NC}"
    echo "Install from: https://docs.docker.com/get-docker/"
    exit 1
}
echo -e "${GREEN}✅ Docker found: $(docker --version)${NC}"

docker compose version >/dev/null 2>&1 || {
    echo -e "${RED}❌ Docker Compose is required but not installed${NC}"
    echo "Install from: https://docs.docker.com/compose/install/"
    exit 1
}
echo -e "${GREEN}✅ Docker Compose found${NC}"

command -v openssl >/dev/null 2>&1 || {
    echo -e "${RED}❌ OpenSSL is required for secure secret generation${NC}"
    exit 1
}

echo ""
echo -e "${GREEN}All prerequisites satisfied!${NC}"
echo ""

# ---------------------------------------------------------------------------
# Key sets. The backend reads four key sets from its environment, never from
# the database: the credential envelope keys (credential secrets), the
# telemetry pepper (pseudonymized telemetry), the knowledge handle keys
# (sealed knowledge result links) and the knowledge assertion keys (the
# board's Ed25519 signing key for sources that check caller assertions).
# Each is a JSON object { "<id>": "<base64>" } plus the name of its active id.
#
# They live in their own file, relayhall.keys.env, which docker-compose.yml
# passes to the backend as an OPTIONAL env_file. An env_file entry is the one
# form that leaves every existing deployment exactly as it is: when the file
# is absent the backend environment is what it was before, and a value an
# operator already supplies (an override's environment entry, the shell, an
# env_file of their own, listed after this one) still wins.
#
# A key is NEVER regenerated or overwritten: a changed key makes the secrets
# and records stored under it unreadable, and the backend refuses to start
# once such rows exist. So a set is generated only when no value for it is
# supplied anywhere, which is decided by asking Compose itself what it would
# pass to the backend. Values are never printed.
# ---------------------------------------------------------------------------
KEYS_FILE=relayhall.keys.env
# <set variable> <active-id variable> <id prefix> <material>
KEY_SETS='RELAYHALL_CREDENTIAL_KEYS RELAYHALL_CREDENTIAL_ACTIVE_KEY credential random32
RELAYHALL_TELEMETRY_PEPPERS RELAYHALL_TELEMETRY_ACTIVE_PEPPER telemetry random32
RELAYHALL_KNOWLEDGE_HANDLE_KEYS RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY handle random32
RELAYHALL_KNOWLEDGE_ASSERTION_KEYS RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY assertion ed25519'

# The raw value of NAME in an env file (the last assignment wins, as in
# Compose); fails when the file, the name or a non-empty value is absent.
env_file_value() {
    local file=$1 name=$2 line value=
    [ -f "$file" ] || return 1
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            "$name="*) value=${line#"$name="} ;;
            "export $name="*) value=${line#"export $name="} ;;
        esac
    done < "$file"
    case "$value" in ''|"''"|'""') return 1 ;; esac
    printf '%s' "$value"
}

# What Compose would pass to the backend, with the files `docker compose up`
# uses here (COMPOSE_FILE, or docker-compose.yml plus an override file).
render_backend_environment() {
    docker compose config --format json relayhall-backend 2>/dev/null
}

# Whether a render carries a non-empty value for NAME.
rendered_has() {
    printf '%s\n' "$1" | grep -Eq "^[[:space:]]*\"$2\": \"[^\"]"
}

# 32 random bytes, base64 (the parsers require exactly 32 decoded bytes).
random_32_base64() {
    local value
    value=$(openssl rand -base64 32 | tr -d '\r\n') || return 1
    printf '%s' "$value" | grep -Eq '^[A-Za-z0-9+/]{43}=$' || return 1
    printf '%s' "$value"
}

# A fresh Ed25519 private key, PKCS#8 DER, base64 (48 bytes: the fixed
# PKCS#8 Ed25519 header, then the 32-byte seed).
ed25519_pkcs8_base64() {
    local value
    value=$(openssl genpkey -algorithm ed25519 -outform DER 2>/dev/null | openssl base64 -A) || return 1
    printf '%s' "$value" | grep -Eq '^MC4CAQAwBQYDK2VwBCIEI[A-Za-z0-9+/]{43}$' || return 1
    printf '%s' "$value"
}

ensure_keys_file() {
    if [ ! -e "$KEYS_FILE" ]; then
        {
            echo "# RelayHall key sets, created by setup.sh. docker-compose.yml passes this file"
            echo "# to the backend. Back it up whenever you back up the database, and keep that"
            echo "# copy apart from the database dumps. Never change or remove a value: data"
            echo "# stored under a key cannot be read without it. See .env.example."
        } > "$KEYS_FILE"
        chmod 600 "$KEYS_FILE"
    elif [ -s "$KEYS_FILE" ] && [ -n "$(tail -c 1 "$KEYS_FILE")" ]; then
        printf '\n' >> "$KEYS_FILE"
    fi
}

provision_key_sets() {
    local render kset active prefix kind id material env_set env_active pair status=0 written=""
    echo -e "${PURPLE}Key sets${NC}"
    if ! render=$(render_backend_environment); then
        echo -e "${RED}   ❌ 'docker compose config' failed, so setup cannot tell whether this deployment"
        echo -e "      already supplies its key sets. Nothing was generated. Fix the Compose"
        echo -e "      configuration (Docker Compose 2.24 or newer is required), then run"
        echo -e "      ./setup.sh again.${NC}"
        return 1
    fi
    while read -r kset active prefix kind; do
        [ -n "$kset" ] || continue
        if rendered_has "$render" "$kset" && rendered_has "$render" "$active"; then
            echo -e "${GREEN}   ✅ $kset: already supplied, left unchanged${NC}"
            continue
        fi
        if env_file_value "$KEYS_FILE" "$kset" >/dev/null || env_file_value "$KEYS_FILE" "$active" >/dev/null; then
            echo -e "${RED}   ❌ $kset: $KEYS_FILE holds it, but Compose does not pass it to the"
            echo -e "      backend (an override may set it empty). Nothing was changed.${NC}"
            status=1
            continue
        fi
        if rendered_has "$render" "$kset" || rendered_has "$render" "$active"; then
            echo -e "${RED}   ❌ $kset: only one of $kset and $active is supplied."
            echo -e "      Nothing was changed; supply both.${NC}"
            status=1
            continue
        fi
        if env_set=$(env_file_value .env "$kset") && env_active=$(env_file_value .env "$active"); then
            # Set by hand in .env, where Compose never passed it on: keep the
            # value, byte for byte, and pass it on from now.
            ensure_keys_file
            printf '%s=%s\n%s=%s\n' "$kset" "$env_set" "$active" "$env_active" >> "$KEYS_FILE"
            env_set=; env_active=
            echo -e "${GREEN}   ✅ $kset: kept the value already in .env${NC}"
            written="$written $kset:$active"
            continue
        fi
        if env_file_value .env "$kset" >/dev/null || env_file_value .env "$active" >/dev/null; then
            echo -e "${RED}   ❌ $kset: .env sets only one of $kset and $active."
            echo -e "      Nothing was changed; set both, or remove both to have them generated.${NC}"
            status=1
            continue
        fi
        id="$prefix-$(date -u +%Y%m%d)"
        case "$kind" in
            random32) material=$(random_32_base64) || material= ;;
            ed25519) material=$(ed25519_pkcs8_base64) || material= ;;
        esac
        if [ -z "$material" ]; then
            echo -e "${RED}   ❌ $kset: OpenSSL could not generate it (Ed25519 needs OpenSSL 1.1.1"
            echo -e "      or newer). Nothing was written for this set.${NC}"
            status=1
            continue
        fi
        ensure_keys_file
        printf "%s='{\"%s\":\"%s\"}'\n%s=%s\n" "$kset" "$id" "$material" "$active" "$id" >> "$KEYS_FILE"
        material=
        echo -e "${GREEN}   ✅ $kset: generated${NC}"
        written="$written $kset:$active"
    done <<EOF
$KEY_SETS
EOF
    if [ -n "$written" ]; then
        # Read the result back through Compose: a value written here that the
        # backend would not receive is a failure, not a success.
        if ! render=$(render_backend_environment); then
            echo -e "${RED}   ❌ 'docker compose config' failed after writing $KEYS_FILE${NC}"
            return 1
        fi
        for pair in $written; do
            kset=${pair%%:*}; active=${pair#*:}
            if ! rendered_has "$render" "$kset" || ! rendered_has "$render" "$active"; then
                echo -e "${RED}   ❌ $kset was written to $KEYS_FILE, but Compose does not pass it to"
                echo -e "      the backend: an override or the shell sets it empty.${NC}"
                status=1
            fi
        done
        echo -e "${YELLOW}   ⚠️  Back up $KEYS_FILE now and whenever you back up the database, and keep"
        echo -e "      that copy apart from the dumps. Never change or rotate a key casually.${NC}"
    fi
    echo ""
    return "$status"
}

# A TCP port number, 1-65535.
valid_port() {
    case "$1" in ''|*[!0-9]*) return 1 ;; esac
    [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

# Refuse .env.example placeholder secrets so a stack never starts with example values.
refuse_placeholder_secrets() {
    local env_file=${1:-.env} pg_pass jwt_sec dash_hash failed=0
    [ -f "$env_file" ] || return 0
    pg_pass=$(env_file_value "$env_file" POSTGRES_PASSWORD) || pg_pass=
    jwt_sec=$(env_file_value "$env_file" JWT_SECRET) || jwt_sec=
    dash_hash=$(env_file_value "$env_file" DASHBOARD_PASSWORD_HASH) || dash_hash=
    if [ -z "$pg_pass" ] || [ "$pg_pass" = "CHANGE_ME_SECURE_PASSWORD" ]; then
        echo -e "${RED}❌ Refusing placeholder POSTGRES_PASSWORD in $env_file (still empty or CHANGE_ME_SECURE_PASSWORD).${NC}" >&2
        failed=1
    fi
    if [ -z "$jwt_sec" ] || [ "$jwt_sec" = "change-this-to-a-random-string" ]; then
        echo -e "${RED}❌ Refusing placeholder JWT_SECRET in $env_file (still empty or change-this-to-a-random-string).${NC}" >&2
        failed=1
    fi
    if [ -z "$dash_hash" ] || [ "$dash_hash" = "changeme" ]; then
        echo -e "${RED}❌ Refusing placeholder DASHBOARD_PASSWORD_HASH in $env_file (still empty or changeme).${NC}" >&2
        failed=1
    fi
    return "$failed"
}

# A host name (letters, digits, dots and dashes) or a bracketed IPv6 address.
valid_host() {
    printf '%s' "$1" | grep -Eq '^([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$|^\[[0-9A-Fa-f:.]+\]$'
}

# The backend runs as an unprivileged user (PUID, default 1002, in
# backend/entrypoint.sh) that is not the file's owner, and under rootless
# Docker not even a host user, so the read-only mount is readable to it only
# through the "other" read bit. The file holds operational settings, never a
# secret (backend/src/config/relayhall.ts), so it is made readable to all.
ensure_config_readable() {
    [ -f relayhall.config.json ] || return 0
    if chmod a+r relayhall.config.json; then
        echo -e "${GREEN}✅ relayhall.config.json is readable by the backend${NC}"
    else
        echo -e "${RED}❌ Could not make relayhall.config.json readable by the backend${NC}"
        return 1
    fi
}

# ---------------------------------------------------------------------------
# sudo ./setup.sh --with-knowledge-exporter [--service <id>]
#
# Without --service (owner ruling E543): when exactly one published,
# registered Service has the slug of the built-in default knowledge connector
# (relaybrain), setup shows its name, endpoint and pinned fingerprint and asks
# y/N before anything is written; two such Services, or none, are refused.
#
# The core root act of a knowledge source's install (the D1 container-profile
# design, choice C10, owner ruling E500), run AFTER the source is registered
# on Settings > Services. It writes the lifecycle exporter's root-owned files
# and nothing of the source's:
#
#   1. reads PUID:PGID from the RUNNING relayhall-backend container's main
#      process (never assumed), and computes the Service's state digest from
#      its current descriptor and knowledge owner-plane fields via
#      scripts/lifecycle-state-digest.py;
#   2. creates the named volume relayhall-lifecycle, its root owned PUID:PGID
#      mode 0700, and seeds generation.json ({"generation":0,"lastIat":0},
#      mode 0600) exactly once, for a NEW Service identity, never on a re-run;
#   3. generates the dedicated Ed25519 lifecycle key and writes the exporter
#      configuration (sourceId, acceptedServiceStates, issuer, kid, the
#      account and project selection, explicit by default, outputPath and
#      generationPath), each root:PGID mode 0640, in a root-owned 0755
#      directory outside the board's data;
#   4. writes the compose override docker-compose.knowledge-exporter.yml
#      (RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG, the read-only configuration bind
#      mount and the volume) and names it in COMPOSE_FILE in .env, then reads
#      the result back through Compose.
#
# The key is never printed. A re-run for the same Service keeps the key, the
# configuration and the volume exactly as they are; a second Service is
# refused (the core runs one exporter). Restart the core once afterwards.
# ---------------------------------------------------------------------------
# The root-owned directory the exporter files live in, outside the board data.
EXPORTER_ROOT=${RELAYHALL_KNOWLEDGE_EXPORTER_ROOT:-/etc/relayhall/knowledge-exporter}
EXPORTER_OVERRIDE=docker-compose.knowledge-exporter.yml
EXPORTER_VOLUME=relayhall-lifecycle
# Paths INSIDE the backend container.
EXPORTER_CONFIG_DIR_IN=/etc/relayhall-knowledge-exporter
EXPORTER_STATE_DIR_IN=/var/lib/relayhall-lifecycle

exporter_refuse() {
    echo -e "${RED}❌ $1${NC}" >&2
    exit 1
}

valid_uuid() {
    printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
}

# A comma-separated list of UUIDs as a JSON array (empty input: []).
uuid_list_json() {
    local raw=$1 item out='' first=1
    raw=$(printf '%s' "$raw" | tr -d '[:space:]')
    [ -z "$raw" ] && { printf '[]'; return 0; }
    for item in $(printf '%s' "$raw" | tr ',' ' '); do
        valid_uuid "$item" || return 1
        item=$(printf '%s' "$item" | tr 'A-F' 'a-f')
        case ",$out," in *"\"$item\""*) return 1 ;; esac
        if [ "$first" = 1 ]; then out="\"$item\""; first=0; else out="$out,\"$item\""; fi
    done
    printf '[%s]' "$out"
}

# A string as a JSON string (setup accepts printable ASCII only here).
json_string() {
    printf '%s' "$1" | grep -Eq '^[[:print:]]+$' || return 1
    printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"
}

# The directories `mkdir -p PATH` would create, outermost first (none when it exists).
missing_directories() {
    local path=$1 out=
    while [ ! -e "$path" ]; do
        out="$path${out:+ $out}"
        path=$(dirname "$path")
    done
    printf '%s' "$out"
}

# The slug of the built-in default knowledge connector (owner ruling E543).
DEFAULT_KNOWLEDGE_SLUG=relaybrain

# Rows of SQL read from the relayhall-db service, one per line ('|' between fields).
db_rows() {
    docker compose exec -T relayhall-db sh -eu -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA -v ON_ERROR_STOP=1' 2>/dev/null
}

# --service left out: the one published, registered Service with the default
# connector's slug, after a person said y to its name, endpoint and fingerprint.
resolve_default_knowledge_service() {
    local rows count id endpoint fingerprint name answer
    rows=$(printf "SELECT s.id, coalesce(s.knowledge_query_endpoint, ''), coalesce(s.knowledge_endpoint_certificate_sha256, r.certificate_sha256), s.name FROM services s JOIN knowledge_source_registrations r ON r.service_id = s.id WHERE s.slug = '%s' AND s.status = 'published' AND s.retired_at IS NULL LIMIT 2;\n" "$DEFAULT_KNOWLEDGE_SLUG" \
        | db_rows) || exporter_refuse "Could not read the registered knowledge sources from relayhall-db: start the stack, or pass --service <id>."
    count=$(printf '%s\n' "$rows" | grep -c . || true)
    if [ "$count" = 0 ]; then
        exporter_refuse "No registered '$DEFAULT_KNOWLEDGE_SLUG' Service yet. See ./setup.sh --with-default-knowledge, then step 2: relaybrain install register and relayhall knowledge source register. Nothing was changed."
    fi
    [ "$count" = 1 ] || exporter_refuse "More than one registered '$DEFAULT_KNOWLEDGE_SLUG' Service: pass --service <id>. Nothing was changed."
    id=${rows%%|*}; rows=${rows#*|}
    endpoint=${rows%%|*}; rows=${rows#*|}
    fingerprint=${rows%%|*}; name=${rows#*|}
    valid_uuid "$id" || exporter_refuse "Could not read the default knowledge connector's Service id. Pass --service <id>. Nothing was changed."
    echo "   The default knowledge connector '$DEFAULT_KNOWLEDGE_SLUG' is registered:"
    echo "     Service:     $name ($id)"
    echo "     Endpoint:    $endpoint"
    echo "     Fingerprint: $fingerprint (pinned at registration)"
    echo "   This decides where account and project data is exported."
    read -p "   Set up the exporter for this Service? [y/N]: " answer || answer=
    case "$answer" in
        y|Y) ;;
        *) exporter_refuse "Not confirmed. Nothing was changed." ;;
    esac
    echo -e "${GREEN}   Using default knowledge connector '$DEFAULT_KNOWLEDGE_SLUG' (service $id)${NC}"
    EXPORTER_SERVICE=$id
}

setup_knowledge_exporter() {
    local service=$1 status container proc puid pgid digest_script state_row state_tmp state_digest issuer version actor accounts projects
    local account_mode project_mode account_ids project_ids dir config key kid image rendered rerun=0

    [ "$(id -u)" = 0 ] || exporter_refuse "This mode writes root-owned files: run it as root (sudo ./setup.sh --with-knowledge-exporter [--service <id>])."
    [ -f .env ] || exporter_refuse "No .env here: run this from the RelayHall directory of an installed stack."
    [ -f docker-compose.yml ] || exporter_refuse "No docker-compose.yml here: run this from the RelayHall directory."
    digest_script="$(cd "$(dirname "$0")" && pwd)/scripts/lifecycle-state-digest.py"
    [ -f "$digest_script" ] || exporter_refuse "Missing $digest_script: keep scripts/lifecycle-state-digest.py beside setup.sh."
    command -v python3 >/dev/null 2>&1 || exporter_refuse "python3 is required to compute the Service state digest."
    if [ -z "$service" ]; then
        resolve_default_knowledge_service
        service=$EXPORTER_SERVICE
    fi
    echo -e "${BLUE}Knowledge lifecycle exporter for Service $service${NC}"
    valid_uuid "$service" || exporter_refuse "--service needs the Service id (a UUID) the Services page shows for the registered source."
    service=$(printf '%s' "$service" | tr 'A-F' 'a-f')

    # 1. PUID:PGID of the running backend's main process, never assumed.
    container=$(docker compose ps -q relayhall-backend 2>/dev/null | head -n 1) || container=
    [ -n "$container" ] || exporter_refuse "relayhall-backend is not running: start the stack first (docker compose up -d --wait)."
    # `docker compose exec -T` keeps stdin attached: feed it /dev/null so it never
    # drains answers piped in for the `read -p` prompts below (E1126 #479).
    status=$(docker compose exec -T relayhall-backend cat /proc/1/status </dev/null 2>/dev/null) \
        || exporter_refuse "Could not read the backend's main process from its container."
    puid=$(printf '%s\n' "$status" | awk '$1 == "Uid:" { print $2; exit }')
    pgid=$(printf '%s\n' "$status" | awk '$1 == "Gid:" { print $2; exit }')
    case "$puid:$pgid" in
        *[!0-9:]*|:*|*:) exporter_refuse "Could not read the backend's uid and gid." ;;
    esac
    [ "$puid" != 0 ] && [ "$pgid" != 0 ] || exporter_refuse "The backend's main process runs as root; the exporter needs its unprivileged PUID:PGID."
    echo -e "${GREEN}   ✅ The backend runs as $puid:$pgid${NC}"

    # The Service's current descriptor and knowledge owner-plane fields, whose
    # canonical state digest the exporter pins (and the registration's existence).
    # The id is a validated UUID, so it is safe as a literal; the SQL goes in on stdin.
    state_row=$(printf "SELECT json_build_object('descriptor', v.descriptor, 'ownerPlane', json_build_object('knowledgeQueryEndpoint', s.knowledge_query_endpoint, 'knowledgeGetEndpoint', s.knowledge_get_endpoint, 'knowledgeWriteEndpoint', s.knowledge_write_endpoint, 'knowledgeCoreCredentialRef', s.knowledge_core_credential_ref, 'knowledgeClaimsMode', s.knowledge_claims_mode, 'knowledgeSubjectMode', s.knowledge_subject_mode, 'knowledgeRelevantGroups', s.knowledge_relevant_groups, 'knowledgeAllowedNetworks', s.knowledge_allowed_networks))::text FROM services s JOIN knowledge_source_registrations r ON r.service_id = s.id JOIN service_descriptor_versions v ON v.service_id = s.id AND v.version = s.current_descriptor_version WHERE s.id = '%s' AND s.status = 'published' AND s.retired_at IS NULL AND v.retired_at IS NULL;\n" "$service" \
        | docker compose exec -T relayhall-db sh -eu -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA -v ON_ERROR_STOP=1' 2>/dev/null) || state_row=
    [ -n "$(printf '%s' "$state_row" | tr -d '[:space:]')" ] || exporter_refuse "Service $service is not a published, registered knowledge source on this board. Register it on Settings > Services first."
    state_tmp=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/relayhall-exporter-state.XXXXXX") \
        || exporter_refuse "Could not create a temporary directory to compute the Service state digest."
    if ! python3 - "$state_row" "$state_tmp/descriptor.json" "$state_tmp/owner-plane.json" <<'PYSTATE' 2>/dev/null
import json, pathlib, sys
payload = json.loads(sys.argv[1])
if not isinstance(payload, dict) or not isinstance(payload.get("descriptor"), dict) or not isinstance(payload.get("ownerPlane"), dict):
    raise SystemExit(1)
pathlib.Path(sys.argv[2]).write_text(json.dumps(payload["descriptor"]), encoding="utf-8")
pathlib.Path(sys.argv[3]).write_text(json.dumps(payload["ownerPlane"]), encoding="utf-8")
PYSTATE
    then
        rm -rf "$state_tmp"
        exporter_refuse "Service $service is not a published, registered knowledge source on this board. Register it on Settings > Services first."
    fi
    state_digest=$(python3 "$digest_script" --service-id "$service" --descriptor "$state_tmp/descriptor.json" --owner-plane "$state_tmp/owner-plane.json" 2>/dev/null | tr -d '[:space:]') || state_digest=
    rm -rf "$state_tmp"
    printf '%s' "$state_digest" | grep -Eq '^sha256:[0-9a-f]{64}$' \
        || exporter_refuse "Could not compute a valid state digest for Service $service; verify its descriptor and owner-plane configuration."
    echo -e "${GREEN}   ✅ Service $service is registered (state $state_digest)${NC}"

    dir="$EXPORTER_ROOT/$service"
    config="$dir/config.json"
    key="$dir/lifecycle-key.pem"
    if [ -d "$EXPORTER_ROOT" ]; then
        for other in "$EXPORTER_ROOT"/*; do
            [ -e "$other" ] || continue
            [ "$other" = "$dir" ] && continue
            exporter_refuse "The exporter is already set up for Service $(basename "$other"); the core runs one exporter. Nothing was changed."
        done
    fi
    [ -f "$config" ] && rerun=1

    if [ "$rerun" = 1 ]; then
        echo -e "${GREEN}   ✅ Already set up for this Service: the key, the configuration and the volume are kept unchanged${NC}"
    else
        # 2. Prompts. Explicit selection is the default; only a deployment
        # owner may opt into all-human or all-projects.
        read -p "   Issuer (the 'issuer' of the source's return bundle): " issuer || issuer=
        case "$issuer" in https://*|http://*) ;; *) exporter_refuse "The issuer must be the absolute URL the return bundle names." ;; esac
        json_string "$issuer" >/dev/null || exporter_refuse "The issuer must be printable text."
        read -p "   Source configuration version (the value the source's installer pins): " version || version=
        [ -n "$version" ] && [ "${#version}" -le 256 ] && json_string "$version" >/dev/null \
            || exporter_refuse "The source configuration version must be 1 to 256 printable characters."
        read -p "   Actor reference [relayhall-knowledge-exporter]: " actor || actor=
        actor=${actor:-relayhall-knowledge-exporter}
        [ "${#actor}" -le 256 ] && json_string "$actor" >/dev/null || exporter_refuse "The actor reference must be 1 to 256 printable characters."
        echo "   Accounts to export: their ids, separated by commas, or all-human (only a deployment owner"
        read -p "   may choose all-human) [none]: " accounts || accounts=
        if [ "$accounts" = all-human ]; then account_mode=all-human; account_ids='[]'
        else account_mode=explicit; account_ids=$(uuid_list_json "$accounts") || exporter_refuse "Account ids must be distinct UUIDs separated by commas."; fi
        echo "   Projects to export: their ids, separated by commas, or all-projects (only a deployment owner"
        read -p "   may choose all-projects) [none]: " projects || projects=
        if [ "$projects" = all-projects ]; then project_mode=all-projects; project_ids='[]'
        else project_mode=explicit; project_ids=$(uuid_list_json "$projects") || exporter_refuse "Project ids must be distinct UUIDs separated by commas."; fi

        # 3. The key and the configuration, root:PGID 0640, in root-owned 0755
        # directories. Only the directories this act CREATES are given root
        # ownership and mode 0755; an existing directory (a parent the operator
        # chose with RELAYHALL_KNOWLEDGE_EXPORTER_ROOT, say) keeps its owner and
        # mode. The configuration is written under a temporary name and takes
        # its real name only after the volume is seeded (step 4): config.json
        # is what marks the act done, so a failure before it leaves a re-run open.
        created=$(missing_directories "$dir")
        mkdir -p "$dir"
        for made in $created; do
            chown root:root "$made"
            chmod 0755 "$made"
        done
        if [ -n "$(find "$dir" -maxdepth 0 -perm /022 2>/dev/null)" ]; then
            exporter_refuse "$dir is writable by its group or by others; the exporter reads its key from there. Fix its mode (0755, owned by root) and run this again."
        fi
        ( umask 077; openssl genpkey -algorithm ed25519 -out "$key" 2>/dev/null ) || exporter_refuse "OpenSSL could not generate the Ed25519 key (OpenSSL 1.1.1 or newer)."
        chown "root:$pgid" "$key" && chmod 0640 "$key"
        kid="lifecycle-$(date -u +%Y%m%d)"
        ( umask 077; cat > "$config.pending" <<JSON
{
  "enabled": true,
  "sourceId": "$service",
  "sourceConfigVersion": $(json_string "$version"),
  "acceptedServiceStates": ["$state_digest"],
  "issuer": $(json_string "$issuer"),
  "actorRef": $(json_string "$actor"),
  "accountSelection": "$account_mode",
  "projectSelection": "$project_mode",
  "accountIds": $account_ids,
  "projectIds": $project_ids,
  "projectGrants": [],
  "personalConsents": [],
  "keyRef": "file:$EXPORTER_CONFIG_DIR_IN/lifecycle-key.pem",
  "kid": "$kid",
  "outputPath": "$EXPORTER_STATE_DIR_IN/snapshot.jwt",
  "generationPath": "$EXPORTER_STATE_DIR_IN/generation.json"
}
JSON
        )
        chown "root:$pgid" "$config.pending" && chmod 0640 "$config.pending"

        # 4. The volume, seeded exactly once for this new identity: LAST, so
        # nothing before it can leave a seeded volume behind without its key.
        docker volume create "$EXPORTER_VOLUME" >/dev/null || exporter_refuse "Could not create the volume $EXPORTER_VOLUME."
        image=$(docker inspect --format '{{.Image}}' "$container" 2>/dev/null) || image=
        [ -n "$image" ] || exporter_refuse "Could not read the backend's image to seed the volume."
        if ! docker run --rm --user 0:0 --network none --entrypoint sh -v "$EXPORTER_VOLUME:/v" "$image" -eu -c '
            if [ -e /v/generation.json ] || [ -e /v/snapshot.jwt ]; then exit 3; fi
            chown "$1:$2" /v && chmod 0700 /v
            umask 077
            printf "%s" "{\"generation\":0,\"lastIat\":0}" > /v/generation.json
            chown "$1:$2" /v/generation.json && chmod 0600 /v/generation.json' sh "$puid" "$pgid"; then
            rm -f "$config.pending" "$key"
            exporter_refuse "The volume $EXPORTER_VOLUME already holds a generation for an earlier identity, or could not be seeded. It was left as it is, and the key and configuration this run wrote were removed: restore that identity's state, or remove the volume deliberately, then run this again."
        fi
        mv -f "$config.pending" "$config"
        echo -e "${GREEN}   ✅ Volume $EXPORTER_VOLUME: owned $puid:$pgid, mode 0700, generation seeded${NC}"
        echo -e "${GREEN}   ✅ Key and configuration written under $dir (root:$pgid, 0640; the key is not printed)${NC}"
    fi

    # 5. The compose override and COMPOSE_FILE.
    cat > "$EXPORTER_OVERRIDE" <<YAML
# Written by setup.sh --with-knowledge-exporter --service $service. Do not edit:
# run setup.sh again instead. The lifecycle exporter's configuration (read-only)
# and its snapshot volume, which the knowledge source mounts read-only.
services:
  relayhall-backend:
    environment:
      RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG: $EXPORTER_CONFIG_DIR_IN/config.json
    volumes:
      - $dir:$EXPORTER_CONFIG_DIR_IN:ro
      - $EXPORTER_VOLUME:$EXPORTER_STATE_DIR_IN:rw
volumes:
  $EXPORTER_VOLUME:
    name: $EXPORTER_VOLUME
    external: true
YAML
    chmod 0644 "$EXPORTER_OVERRIDE"
    local current files
    current=$(env_file_value .env COMPOSE_FILE) || current=
    if [ -z "$current" ]; then
        files=docker-compose.yml
        [ -f docker-compose.override.yml ] && files="$files:docker-compose.override.yml"
        files="$files:$EXPORTER_OVERRIDE"
        printf 'COMPOSE_FILE=%s\n' "$files" >> .env
    else
        case ":$current:" in
            *":$EXPORTER_OVERRIDE:"*) ;;
            *) sed -i.bak "s|^COMPOSE_FILE=.*|COMPOSE_FILE=$current:$EXPORTER_OVERRIDE|" .env && rm -f .env.bak ;;
        esac
    fi

    # Read the result back through Compose: what the backend would receive.
    rendered=$(docker compose config --format json relayhall-backend 2>/dev/null) \
        || exporter_refuse "'docker compose config' failed with $EXPORTER_OVERRIDE; fix the Compose configuration and run this again."
    rendered_has "$rendered" RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG \
        || exporter_refuse "Compose does not pass RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG to the backend (is COMPOSE_FILE set elsewhere?)."
    printf '%s\n' "$rendered" | grep -q "\"$EXPORTER_STATE_DIR_IN\"" \
        || exporter_refuse "Compose does not mount $EXPORTER_VOLUME into the backend."
    echo -e "${GREEN}   ✅ $EXPORTER_OVERRIDE is in COMPOSE_FILE; Compose passes the exporter to the backend${NC}"
    echo ""
    echo "Restart the core once so it reads the new configuration:"
    echo -e "   ${PURPLE}docker compose up -d --wait relayhall-backend${NC}"
    echo "Then download the return bundle again on Settings > Services: it now carries the lifecycle key."
}

# ---------------------------------------------------------------------------
# ./setup.sh --with-default-knowledge (owner ruling E543)
#
# Read-only. Checks this host for the built-in default knowledge connector,
# RelayBrain on its Solo-Compose profile, and prints its six set-up steps,
# with the Service id once it is registered. It writes nothing, needs no root
# and skips nothing: both clock soaks and the fingerprint confirmation with a
# step-up stay the operator's and the administrator's. Exit 1 when a check
# fails (the steps are still printed). The host checks are the RelayBrain
# installer's own refusals (root, systemd, rootful Docker without
# userns-remap), so a host it would refuse does not print all [OK] here
# (clean-install rehearsal, 5 Dec 2026, gap G6).
# ---------------------------------------------------------------------------
default_knowledge_check() {
    local failed=0 ntp security os systemd_state id='' rows credentials
    echo -e "${BLUE}Default knowledge connector: RelayBrain (slug: $DEFAULT_KNOWLEDGE_SLUG, profile solo-compose)${NC}"
    echo "Host checks:"
    if [ -f .env ]; then echo "   [OK]   .env is present"; else echo "   [FAIL] No .env here: run ./setup.sh first"; failed=1; fi
    if [ -f "$KEYS_FILE" ]; then echo "   [OK]   $KEYS_FILE is present"; else echo "   [FAIL] No $KEYS_FILE here: run ./setup.sh first"; failed=1; fi
    if env_file_value "$KEYS_FILE" RELAYHALL_KNOWLEDGE_ASSERTION_KEYS >/dev/null || env_file_value .env RELAYHALL_KNOWLEDGE_ASSERTION_KEYS >/dev/null; then
        echo "   [OK]   RELAYHALL_KNOWLEDGE_ASSERTION_KEYS is set"
    else
        echo "   [FAIL] RELAYHALL_KNOWLEDGE_ASSERTION_KEYS is not set: run ./setup.sh to provision the key sets"; failed=1
    fi
    if security=$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null); then
        case "$security" in
            *userns*) echo "   [FAIL] Docker runs with userns-remap, which the Solo-Compose profile does not support"; failed=1 ;;
            *) echo "   [OK]   Docker runs without userns-remap" ;;
        esac
        case "$security" in
            *rootless*) echo "   [FAIL] Docker runs rootless, which the Solo-Compose profile does not support: it needs the rootful system daemon"; failed=1 ;;
            *) echo "   [OK]   Docker is not rootless" ;;
        esac
        os=$(docker info --format '{{.OperatingSystem}}' 2>/dev/null) || os=
        case "$os" in
            *"Docker Desktop"*) echo "   [FAIL] This is Docker Desktop, which the Solo-Compose profile does not support: it needs rootful Docker Engine on Linux"; failed=1 ;;
        esac
    else
        echo "   [FAIL] Docker is not reachable here"; failed=1
    fi
    systemd_state=$(systemctl is-system-running 2>/dev/null) || true
    case "$systemd_state" in
        running|degraded|starting|initializing|maintenance) echo "   [OK]   systemd runs this host (the installer adds the relaybrain-clockd service)" ;;
        *) echo "   [FAIL] systemd does not run this host: the installer adds the relaybrain-clockd systemd service"; failed=1 ;;
    esac
    if [ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null; then
        echo "   [OK]   Root is available (every relaybrain install step runs as root)"
    else
        echo "   [WARN] This user is not root and has no passwordless sudo: every relaybrain install step runs as root (sudo)"
    fi
    if ntp=$(timedatectl show -p NTPSynchronized --value 2>/dev/null) && [ -n "$ntp" ]; then
        if [ "$ntp" = yes ]; then echo "   [OK]   The clock is synchronised (timedatectl)"; else echo "   [FAIL] The clock is not synchronised (timedatectl NTPSynchronized=$ntp)"; failed=1; fi
    elif ntp=$(chronyc tracking 2>/dev/null); then
        if printf '%s\n' "$ntp" | grep -Eq '^Leap status[[:space:]]*:[[:space:]]*Normal'; then echo "   [OK]   The clock is synchronised (chronyc)"; else echo "   [FAIL] The clock is not synchronised (chronyc tracking)"; failed=1; fi
    else
        echo "   [WARN] Neither timedatectl nor chronyc answers here, so time discipline was not checked; the clock soak still measures it"
    fi
    if command -v relaybrain >/dev/null 2>&1; then echo "   [OK]   The relaybrain CLI is on PATH"; else echo "   [WARN] The relaybrain CLI is not on PATH: install it from the RelayBrain source tree into a root-owned virtualenv (README.md, Knowledge search: the default connector)"; fi
    if [ -n "$(docker compose ps -q relayhall-db 2>/dev/null | head -n 1)" ]; then
        rows=$(printf "SELECT s.id FROM services s WHERE s.slug = '%s' AND s.retired_at IS NULL AND s.status <> 'retired' LIMIT 1;\n" "$DEFAULT_KNOWLEDGE_SLUG" | db_rows) || rows=
        id=$(printf '%s' "$rows" | tr -d '[:space:]')
        valid_uuid "$id" || id=
        if [ -n "$id" ]; then echo "   [OK]   A Service with the slug $DEFAULT_KNOWLEDGE_SLUG exists: $id"; else echo "   [OK]   No Service with the slug $DEFAULT_KNOWLEDGE_SLUG yet"; fi
    else
        echo "   [WARN] relayhall-db is not running, so the registration was not read"
    fi
    if [ -z "$id" ] && credentials=$(env_file_value .env RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS) \
        && printf '%s' "$credentials" | grep -q "knowledge-source/$DEFAULT_KNOWLEDGE_SLUG"; then
        echo "   [WARN] An entry named knowledge-source/$DEFAULT_KNOWLEDGE_SLUG is already in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS:"
        echo "          registration will refuse until it is removed. Place the bearer only after registration (step 3)."
    fi
    local sid=${id:-<service-id>}
    echo ""
    echo "Set-up steps (<estate> is the directory you choose at relaybrain install init):"
    echo "   1. Install RelayBrain and run the clock soak (on the RelayBrain host, as root):"
    echo -e "      ${PURPLE}sudo relaybrain install init --estate <estate> --profile solo-compose --source-dir <the RelayBrain source tree> --clock-probe <the clock_probe binary> --clock-probe-sha256 <its sha256> && sudo relaybrain install soak-clock --estate <estate>${NC}"
    echo "      The clock probe and its digest come with RelayBrain (its installer documentation). The clock soak takes"
    echo "      at least 20 minutes (about 68 with systemd-timesyncd defaults); the lifecycle soak in step 4 at least 20."
    echo "   2. Print the registration bundle and register it:"
    echo -e "      ${PURPLE}sudo relaybrain install register --estate <estate> (copy the JSON object it prints, without the header lines, into relaybrain-registration.json) && relayhall knowledge source register --bundle-file relaybrain-registration.json --slug relaybrain --allowed-network <the RelayBrain compose subnet: the installer default unless changed at install>. Warning: running register again makes a new channel bearer and a new gateway certificate, so a bearer already placed in the core stops working and the pinned fingerprint no longer matches.${NC}"
    echo "   3. Set up the lifecycle exporter and place the channel bearer (on this host, as root):"
    echo -e "      ${PURPLE}sudo ./setup.sh --with-knowledge-exporter --service $sid, then add the entry knowledge-source/relaybrain to RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS and restart the core once${NC}"
    echo "   4. Import the return bundle and run the lifecycle soak (confirm on the RelayBrain host):"
    echo -e "      ${PURPLE}relayhall knowledge-source-registrations return-bundle $sid --json > relaybrain-return.json && sudo relaybrain install apply-return --estate <estate> --bundle relaybrain-return.json && sudo relaybrain install soak-lifecycle --estate <estate>${NC}"
    echo "   5. Turn on search by meaning, then verify readiness (confirm on the RelayBrain host):"
    echo -e "      ${PURPLE}sudo relaybrain install embedder --estate <estate> --download && sudo relaybrain install verify --estate <estate> && relayhall knowledge-status $sid${NC}"
    echo "      Without the embedder step search stays keyword-only (retrieval status partial, embedder_disabled)."
    echo "   6. Grant read access:"
    echo -e "      ${PURPLE}Give knowledge-contents:read on this Service to the people or agents who should search it, on Administration → Access grants (/admin/access), or decide a filed grant.rows request on /approvals${NC}"
    echo ""
    echo "Nothing was changed. The clock soaks and the fingerprint confirmation are never skipped."
    return "$failed"
}

# ---------------------------------------------------------------------------
# sudo ./setup.sh --with-default-knowledge --install --estate <dir>
#      [--non-interactive] [--accept-measured-bounds] [--with-digester] [--dry-run] [--init-arg <arg>]
#
# Driven Solo-Compose host setup for the built-in default knowledge connector
# (card f7572d1d, owner ruling E820 C0(b)). Drives the RelayBrain installer's
# steps in strict order while stopping cleanly (exit 2) at every human or root
# gate:
#   (a) clock soak and lifecycle soak operator budget acceptance,
#   (b) format /2 bundle registration and certificate fingerprint step-up,
#   (c) manual placement of knowledge-source/relaybrain in
#       RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS and core restart (secrets/channel.secret
#       is never read, printed, defaulted or copied here),
#   (d) --with-knowledge-exporter y/N confirmation (N4),
#   (e) authenticated return-bundle export into <estate>/relaybrain-return.json.
# Re-running inspects <estate> and relayhall-db so completed steps are not
# repeated and register-bundle is never re-run once a bundle exists (N5).
# ---------------------------------------------------------------------------
DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN=${RELAYHALL_DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN:-relaybrain}
DEFAULT_KNOWLEDGE_CLI_BIN=${RELAYHALL_DEFAULT_KNOWLEDGE_CLI_BIN:-relayhall}
DEFAULT_KNOWLEDGE_GATE_EXIT=2

dk_install_refuse() {
    echo -e "${RED}❌ $1${NC}" >&2
    exit 1
}

# True when <estate>/install-state.json records a chosen document digester
# (`relaybrain install digester`, weight-free or pinned).
dk_estate_digester_configured() {
    python3 - "$1" <<'PYDIGESTER' 2>/dev/null
import json, os, stat, sys
path = os.path.join(sys.argv[1], "install-state.json")
try:
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode):
        raise SystemExit(1)
    with open(path, "r", encoding="utf-8") as fh:
        state = json.load(fh)
except (OSError, ValueError):
    raise SystemExit(1)
raise SystemExit(0 if isinstance(state, dict) and state.get("digester") else 1)
PYDIGESTER
}

# Quote a path/argument for printed shell commands only when it holds shell metacharacters.
dk_shell_quote() {
    case "$1" in
        ''|*[!A-Za-z0-9_./:@+-]*)
            printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
        *)
            printf '%s' "$1" ;;
    esac
}

dk_install_gate() {
    local gate_id=$1 title=$2 estate=$3 dry_run=$4 quoted_estate
    quoted_estate=$(dk_shell_quote "$estate")
    shift 4
    echo ""
    if [ "$dry_run" = 1 ]; then
        echo -e "${YELLOW}[DRY-RUN] [GATE:$gate_id] Action required: $title${NC}"
    else
        echo -e "${YELLOW}[GATE:$gate_id] Action required: $title${NC}"
    fi
    while [ "$#" -gt 0 ]; do
        echo "   $1"
        shift
    done
    echo ""
    echo "   Resume once this step is complete:"
    echo -e "      ${PURPLE}sudo ./setup.sh --with-default-knowledge --install --estate $quoted_estate${NC}"
    echo "   (Exit $DEFAULT_KNOWLEDGE_GATE_EXIT: paused cleanly at human gate '$gate_id'; nothing unsafe was skipped.)"
    exit "$DEFAULT_KNOWLEDGE_GATE_EXIT"
}

# Validate --estate: absolute path, printable ASCII, no '.'/'..' segments, no
# symlink on any existing prefix, and disjoint from the RelayHall directory.
dk_validate_estate_path() {
    python3 - "$1" "$2" <<'PYESTPATH'
import os, stat, sys

raw, stack_dir = sys.argv[1], os.path.realpath(sys.argv[2])
if not raw or not all(32 <= ord(c) <= 126 for c in raw):
    sys.stderr.write("estate path must be non-empty printable ASCII\n")
    raise SystemExit(1)
if not raw.startswith("/") or raw == "/":
    sys.stderr.write("estate path must be an absolute directory other than /\n")
    raise SystemExit(1)
trimmed = raw.rstrip("/")
parts = [p for p in trimmed.split("/") if p != ""]
if not parts or any(p in (".", "..") for p in parts) or "//" in trimmed:
    sys.stderr.write("estate path must not contain '.', '..' or empty segments\n")
    raise SystemExit(1)
cur = "/"
for part in parts:
    cur = os.path.join(cur, part)
    try:
        st = os.lstat(cur)
    except FileNotFoundError:
        break
    if stat.S_ISLNK(st.st_mode):
        sys.stderr.write(f"refused symbolic link on estate path: {cur}\n")
        raise SystemExit(1)
norm = "/" + "/".join(parts)
if norm == stack_dir or norm.startswith(stack_dir + "/") or stack_dir.startswith(norm + "/"):
    sys.stderr.write("estate directory must be outside the RelayHall stack directory\n")
    raise SystemExit(1)
print(norm)
PYESTPATH
}

# Inspect RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS on stdin without ever printing
# any secret or value. Prints one of: absent | valid | entry_invalid | malformed.
dk_credential_state() {
    python3 -c '
import json, re, sys, unicodedata

def norm_key(ref: str) -> str:
    s = "".join(c for c in unicodedata.normalize("NFKD", ref)
                if unicodedata.category(c) not in ("Mn", "Mc", "Me", "Cf")).lower()
    s = re.sub(r"[\s._:\-]+", "-", s)
    s = re.sub(r"/+", "/", s)
    return "/".join(seg.strip("-") for seg in s.split("/")).strip("/")

target = sys.argv[1]
target_key = norm_key(target)
raw = sys.stdin.read().strip()
if len(raw) >= 2 and ((raw[0] == "\x27" and raw[-1] == "\x27") or (raw[0] == "\"" and raw[-1] == "\"")):
    raw = raw[1:-1].strip()
if not raw:
    print("absent")
    raise SystemExit(0)
try:
    parsed = json.loads(raw)
except Exception:
    print("malformed")
    raise SystemExit(0)
if not isinstance(parsed, dict):
    print("malformed")
    raise SystemExit(0)
exact = parsed.get(target)
if isinstance(exact, dict):
    bearer = exact.get("bearer")
    cert = exact.get("certificate")
    pkey = exact.get("privateKey")
    if (isinstance(bearer, str) and len(bearer) > 0) or (
        isinstance(cert, str) and len(cert) > 0 and isinstance(pkey, str) and len(pkey) > 0
    ):
        print("valid")
        raise SystemExit(0)
    print("entry_invalid")
    raise SystemExit(0)
if any(isinstance(k, str) and norm_key(k) == target_key for k in parsed.keys()):
    print("entry_invalid")
    raise SystemExit(0)
print("absent")
' "$1"
}

# Same credential check over `docker compose config --format json relayhall-backend`.
dk_rendered_credential_state() {
    python3 -c '
import json, sys

raw = sys.stdin.read()
if not raw.strip():
    raise SystemExit(0)
try:
    doc = json.loads(raw)
    env = ((doc.get("services") or {}).get(sys.argv[1]) or {}).get("environment") or {}
    val = env.get("RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS")
    if isinstance(val, str):
        sys.stdout.write(val)
except Exception:
    pass
' "$1" | dk_credential_state "$2"
}

# Read-only inspection of non-secret markers in <estate>. NEVER opens secrets/.
#
# Invariants (round-1 review #546 B1, B2, B3, S1):
# - B3: When install-state.json exists, its `step` is authoritative for soak
#   acceptance; pre-prompt *-measurement.json files are NEVER treated as soak
#   acceptance (a declined soak leaves measurement files on disk while `step`
#   stays `initialized` or `returned`).
# - B1: Return-bundle validation matches Core buildReturnBundle
#   (KnowledgeSourceRegistration.ts:475-503) and RelayBrain validate_return_bundle
#   (installer.py:733-777): 8 exact RETURN_FIELDS and lifecycleKey: {kid, jwk}.
# - B2: Reads allowed_networks from install-state.json (or .allowed-networks.json)
#   so [GATE:register-step-up] always prints the exact core network CIDRs.
dk_inspect_estate() {
    python3 - "$1" "$2" "$3" <<'PYESTATE'
import ipaddress, json, os, re, stat, sys, uuid

root, expected_service, expected_fp = sys.argv[1], sys.argv[2], sys.argv[3]
HEX64 = re.compile(r"^[0-9a-f]{64}$")
KID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
X_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
RETURN_FIELDS = {
    "schema", "serviceId", "audience", "issuer",
    "certificateSha256", "credentialReference", "assertionKeys", "lifecycleKey",
}
RETURN_JWK_MEMBERS = {"kty", "crv", "x", "kid", "alg", "use"}
STEPS_ORDER = ("initialized", "clock-accepted", "registered", "returned", "lifecycle-accepted", "ready")

def reg_file(rel: str):
    if rel == "secrets" or rel.startswith("secrets/"):
        raise AssertionError("secrets directory must never be read")
    p = os.path.join(root, rel)
    try:
        st = os.lstat(p)
    except OSError:
        return None
    return p if stat.S_ISREG(st.st_mode) else None

def read_json_rel(rel: str):
    p = reg_file(rel)
    if not p:
        return None
    try:
        with open(p, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None

def valid_ed25519_jwk(jwk) -> bool:
    return (
        isinstance(jwk, dict)
        and set(jwk.keys()) <= RETURN_JWK_MEMBERS
        and jwk.get("kty") == "OKP"
        and jwk.get("crv") == "Ed25519"
        and isinstance(jwk.get("x"), str)
        and X_RE.fullmatch(jwk["x"]) is not None
    )

def clean_cidrs(raw_list):
    out = []
    if not isinstance(raw_list, list):
        return out
    for item in raw_list:
        if not isinstance(item, str):
            continue
        try:
            net = ipaddress.ip_network(item.strip(), strict=False)
            s = str(net)
            if s not in out:
                out.append(s)
        except ValueError:
            continue
    return out

if not os.path.isdir(root):
    for k in ("state_invalid", "initialized", "clock_accepted", "bundle_present", "return_applied",
              "return_file_present", "lifecycle_accepted", "verified"):
        print(f"{k}=0")
    for k in ("bundle_path", "bundle_sha256", "bundle_endpoint", "allowed_networks", "return_file_path", "return_file_state"):
        print(f"{k}=")
    raise SystemExit(0)

has_state_file = reg_file("install-state.json") is not None
state = read_json_rel("install-state.json")
state_invalid = 0
step_idx = -1
if has_state_file:
    if (isinstance(state, dict)
            and state.get("schema_version") == 1
            and state.get("step") in STEPS_ORDER):
        step_idx = STEPS_ORDER.index(state["step"])
    else:
        state_invalid = 1

api_cfg = read_json_rel("config/api.json")
api_bounds = ((api_cfg.get("clock") or {}).get("bounds") if isinstance(api_cfg, dict) and isinstance(api_cfg.get("clock"), dict) else None)
lc_cfg = read_json_rel("config/lifecycle.json")
lc_admission = (lc_cfg.get("admission") if isinstance(lc_cfg, dict) and isinstance(lc_cfg.get("admission"), dict) else {})

if has_state_file:
    # Authoritative RelayBrain install-state.json step (never *-measurement.json).
    initialized = 1 if step_idx >= 0 else 0
    clock_accepted = 1 if step_idx >= 1 else 0
    return_applied = 1 if (step_idx >= 3 or reg_file(".return-bundle-applied") is not None) else 0
    lifecycle_accepted = 1 if step_idx >= 4 else 0
    verified = 1 if (step_idx >= 5 or reg_file(".verify-passed") is not None) else 0
else:
    initialized = 1 if reg_file("docker-compose.relaybrain.yml") is not None else 0
    clock_accepted = 1 if (isinstance(api_bounds, dict) and len(api_bounds) > 0) else 0
    return_applied = 1 if (
        reg_file(".return-bundle-applied") is not None
        or reg_file("genesis-manifest.json") is not None
        or (isinstance(lc_cfg, dict) and bool(lc_cfg.get("issuer") or lc_cfg.get("expectedServiceRevision")))
    ) else 0
    lifecycle_accepted = 1 if (isinstance(lc_admission, dict) and lc_admission.get("minimum_lifetime") is not None) else 0
    verified = 1 if reg_file(".verify-passed") is not None else 0

bundle_present = 0
bundle_path = ""
bundle_sha256 = ""
bundle_endpoint = ""
for cand in ("relaybrain-registration.json", "registration-bundle.json"):
    p = reg_file(cand)
    if not p:
        continue
    doc = read_json_rel(cand)
    if (isinstance(doc, dict)
            and doc.get("schema") == "rh.knowledge-source.registration/2"
            and isinstance(doc.get("certificatePem"), str) and doc["certificatePem"].strip()
            and isinstance(doc.get("certificateSha256"), str)
            and HEX64.match(doc["certificateSha256"].lower())):
        bundle_present = 1
        bundle_path = p
        bundle_sha256 = doc["certificateSha256"].lower()
        bundle_endpoint = str(doc.get("endpoint") or "")
        break

if not bundle_present and step_idx >= 2 and isinstance(state, dict):
    sha = str(state.get("certificate_sha256") or "").lower()
    if HEX64.match(sha):
        bundle_present = 1
        bundle_sha256 = sha

allowed_cidrs = []
if isinstance(state, dict):
    allowed_cidrs = clean_cidrs(state.get("allowed_networks"))
if not allowed_cidrs:
    saved_allowed = read_json_rel(".allowed-networks.json")
    allowed_cidrs = clean_cidrs(saved_allowed)

def classify_return_bundle(doc):
    if not isinstance(doc, dict) or doc.get("schema") != "rh.knowledge-source.return/1":
        return "invalid"
    if set(doc.keys()) != RETURN_FIELDS:
        return "invalid"
    try:
        sid = str(uuid.UUID(str(doc.get("serviceId"))))
    except Exception:
        return "invalid"
    if doc.get("serviceId") != sid or doc.get("audience") != sid:
        return "invalid"
    if expected_service and sid.lower() != expected_service.lower():
        return "wrong_service"
    issuer = doc.get("issuer")
    if not isinstance(issuer, str) or not (0 < len(issuer) <= 256) or any(c.isspace() for c in issuer):
        return "invalid"
    cert_sha = str(doc.get("certificateSha256") or "").lower()
    if not HEX64.match(cert_sha):
        return "invalid"
    if expected_fp and cert_sha != expected_fp.lower():
        return "wrong_certificate"
    cred_ref = doc.get("credentialReference")
    if cred_ref is not None and not (isinstance(cred_ref, str) and cred_ref.startswith("knowledge-source/") and len(cred_ref) > len("knowledge-source/")):
        return "invalid"
    ak = doc.get("assertionKeys")
    if not isinstance(ak, dict) or set(ak.keys()) != {"keys"} or not isinstance(ak.get("keys"), list):
        return "invalid"
    if len(ak["keys"]) == 0:
        return "missing_assertion_keys"
    if len(ak["keys"]) > 32:
        return "invalid"
    seen_kids = set()
    for jwk in ak["keys"]:
        kid = jwk.get("kid") if isinstance(jwk, dict) else None
        if not isinstance(kid, str) or not KID_RE.fullmatch(kid) or kid in seen_kids or not valid_ed25519_jwk(jwk):
            return "invalid"
        seen_kids.add(kid)
    lk = doc.get("lifecycleKey")
    if lk is None:
        return "missing_lifecycle_key"
    if not isinstance(lk, dict) or set(lk.keys()) != {"kid", "jwk"}:
        return "invalid"
    lk_kid = lk.get("kid")
    lk_jwk = lk.get("jwk")
    if not isinstance(lk_kid, str) or not KID_RE.fullmatch(lk_kid) or not valid_ed25519_jwk(lk_jwk):
        return "invalid"
    if lk_jwk.get("kid", lk_kid) != lk_kid:
        return "invalid"
    return "valid"

return_file_present = 0
return_file_path = ""
return_file_state = ""
for cand in ("relaybrain-return.json", "return-bundle.json"):
    p = reg_file(cand)
    if not p:
        continue
    return_file_present = 1
    return_file_path = p
    return_file_state = classify_return_bundle(read_json_rel(cand))
    break

def clean(v: str) -> str:
    return "".join(c for c in v if 32 <= ord(c) <= 126 and c not in "\r\n")

print(f"state_invalid={state_invalid}")
print(f"initialized={initialized}")
print(f"clock_accepted={clock_accepted}")
print(f"bundle_present={bundle_present}")
print(f"bundle_path={clean(bundle_path)}")
print(f"bundle_sha256={clean(bundle_sha256)}")
print(f"bundle_endpoint={clean(bundle_endpoint)}")
print(f"allowed_networks={clean(' '.join(allowed_cidrs))}")
print(f"return_applied={return_applied}")
print(f"return_file_present={return_file_present}")
print(f"return_file_path={clean(return_file_path)}")
print(f"return_file_state={clean(return_file_state)}")
print(f"lifecycle_accepted={lifecycle_accepted}")
print(f"verified={verified}")
PYESTATE
}

# Extract and validate ONLY public format /2 registration bundle fields from
# <estate>/registration-bundle.json or register-bundle stdout file (stripping header lines),
# echo non-bundle operator console lines (including allowedNetworks) to stderr/console,
# and emit key=value lines (safe for estate paths containing '|' or spaces).
dk_extract_registration_bundle() {
    python3 - "$1" "$2" <<'PYBUNDLE'
import ipaddress, json, os, re, stat, sys

root, stdout_file = sys.argv[1], sys.argv[2]
with open(stdout_file, "r", encoding="utf-8", errors="replace") as sf:
    stdout_text = sf.read()

BUNDLE_FIELDS_V2 = {
    "schema", "name", "slug", "description", "endpoint",
    "getEndpoint", "writeEndpoint", "descriptor", "certificateSha256", "certificatePem",
}
HEX64 = re.compile(r"^[0-9a-f]{64}$")

doc = None
bundle_span = None
existing = os.path.join(root, "registration-bundle.json")
try:
    st = os.lstat(existing)
    if stat.S_ISREG(st.st_mode):
        with open(existing, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
except Exception:
    doc = None

decoder = json.JSONDecoder()
idx = 0
while True:
    brace = stdout_text.find("{", idx)
    if brace < 0:
        break
    try:
        cand, end_idx = decoder.raw_decode(stdout_text, brace)
        if isinstance(cand, dict) and cand.get("schema") == "rh.knowledge-source.registration/2":
            bundle_span = (brace, end_idx)
            if doc is None:
                doc = cand
            break
    except Exception:
        pass
    idx = brace + 1

if not isinstance(doc, dict) or set(doc.keys()) != BUNDLE_FIELDS_V2:
    sys.stderr.write("installer output did not contain a valid rh.knowledge-source.registration/2 bundle object\n")
    raise SystemExit(1)
sha = str(doc.get("certificateSha256") or "").lower()
pem = str(doc.get("certificatePem") or "")
if doc.get("schema") != "rh.knowledge-source.registration/2" or not HEX64.match(sha) or "BEGIN CERTIFICATE" not in pem:
    sys.stderr.write("registration bundle failed format /2 certificate checks\n")
    raise SystemExit(1)

console_text = (
    (stdout_text[:bundle_span[0]] + stdout_text[bundle_span[1]:])
    if bundle_span is not None else stdout_text
)

allowed_cidrs = []
state_path = os.path.join(root, "install-state.json")
try:
    st = os.lstat(state_path)
    if stat.S_ISREG(st.st_mode):
        with open(state_path, "r", encoding="utf-8") as fh:
            st_doc = json.load(fh)
        if isinstance(st_doc, dict) and isinstance(st_doc.get("allowed_networks"), list):
            for item in st_doc["allowed_networks"]:
                if isinstance(item, str):
                    s = str(ipaddress.ip_network(item.strip(), strict=False))
                    if s not in allowed_cidrs:
                        allowed_cidrs.append(s)
except Exception:
    pass

if not allowed_cidrs:
    m = re.search(r"allowedNetworks:\s*(\[[^\r\n]+\])", console_text)
    if m:
        try:
            parsed_nets = json.loads(m.group(1))
            if isinstance(parsed_nets, list):
                for item in parsed_nets:
                    if isinstance(item, str):
                        s = str(ipaddress.ip_network(item.strip(), strict=False))
                        if s not in allowed_cidrs:
                            allowed_cidrs.append(s)
        except Exception:
            pass

if allowed_cidrs:
    an_tmp = os.path.join(root, ".allowed-networks.json.tmp")
    an_out = os.path.join(root, ".allowed-networks.json")
    with open(an_tmp, "w", encoding="utf-8") as fh:
        json.dump(allowed_cidrs, fh)
        fh.write("\n")
    os.chmod(an_tmp, 0o644)
    os.replace(an_tmp, an_out)

out_path = os.path.join(root, "relaybrain-registration.json")
try:
    st = os.lstat(out_path)
    if not stat.S_ISREG(st.st_mode):
        sys.stderr.write("refused non-regular relaybrain-registration.json\n")
        raise SystemExit(1)
except FileNotFoundError:
    pass
tmp_path = os.path.join(root, ".relaybrain-registration.json.tmp")
with open(tmp_path, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, indent=2, sort_keys=True)
    fh.write("\n")
os.chmod(tmp_path, 0o644)
os.replace(tmp_path, out_path)

def clean(v: str) -> str:
    return "".join(c for c in v if 32 <= ord(c) <= 126 and c not in "\r\n")

for raw_line in console_text.splitlines():
    stripped = clean(raw_line).strip()
    if stripped:
        print(f"console={stripped}")
print(f"bundle_path={clean(out_path)}")
print(f"bundle_sha256={clean(sha)}")
print(f"bundle_endpoint={clean(str(doc.get('endpoint') or ''))}")
print(f"allowed_networks={clean(' '.join(allowed_cidrs))}")
PYBUNDLE
}

default_knowledge_install() {
    local estate=$1 non_interactive=$2 dry_run=$3 accept_bounds=${4:-0} with_digester=${5:-0} validated_estate= quoted_estate=
    local security ntp rb_help register_subcmd apply_subcmd apply_flag
    local db_container backend_container rows row_count
    local service_id='' service_endpoint='' service_fp='' service_name='' service_registered='f' service_status='' service_grant='f' service_cred_ref=''
    local core_registered=0 cred_ref="knowledge-source/$DEFAULT_KNOWLEDGE_SLUG"
    local dotenv_cred keys_cred rendered compose_cred_state dotenv_cred_state keys_cred_state live_probe live_cred=0 live_lc=0
    local exporter_ready=0 current_compose
    local est_facts line k v
    local est_state_invalid=0 est_initialized=0 est_clock_accepted=0 est_bundle_present=0 est_bundle_path='' est_bundle_sha256='' est_bundle_endpoint='' est_allowed_networks=''
    local est_return_applied=0 est_return_file_present=0 est_return_file_path='' est_return_file_state=''
    local est_lifecycle_accepted=0 est_verified=0
    local reg_tmp reg_meta

    [ "$dry_run" = 1 ] || [ "$(id -u)" = 0 ] || dk_install_refuse "This mode runs root-owned installer and exporter steps: run it as root (sudo ./setup.sh --with-default-knowledge --install --estate <dir>)."
    command -v python3 >/dev/null 2>&1 || dk_install_refuse "python3 is required for --with-default-knowledge --install."

    if [ -z "$estate" ] && [ "$non_interactive" != 1 ] && [ "$dry_run" != 1 ]; then
        read -p "   RelayBrain estate directory (absolute path, required): " estate || estate=
    fi
    [ -n "$estate" ] || dk_install_refuse "--estate <dir> is required: pass the absolute directory for the RelayBrain estate (the core never assumes a default path)."
    validated_estate=$(dk_validate_estate_path "$estate" "$(pwd)") || dk_install_refuse "Invalid --estate path '$estate': pass an absolute non-symlink directory outside the RelayHall stack directory."
    estate=$validated_estate
    quoted_estate=$(dk_shell_quote "$estate")

    echo -e "${BLUE}Driven default knowledge connector set-up: RelayBrain (slug: $DEFAULT_KNOWLEDGE_SLUG, profile solo-compose, estate: $estate)${NC}"

    [ -f .env ] || dk_install_refuse "No .env here: run ./setup.sh first."
    [ -f docker-compose.yml ] || dk_install_refuse "No docker-compose.yml here: run this from the RelayHall directory."
    has_assertion_keys=0
    if { [ -f "$KEYS_FILE" ] && env_file_value "$KEYS_FILE" RELAYHALL_KNOWLEDGE_ASSERTION_KEYS >/dev/null; } || env_file_value .env RELAYHALL_KNOWLEDGE_ASSERTION_KEYS >/dev/null; then
        has_assertion_keys=1
    elif docker compose config --format json relayhall-backend 2>/dev/null | python3 -c '
import json, sys
try:
    cfg = json.load(sys.stdin)
except Exception:
    sys.exit(1)
env = ((cfg.get("services") or {}).get("relayhall-backend") or {}).get("environment") or {}
sys.exit(0 if str(env.get("RELAYHALL_KNOWLEDGE_ASSERTION_KEYS") or "").strip() else 1)
'; then
        has_assertion_keys=1
    fi
    if [ "$has_assertion_keys" != 1 ]; then
        if [ ! -f "$KEYS_FILE" ]; then
            dk_install_refuse "No $KEYS_FILE here: run ./setup.sh first."
        fi
        dk_install_refuse "RELAYHALL_KNOWLEDGE_ASSERTION_KEYS is not set: run ./setup.sh to provision the key sets."
    fi

    security=$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null) || dk_install_refuse "Docker is not reachable here."
    case "$security" in
        *userns*) dk_install_refuse "Docker runs with userns-remap, which the Solo-Compose profile does not support." ;;
        *rootless*) dk_install_refuse "Rootless Docker is not supported by the Solo-Compose profile." ;;
    esac

    if ntp=$(timedatectl show -p NTPSynchronized --value 2>/dev/null) && [ -n "$ntp" ]; then
        [ "$ntp" = yes ] || dk_install_refuse "The host clock is not synchronised (timedatectl NTPSynchronized=$ntp)."
    elif ntp=$(chronyc tracking 2>/dev/null); then
        printf '%s\n' "$ntp" | grep -Eq '^Leap status[[:space:]]*:[[:space:]]*Normal' \
            || dk_install_refuse "The host clock is not synchronised (chronyc tracking)."
    else
        echo "   [WARN] Neither timedatectl nor chronyc answers here; RelayBrain's installer and clock soak still check host time discipline."
    fi

    command -v "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" >/dev/null 2>&1 \
        || dk_install_refuse "The '$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN' CLI is not on PATH: install RelayBrain on this host before running --install."

    db_container=$(docker compose ps -q relayhall-db 2>/dev/null | head -n 1) || db_container=
    [ -n "$db_container" ] || dk_install_refuse "relayhall-db is not running: start the RelayHall stack first (docker compose up -d --wait)."
    backend_container=$(docker compose ps -q relayhall-backend 2>/dev/null | head -n 1) || backend_container=
    [ -n "$backend_container" ] || dk_install_refuse "relayhall-backend is not running: start the RelayHall stack first (docker compose up -d --wait)."

    rows=$(printf "SELECT s.id, coalesce(s.knowledge_query_endpoint, ''), coalesce(s.knowledge_endpoint_certificate_sha256, r.certificate_sha256, ''), CASE WHEN r.service_id IS NOT NULL THEN 't' ELSE 'f' END, s.status, CASE WHEN EXISTS (SELECT 1 FROM grants g WHERE g.resource_type = 'service' AND g.resource_id = s.id AND (g.expires_at IS NULL OR g.expires_at > NOW())) THEN 't' ELSE 'f' END, coalesce(s.knowledge_core_credential_ref, ''), s.name FROM services s LEFT JOIN knowledge_source_registrations r ON r.service_id = s.id WHERE s.slug = '%s' AND s.retired_at IS NULL AND s.status <> 'retired' LIMIT 2;\n" "$DEFAULT_KNOWLEDGE_SLUG" \
        | db_rows) || dk_install_refuse "Could not query relayhall-db for '$DEFAULT_KNOWLEDGE_SLUG'."
    row_count=$(printf '%s\n' "$rows" | grep -c . || true)
    [ "$row_count" -le 1 ] || dk_install_refuse "More than one non-retired '$DEFAULT_KNOWLEDGE_SLUG' Service exists in relayhall-db."

    if [ "$row_count" = 1 ]; then
        service_id=${rows%%|*}; rows=${rows#*|}
        service_endpoint=${rows%%|*}; rows=${rows#*|}
        service_fp=${rows%%|*}; rows=${rows#*|}
        service_registered=${rows%%|*}; rows=${rows#*|}
        service_status=${rows%%|*}; rows=${rows#*|}
        service_grant=${rows%%|*}; rows=${rows#*|}
        service_cred_ref=${rows%%|*}; service_name=${rows#*|}
        valid_uuid "$service_id" || dk_install_refuse "Could not read a valid Service UUID for '$DEFAULT_KNOWLEDGE_SLUG'."
        service_id=$(printf '%s' "$service_id" | tr 'A-F' 'a-f')
        service_fp=$(printf '%s' "$service_fp" | tr 'A-F' 'a-f')
        [ "$service_registered" = t ] || dk_install_refuse "A '$DEFAULT_KNOWLEDGE_SLUG' Service ($service_id) already exists without a bundle registration (registered by hand); driven Solo-Compose set-up will not overwrite it."
        [ "$service_status" = published ] || dk_install_refuse "Service '$DEFAULT_KNOWLEDGE_SLUG' ($service_id) has status '$service_status' (expected 'published')."
        [ -n "$service_cred_ref" ] && cred_ref=$service_cred_ref
        core_registered=1
    fi

    dotenv_cred=$(env_file_value .env RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS) || dotenv_cred=
    keys_cred=$(env_file_value "$KEYS_FILE" RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS) || keys_cred=
    rendered=$(render_backend_environment) || rendered=
    dotenv_cred_state=$(printf '%s' "$dotenv_cred" | dk_credential_state "$cred_ref")
    keys_cred_state=$(printf '%s' "$keys_cred" | dk_credential_state "$cred_ref")
    compose_cred_state=$(printf '%s' "$rendered" | dk_rendered_credential_state relayhall-backend "$cred_ref")

    if [ "$core_registered" = 0 ]; then
        if [ "$dotenv_cred_state" != absent ] || [ "$keys_cred_state" != absent ] || [ "$compose_cred_state" != absent ]; then
            dk_install_refuse "An entry for '$cred_ref' (or a malformed RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS value) is already present before registration; remove it first so registration does not refuse with REGISTRATION_CREDENTIAL_REFERENCE_TAKEN, and place the bearer only at step 3."
        fi
    fi

    rb_help=$("$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install --help 2>/dev/null || true)
    register_subcmd=register-bundle
    if ! printf '%s\n' "$rb_help" | grep -Eq '(^|[^a-z-])register-bundle([^a-z-]|$)' \
        && printf '%s\n' "$rb_help" | grep -Eq '(^|[^a-z-])register([^a-z-]|$)'; then
        register_subcmd=register
    fi
    apply_subcmd=apply-return-bundle
    apply_flag=--bundle-file
    if ! printf '%s\n' "$rb_help" | grep -Eq '(^|[^a-z-])apply-return-bundle([^a-z-]|$)'; then
        if printf '%s\n' "$rb_help" | grep -Eq '(^|[^a-z-])apply-return([^a-z-]|$)'; then
            apply_subcmd=apply-return
            apply_flag=--bundle
        elif printf '%s\n' "$rb_help" | grep -Eq '(^|[^a-z-])import-return([^a-z-]|$)'; then
            apply_subcmd=import-return
            apply_flag=--bundle-file
        fi
    fi

    est_facts=$(dk_inspect_estate "$estate" "$service_id" "$service_fp")
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        k=${line%%=*}
        v=${line#*=}
        case "$k" in
            state_invalid) est_state_invalid=$v ;;
            initialized) est_initialized=$v ;;
            clock_accepted) est_clock_accepted=$v ;;
            bundle_present) est_bundle_present=$v ;;
            bundle_path) est_bundle_path=$v ;;
            bundle_sha256) est_bundle_sha256=$v ;;
            bundle_endpoint) est_bundle_endpoint=$v ;;
            allowed_networks) est_allowed_networks=$v ;;
            return_applied) est_return_applied=$v ;;
            return_file_present) est_return_file_present=$v ;;
            return_file_path) est_return_file_path=$v ;;
            return_file_state) est_return_file_state=$v ;;
            lifecycle_accepted) est_lifecycle_accepted=$v ;;
            verified) est_verified=$v ;;
        esac
    done <<< "$est_facts"
    [ "$est_state_invalid" != 1 ] || dk_install_refuse "Estate state file $estate/install-state.json is unreadable or has an unsupported schema/step."

    # Step 1a: relaybrain install init
    if [ "$core_registered" = 0 ] && [ "$est_initialized" != 1 ]; then
        if [ "$dry_run" = 1 ]; then
            echo "[DRY-RUN] Next driven step: $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install init --estate $quoted_estate --profile solo-compose${DK_INIT_ARGS[*]:+ ${DK_INIT_ARGS[*]}}"
            return 0
        fi
        echo "   [STEP 1/6] Initialising RelayBrain Solo-Compose estate at $estate..."
        mkdir -p "$estate"
        chmod 0755 "$estate"
        "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install init --estate "$estate" --profile solo-compose "${DK_INIT_ARGS[@]}" \
            || dk_install_refuse "relaybrain install init failed for estate $estate (pass required RelayBrain release flags such as --source-dir, --clock-probe and --clock-probe-sha256 via --init-arg)."
        est_initialized=1
        echo -e "${GREEN}   ✅ Estate initialised at $estate${NC}"
    elif [ "$est_initialized" = 1 ]; then
        echo "   [OK]   Step 1a: Estate at $estate is already initialised"
    fi

    # Step 1b (Human Gate a1): D1 Part 1 clock soak & operator budget acceptance
    if [ "$core_registered" = 0 ] && [ "$est_clock_accepted" != 1 ]; then
        if [ "$accept_bounds" = 1 ]; then
            if [ "$dry_run" = 1 ]; then
                echo "[DRY-RUN] Next driven step: $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install soak-clock --estate $quoted_estate --accept-measured-bounds"
                return 0
            fi
            echo "   [STEP 1b/6] Running D1 Part 1 clock soak with --accept-measured-bounds (full measurement runs)..."
            "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install soak-clock --estate "$estate" --accept-measured-bounds \
                || dk_install_refuse "relaybrain install soak-clock failed for estate $estate."
            est_clock_accepted=1
        else
            dk_install_gate "soak-clock" "Run D1 Part 1 clock soak and accept measured clock bounds" "$estate" "$dry_run" \
                "D1 clock bounds are measured under load and accepted by a person (or pass --accept-measured-bounds to accept measured bounds after full measurement); they are never defaulted or skipped." \
                "Run on this host:" \
                "   sudo $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install soak-clock --estate $quoted_estate"
        fi
    fi
    [ "$core_registered" = 1 ] || echo "   [OK]   Step 1b: Clock soak accepted"

    # Step 1c (opt-in --with-digester, E1119/E1126): the weight-free document digester is
    # chosen BEFORE the registration bundle exists, so the descriptor the core pins at
    # registration declares write.document and config/api.json has documents.enabled: true.
    if [ "$with_digester" = 1 ]; then
        if dk_estate_digester_configured "$estate"; then
            echo "   [OK]   Step 1c: Document digester already configured"
        else
            if [ "$dry_run" = 1 ]; then
                echo "[DRY-RUN] Next driven step: $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install digester --estate $quoted_estate --weight-free"
                return 0
            fi
            echo "   [STEP 1c/6] Configuring the weight-free document digester before registration (documents.enabled, write.document)..."
            "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install digester --estate "$estate" --weight-free \
                || dk_install_refuse "relaybrain install digester --weight-free failed for estate $estate."
            echo -e "${GREEN}   ✅ Document digester configured (weight-free)${NC}"
            if [ "$core_registered" = 1 ]; then
                echo "   [WARN] Service $service_id was registered before the digester was chosen: its pinned descriptor has no write.document,"
                echo "          so document uploads stay refused (403 source_not_write_capable) until the descriptor is re-pinned."
                echo "          See INSTALL-FOR-AGENTS.md, 'Enabling document upload after registration'."
            elif [ "$est_bundle_present" = 1 ]; then
                # The bundle was generated before the digester: refresh the copy the
                # registration gate names from the estate's rewritten registration-bundle.json.
                reg_tmp=$(mktemp)
                if reg_meta=$(dk_extract_registration_bundle "$estate" "$reg_tmp"); then
                    while IFS= read -r line; do
                        [ -n "$line" ] || continue
                        k=${line%%=*}; v=${line#*=}
                        case "$k" in
                            bundle_path) est_bundle_path=$v ;;
                            bundle_sha256) est_bundle_sha256=$v ;;
                            bundle_endpoint) est_bundle_endpoint=$v ;;
                            allowed_networks) [ -n "$v" ] && est_allowed_networks=$v ;;
                        esac
                    done <<< "$reg_meta"
                    echo "   [OK]   Step 1c: Registration bundle refreshed with write.document${est_bundle_path:+ at $est_bundle_path}"
                fi
                rm -f "$reg_tmp"
            fi
        fi
    fi

    # Step 2a: Generate format /2 registration bundle once (N5: never regenerate an existing bundle)
    if [ "$core_registered" = 0 ] && [ "$est_bundle_present" != 1 ]; then
        if [ "$dry_run" = 1 ]; then
            echo "[DRY-RUN] Next driven step: $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install $register_subcmd --estate $quoted_estate"
            return 0
        fi
        echo "   [STEP 2/6] Generating format /2 registration bundle ($register_subcmd)..."
        echo "   [WARN] (N5) Running $register_subcmd generates secrets/channel.secret and tls/gateway.pem; do not re-run it unless intentionally rotating both."
        reg_tmp=$(mktemp)
        if ! "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install "$register_subcmd" --estate "$estate" >"$reg_tmp"; then
            rm -f "$reg_tmp"
            dk_install_refuse "relaybrain install $register_subcmd failed for estate $estate."
        fi
        if ! reg_meta=$(dk_extract_registration_bundle "$estate" "$reg_tmp"); then
            rm -f "$reg_tmp"
            dk_install_refuse "Could not extract a valid format /2 registration bundle from $register_subcmd."
        fi
        rm -f "$reg_tmp"
        est_bundle_present=1
        while IFS= read -r line; do
            [ -n "$line" ] || continue
            k=${line%%=*}
            v=${line#*=}
            case "$k" in
                console) echo "      $v" ;;
                bundle_path) est_bundle_path=$v ;;
                bundle_sha256) est_bundle_sha256=$v ;;
                bundle_endpoint) est_bundle_endpoint=$v ;;
                allowed_networks) [ -n "$v" ] && est_allowed_networks=$v ;;
            esac
        done <<< "$reg_meta"
        echo -e "${GREEN}   ✅ Registration bundle written to $est_bundle_path${NC}"
    elif [ "$core_registered" = 0 ] && [ "$est_bundle_present" = 1 ]; then
        echo "   [WARN] (N5) Registration bundle already exists${est_bundle_path:+ at $est_bundle_path}; skipping '$register_subcmd' so secrets/channel.secret and tls/gateway.pem are not regenerated."
    fi

    # Step 2b (Human Gate b): Format /2 bundle registration & certificate fingerprint step-up (CS-4 / browser)
    if [ "$core_registered" != 1 ]; then
        local bundle_ref=${est_bundle_path:-"$estate/relaybrain-registration.json"} quoted_bundle net_cidr
        local allowed_flags="" allowed_display=""
        quoted_bundle=$(dk_shell_quote "$bundle_ref")
        if [ -n "$est_allowed_networks" ]; then
            for net_cidr in $est_allowed_networks; do
                allowed_flags="${allowed_flags:+$allowed_flags }--allowed-network $net_cidr"
                allowed_display="${allowed_display:+$allowed_display, }$net_cidr"
            done
        else
            allowed_flags="--allowed-network <the subnet CIDR of the Docker network shared with relayhall-backend, as printed by the installer>"
            allowed_display="<the subnet CIDR of the Docker network shared with relayhall-backend, as printed by the installer>"
        fi
        dk_install_gate "register-step-up" "Register format /2 bundle and confirm gateway certificate fingerprint with step-up" "$estate" "$dry_run" \
            "Registering a knowledge source and pinning its private certificate requires root or an administrator login session with single-use step-up (never MCP, E549)." \
            "Bundle file:             $bundle_ref" \
            "Endpoint:                ${est_bundle_endpoint:-https://relaybrain-gateway:8443/knowledge/search}" \
            "Certificate SHA-256:     ${est_bundle_sha256:-(inspect bundle file)}" \
            "Allowed networks:        $allowed_display" \
            "Warning (N5): do NOT re-run '$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install $register_subcmd' unless rotating credentials; doing so invalidates secrets/channel.secret and this certificate." \
            "Register via CLI signed-in browser hand-off (CS-4):" \
            "   $DEFAULT_KNOWLEDGE_CLI_BIN knowledge source register --bundle-file $quoted_bundle --slug $DEFAULT_KNOWLEDGE_SLUG $allowed_flags" \
            "Or on the dashboard: open /admin/services?connector=relaybrain, click 'Use RelayBrain defaults', upload $bundle_ref, enter the allowed network(s) above, confirm the fingerprint above, and complete step-up."
    fi

    # N5 consistency check once registered: catch accidental manual re-run of register-bundle
    if [ -n "$est_bundle_sha256" ] && [ -n "$service_fp" ] && [ "$est_bundle_sha256" != "$service_fp" ]; then
        dk_install_refuse "Certificate SHA-256 mismatch (N5): estate bundle at ${est_bundle_path:-$estate} has '$est_bundle_sha256', while Service $service_id is pinned to '$service_fp'. '$register_subcmd' appears to have been re-run after registration; replace the endpoint certificate on Settings -> Services (POST /knowledge-source-registrations/$service_id/endpoint-certificate) and update the channel bearer before continuing."
    fi
    echo "   [OK]   Step 2: Service '$service_name' ($service_id) is registered and pinned ($service_fp)"

    # Step 3a (Human/Root Gate d): Lifecycle exporter setup with y/N confirmation (N4)
    current_compose=$(env_file_value .env COMPOSE_FILE) || current_compose=
    if [ -f "$EXPORTER_ROOT/$service_id/config.json" ] \
        && [ -f "$EXPORTER_ROOT/$service_id/lifecycle-key.pem" ] \
        && [ -f "$EXPORTER_OVERRIDE" ] \
        && case ":$current_compose:" in *":$EXPORTER_OVERRIDE:"*) true ;; *) false ;; esac; then
        exporter_ready=1
    fi

    if [ "$exporter_ready" != 1 ]; then
        if [ "$non_interactive" = 1 ] || [ "$dry_run" = 1 ]; then
            dk_install_gate "knowledge-exporter" "Confirm and configure the core lifecycle exporter (N4 y/N confirmation)" "$estate" "$dry_run" \
                "Service:     $service_name ($service_id)" \
                "Endpoint:    $service_endpoint" \
                "Fingerprint: $service_fp (pinned at registration)" \
                "Setting up the exporter decides where account and project data is exported and requires explicit y/N confirmation (N4)." \
                "Run interactively as root on this host:" \
                "   sudo ./setup.sh --with-knowledge-exporter"
        fi
        echo "   [STEP 3a/6] Configuring core lifecycle exporter (requires y/N confirmation per N4)..."
        setup_knowledge_exporter ""
        exporter_ready=1
        rendered=$(render_backend_environment) || rendered=
        compose_cred_state=$(printf '%s' "$rendered" | dk_rendered_credential_state relayhall-backend "$cred_ref")
    else
        echo "   [OK]   Step 3a: Lifecycle exporter configured for Service $service_id"
    fi

    # Step 3b (Human/Root Gate c): Manual placement of channel bearer in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS
    if [ "$compose_cred_state" != valid ]; then
        local dotenv_note="Place '$cred_ref' in $KEYS_FILE (or a Compose override passed to relayhall-backend):"
        if [ "$dotenv_cred_state" = valid ]; then
            dotenv_note="Note: RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS was found in .env, which docker-compose.yml does not pass to relayhall-backend as an env_file. Move it to $KEYS_FILE (or a Compose override):"
        elif [ "$compose_cred_state" = malformed ] || [ "$keys_cred_state" = malformed ] || [ "$dotenv_cred_state" = malformed ]; then
            dotenv_note="Note: RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS is not valid JSON. Fix it in $KEYS_FILE (or your Compose override):"
        elif [ "$compose_cred_state" = entry_invalid ]; then
            dotenv_note="Note: '$cred_ref' exists in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS without a non-empty bearer string. Fix it in $KEYS_FILE (or your Compose override):"
        fi
        dk_install_gate "place-channel-bearer" "Place '$cred_ref' in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS and restart relayhall-backend" "$estate" "$dry_run" \
            "Core and setup.sh never read, generate, default, copy or print $estate/secrets/channel.secret (C4(a))." \
            "$dotenv_note" \
            "   RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS='{\"$cred_ref\":{\"bearer\":\"<the bearer in $estate/secrets/channel.secret>\"}}' (keeping any other entries)" \
            "Then restart relayhall-backend once so it loads both the channel bearer and the lifecycle exporter:" \
            "   docker compose up -d --wait relayhall-backend"
    fi

    # Verify the running relayhall-backend container has restarted with both the bearer and exporter config
    live_probe=$(docker compose exec -T relayhall-backend node -e '
      const ref = process.argv[1];
      const lc = Boolean(process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG);
      let cred = false;
      try {
        const p = JSON.parse(process.env.RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS || "");
        const e = p && typeof p === "object" && !Array.isArray(p) ? p[ref] : null;
        cred = Boolean(e && typeof e === "object" && ((typeof e.bearer === "string" && e.bearer.length > 0) || (typeof e.certificate === "string" && e.certificate.length > 0 && typeof e.privateKey === "string" && e.privateKey.length > 0)));
      } catch {}
      process.stdout.write(`cred=${cred ? 1 : 0} lc=${lc ? 1 : 0}\n`);
    ' "$cred_ref" </dev/null 2>/dev/null) || live_probe=
    case "$live_probe" in *cred=1*) live_cred=1 ;; esac
    case "$live_probe" in *lc=1*) live_lc=1 ;; esac

    if [ "$live_cred" != 1 ] || [ "$live_lc" != 1 ]; then
        dk_install_gate "restart-core" "Restart relayhall-backend so it loads the channel bearer and lifecycle exporter" "$estate" "$dry_run" \
            "'$cred_ref' and $EXPORTER_OVERRIDE are configured on disk, but the running relayhall-backend container has not loaded both yet (cred=$live_cred, exporter=$live_lc)." \
            "Restart relayhall-backend once before exporting the return bundle:" \
            "   docker compose up -d --wait relayhall-backend"
    fi
    echo "   [OK]   Step 3b: '$cred_ref' and lifecycle exporter are active in relayhall-backend"

    # Step 4a (Gate e + driven import): Export return bundle & import into RelayBrain estate
    if [ "$est_return_applied" != 1 ]; then
        local default_return_out quoted_return_out
        default_return_out="$estate/relaybrain-return.json"
        quoted_return_out=$(dk_shell_quote "$default_return_out")
        if [ "$est_return_file_present" != 1 ]; then
            dk_install_gate "return-bundle" "Export the Core return bundle for Service $service_id" "$estate" "$dry_run" \
                "Reading the return bundle requires an authenticated administrator session or credential (never held by sudo ./setup.sh)." \
                "Export it into $default_return_out (or download it from Settings -> Services):" \
                "   $DEFAULT_KNOWLEDGE_CLI_BIN knowledge-source-registrations return-bundle $service_id --json > $quoted_return_out" \
                "Re-running this command will validate lifecycleKey and run '$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install $apply_subcmd --estate $quoted_estate $apply_flag $quoted_return_out' (or run that import command directly)."
        fi
        local quoted_return_file
        quoted_return_file=$(dk_shell_quote "$est_return_file_path")
        case "$est_return_file_state" in
            valid) ;;
            missing_lifecycle_key)
                dk_install_refuse "The return bundle at $est_return_file_path has no lifecycleKey (it was fetched before relayhall-backend restarted with the lifecycle exporter). Re-export '$DEFAULT_KNOWLEDGE_CLI_BIN knowledge-source-registrations return-bundle $service_id --json > $quoted_return_file' and run again." ;;
            missing_assertion_keys)
                dk_install_refuse "The return bundle at $est_return_file_path has no assertionKeys configured." ;;
            wrong_service)
                dk_install_refuse "The return bundle at $est_return_file_path belongs to a different Service id (expected $service_id)." ;;
            wrong_certificate)
                dk_install_refuse "The return bundle at $est_return_file_path names a different certificateSha256 than Service $service_id is pinned to ($service_fp)." ;;
            *)
                dk_install_refuse "The return bundle at $est_return_file_path is not a valid rh.knowledge-source.return/1 JSON document (expected all 8 return-bundle fields and lifecycleKey {kid, jwk})." ;;
        esac
        if [ "$dry_run" = 1 ]; then
            echo "[DRY-RUN] Next driven step: $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install $apply_subcmd --estate $quoted_estate $apply_flag $quoted_return_file"
            return 0
        fi
        echo "   [STEP 4a/6] Importing validated return bundle ($apply_subcmd)..."
        "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install "$apply_subcmd" --estate "$estate" "$apply_flag" "$est_return_file_path" \
            || dk_install_refuse "relaybrain install $apply_subcmd failed for $est_return_file_path."
        : > "$estate/.return-bundle-applied"
        chmod 0644 "$estate/.return-bundle-applied"
        est_return_applied=1
        echo -e "${GREEN}   ✅ Return bundle imported into $estate${NC}"
    else
        echo "   [OK]   Step 4a: Return bundle already imported"
    fi

    # Re-read lifecycle/verify markers in case apply-return updated install-state.json
    est_facts=$(dk_inspect_estate "$estate" "$service_id" "$service_fp")
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        k=${line%%=*}; v=${line#*=}
        case "$k" in
            lifecycle_accepted) est_lifecycle_accepted=$v ;;
            verified) est_verified=$v ;;
        esac
    done <<< "$est_facts"

    # Step 4b (Human Gate a2): D1 Part 2 lifecycle soak & operator budget acceptance
    if [ "$est_lifecycle_accepted" != 1 ]; then
        if [ "$accept_bounds" = 1 ]; then
            if [ "$dry_run" = 1 ]; then
                echo "[DRY-RUN] Next driven step: $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install soak-lifecycle --estate $quoted_estate --accept-measured-bounds"
                return 0
            fi
            echo "   [STEP 4b/6] Running D1 Part 2 lifecycle soak with --accept-measured-bounds (full measurement runs)..."
            "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install soak-lifecycle --estate "$estate" --accept-measured-bounds \
                || dk_install_refuse "relaybrain install soak-lifecycle failed for estate $estate."
            est_lifecycle_accepted=1
        else
            dk_install_gate "soak-lifecycle" "Run D1 Part 2 lifecycle soak (at least 20 minutes) and accept measured bounds" "$estate" "$dry_run" \
                "D1 lifecycle bounds are measured on the live exporter -> $EXPORTER_VOLUME -> loader path and accepted by a person (or pass --accept-measured-bounds to accept measured bounds after full measurement); they are never defaulted or skipped." \
                "Run on this host:" \
                "   sudo $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install soak-lifecycle --estate $quoted_estate"
        fi
    fi
    echo "   [OK]   Step 4b: Lifecycle soak accepted"

    # Step 5: Driven readiness check through the pinned gateway
    if [ "$est_verified" != 1 ]; then
        if [ "$dry_run" = 1 ]; then
            echo "[DRY-RUN] Next driven step: $DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN install verify --estate $quoted_estate"
            return 0
        fi
        echo "   [STEP 5/6] Verifying RelayBrain readiness through the pinned gateway..."
        "$DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN" install verify --estate "$estate" \
            || dk_install_refuse "relaybrain install verify failed for estate $estate."
        : > "$estate/.verify-passed"
        chmod 0644 "$estate/.verify-passed"
        est_verified=1
        echo -e "${GREEN}   ✅ RelayBrain gateway readiness verified${NC}"
    else
        echo "   [OK]   Step 5: RelayBrain gateway readiness already verified"
    fi

    echo ""
    if [ "$dry_run" = 1 ]; then
        echo -e "${GREEN}[DRY-RUN] Driven Solo-Compose host set-up is already complete for Service $service_id ($estate).${NC}"
        return 0
    fi
    echo -e "${GREEN}✅ Driven Solo-Compose host set-up complete for RelayBrain (Service $service_id, estate $estate).${NC}"
    echo "   Check Core-side source status as a signed-in administrator:"
    echo -e "      ${PURPLE}$DEFAULT_KNOWLEDGE_CLI_BIN knowledge-status $service_id${NC}"
    if [ "$service_grant" = t ]; then
        echo "   [OK]   Step 6: At least one live grant names Service $service_id."
    else
        echo "   Step 6 (dashboard or CLI — grant read access):"
        echo -e "      ${PURPLE}Give knowledge-contents:read on Service $service_id to the people or agents who should search it, on Administration → Access grants (/admin/access), or decide a filed grant.rows request on /approvals${NC}"
    fi
}

EXPORTER_MODE=0
DEFAULT_KNOWLEDGE_MODE=0
DEFAULT_KNOWLEDGE_INSTALL=0
DEFAULT_KNOWLEDGE_ESTATE=
DEFAULT_KNOWLEDGE_NON_INTERACTIVE=0
DEFAULT_KNOWLEDGE_DRY_RUN=0
DEFAULT_KNOWLEDGE_ACCEPT_MEASURED_BOUNDS=0
DEFAULT_KNOWLEDGE_WITH_DIGESTER=0
DK_INIT_ARGS=()
EXPORTER_SERVICE=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --with-knowledge-exporter) EXPORTER_MODE=1 ;;
        --with-default-knowledge) DEFAULT_KNOWLEDGE_MODE=1 ;;
        --install) DEFAULT_KNOWLEDGE_INSTALL=1 ;;
        --estate) shift; [ "$#" -gt 0 ] || dk_install_refuse "--estate requires a directory path."; DEFAULT_KNOWLEDGE_ESTATE=$1 ;;
        --estate=*) DEFAULT_KNOWLEDGE_ESTATE=${1#--estate=} ;;
        --non-interactive) DEFAULT_KNOWLEDGE_NON_INTERACTIVE=1 ;;
        --dry-run) DEFAULT_KNOWLEDGE_DRY_RUN=1 ;;
        --accept-measured-bounds) DEFAULT_KNOWLEDGE_ACCEPT_MEASURED_BOUNDS=1 ;;
        --with-digester) DEFAULT_KNOWLEDGE_WITH_DIGESTER=1 ;;
        --init-arg) shift; [ "$#" -gt 0 ] || dk_install_refuse "--init-arg requires a value."; DK_INIT_ARGS+=("$1") ;;
        --init-arg=*) DK_INIT_ARGS+=("${1#--init-arg=}") ;;
        --service) shift; EXPORTER_SERVICE=${1:-} ;;
        --service=*) EXPORTER_SERVICE=${1#--service=} ;;
        *) echo -e "${RED}❌ Unknown argument: $1${NC}" >&2; exit 1 ;;
    esac
    shift
done
if [ "$EXPORTER_MODE" = 1 ] && [ "$DEFAULT_KNOWLEDGE_MODE" = 1 ]; then
    echo -e "${RED}❌ --with-default-knowledge and --with-knowledge-exporter are separate modes: run one at a time${NC}" >&2; exit 1
fi
if [ "$DEFAULT_KNOWLEDGE_INSTALL" = 1 ] && [ "$DEFAULT_KNOWLEDGE_MODE" != 1 ]; then
    dk_install_refuse "--install is used with --with-default-knowledge (sudo ./setup.sh --with-default-knowledge --install --estate <dir>)."
fi
if [ "$DEFAULT_KNOWLEDGE_INSTALL" != 1 ]; then
    [ -z "$DEFAULT_KNOWLEDGE_ESTATE" ] || dk_install_refuse "--estate is used with --with-default-knowledge --install."
    [ "$DEFAULT_KNOWLEDGE_NON_INTERACTIVE" = 0 ] || dk_install_refuse "--non-interactive is used with --with-default-knowledge --install."
    [ "$DEFAULT_KNOWLEDGE_DRY_RUN" = 0 ] || dk_install_refuse "--dry-run is used with --with-default-knowledge --install."
    [ "$DEFAULT_KNOWLEDGE_ACCEPT_MEASURED_BOUNDS" = 0 ] || dk_install_refuse "--accept-measured-bounds is used with --with-default-knowledge --install."
    [ "$DEFAULT_KNOWLEDGE_WITH_DIGESTER" = 0 ] || dk_install_refuse "--with-digester is used with --with-default-knowledge --install."
    [ "${#DK_INIT_ARGS[@]}" = 0 ] || dk_install_refuse "--init-arg is used with --with-default-knowledge --install."
fi
if [ "$EXPORTER_MODE" = 1 ]; then
    setup_knowledge_exporter "$EXPORTER_SERVICE"
    exit 0
fi
[ -z "$EXPORTER_SERVICE" ] || { echo -e "${RED}❌ --service is used with --with-knowledge-exporter${NC}" >&2; exit 1; }
if [ "$DEFAULT_KNOWLEDGE_MODE" = 1 ]; then
    if [ "$DEFAULT_KNOWLEDGE_INSTALL" = 1 ]; then
        default_knowledge_install "$DEFAULT_KNOWLEDGE_ESTATE" "$DEFAULT_KNOWLEDGE_NON_INTERACTIVE" "$DEFAULT_KNOWLEDGE_DRY_RUN" "$DEFAULT_KNOWLEDGE_ACCEPT_MEASURED_BOUNDS" "$DEFAULT_KNOWLEDGE_WITH_DIGESTER"
        exit 0
    fi
    if default_knowledge_check; then exit 0; else exit 1; fi
fi

# Check if .env exists
if [ -f .env ]; then
    echo -e "${YELLOW}⚠️  .env file already exists${NC}"
    read -p "Do you want to reconfigure? (yes/no) [no]: " RECONFIGURE
    RECONFIGURE=${RECONFIGURE:-no}

    if [ "$RECONFIGURE" != "yes" ]; then
        echo -e "${BLUE}Keeping existing .env configuration${NC}"
        echo ""
        refuse_placeholder_secrets .env || exit 1
        # An install from before the key sets existed gets them here; one that
        # has them keeps them unchanged.
        ensure_config_readable
        provision_key_sets || exit 1
        # Keeping .env is usually an upgrade. `up -d` alone would restart the
        # images already built, with no migration, and the upgrade would look
        # done: the images are rebuilt first (DEPLOYMENT.md, Upgrade contract).
        echo -e "${GREEN}Key sets are in place; .env was kept unchanged.${NC}"
        echo "Continue with the upgrade steps in DEPLOYMENT.md, or build and start:"
        echo -e "  ${PURPLE}docker compose build --pull${NC}"
        echo -e "  ${PURPLE}docker compose up -d --wait${NC}"
        exit 0
    fi

    # Backup existing .env
    BACKUP=".env.backup.$(date +%Y%m%d_%H%M%S)"
    cp .env "$BACKUP"
    echo -e "${GREEN}✅ Backed up existing .env to: $BACKUP${NC}"
    echo ""
fi

# Copy template
if [ ! -f .env.example ]; then
    echo -e "${RED}❌ Error: .env.example not found${NC}"
    exit 1
fi

cp .env.example .env
chmod 600 .env
# Key-set values set by hand in the old .env are carried over verbatim, so the
# key step below keeps them instead of generating new ones.
if [ -n "${BACKUP:-}" ]; then
    grep -E '^(export )?RELAYHALL_(CREDENTIAL_KEYS|CREDENTIAL_ACTIVE_KEY|TELEMETRY_PEPPERS|TELEMETRY_ACTIVE_PEPPER|KNOWLEDGE_HANDLE_KEYS|KNOWLEDGE_HANDLE_ACTIVE_KEY|KNOWLEDGE_ASSERTION_KEYS|KNOWLEDGE_ASSERTION_ACTIVE_KEY)=' "$BACKUP" >> .env || true
fi
echo -e "${GREEN}✅ Created .env from template${NC}"
echo ""

# Generate config if not exists
if [ ! -f relayhall.config.json ]; then
    if [ -f relayhall.config.example.json ]; then
        cp relayhall.config.example.json relayhall.config.json
        echo -e "${GREEN}✅ Created relayhall.config.json from example${NC}"
    else
        echo -e "${YELLOW}⚠️  relayhall.config.example.json not found, skipping${NC}"
    fi
    echo ""
fi
ensure_config_readable

# Interactive configuration
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${BLUE}  Configuration${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

# Host name (with the scheme and port asked in step 6, the public address)
echo -e "${PURPLE}1. Host name${NC}"
echo "   The host name people's browsers use for the dashboard ('localhost' on this machine)"
read -p "   Host name [localhost]: " DOMAIN
DOMAIN=${DOMAIN:-localhost}
if ! valid_host "$DOMAIN"; then
    echo -e "${RED}   ❌ '$DOMAIN' is not a host name${NC}"
    exit 1
fi
echo -e "${GREEN}   ✅ Host name: $DOMAIN${NC}"
echo ""

# Database password
echo -e "${PURPLE}2. Database Password${NC}"
echo "   Secure password for PostgreSQL database"
read -p "   Generate random password? (yes/no) [yes]: " GENERATE_DB_PASS
GENERATE_DB_PASS=${GENERATE_DB_PASS:-yes}

if [ "$GENERATE_DB_PASS" = "yes" ]; then
    if command -v openssl >/dev/null 2>&1; then
        DB_PASSWORD=$(openssl rand -base64 32 | tr -d "=+/" | cut -c1-32)
    else
        DB_PASSWORD=$(cat /dev/urandom | tr -dc 'a-zA-Z0-9' | fold -w 32 | head -n 1)
    fi
    echo -e "${GREEN}   ✅ Generated random password${NC}"
else
    read -sp "   Enter password: " DB_PASSWORD
    echo ""
fi

if [ -z "$DB_PASSWORD" ] || [ "$DB_PASSWORD" = "CHANGE_ME_SECURE_PASSWORD" ]; then
    echo -e "${RED}   ❌ Refusing empty or placeholder POSTGRES_PASSWORD${NC}" >&2
    rm -f .env .env.bak
    exit 1
fi
sed -i.bak "s|POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$DB_PASSWORD|" .env
echo ""

# JWT secret
echo -e "${PURPLE}3. JWT Secret${NC}"
echo "   Secret key for authentication tokens"

JWT_SECRET=
if command -v openssl >/dev/null 2>&1; then
    JWT_SECRET=$(openssl rand -hex 64)
elif command -v python3 >/dev/null 2>&1; then
    JWT_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(64))')
fi
if [ -n "$JWT_SECRET" ]; then
    sed -i.bak "s|JWT_SECRET=.*|JWT_SECRET=$JWT_SECRET|" .env
    echo -e "${GREEN}   ✅ Generated random JWT secret${NC}"
else
    echo -e "${RED}   ❌ Cannot generate JWT_SECRET (neither openssl nor python3 is available); refusing placeholder secret.${NC}" >&2
    rm -f .env .env.bak
    exit 1
fi
echo ""

# Login password
echo -e "${PURPLE}4. Dashboard Login Password${NC}"
echo "   Password to access the dashboard UI"
read -sp "   Enter password: " LOGIN_PASS
echo ""
if [ -z "$LOGIN_PASS" ]; then
    echo -e "${RED}   ❌ A non-empty dashboard password is required${NC}"
    exit 1
fi

# Generate bcrypt hash
echo -e "${BLUE}   Generating password hash...${NC}"
if PASSWORD_HASH=$(docker run --rm -e INPUT_PASSWORD="$LOGIN_PASS" node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d sh -c \
    "npm install --prefix /tmp/relayhall-hash --no-save bcryptjs >/dev/null 2>&1 && node -e 'const b=require(\"/tmp/relayhall-hash/node_modules/bcryptjs\"); console.log(b.hashSync(process.env.INPUT_PASSWORD, 10))'" \
    2>/dev/null) && [ -n "$PASSWORD_HASH" ]; then
    # Escape $ for Docker Compose ($ -> $$)
    ESCAPED_HASH=$(echo "$PASSWORD_HASH" | sed 's/\$/\$\$/g')
    sed -i.bak "s|DASHBOARD_PASSWORD_HASH=.*|DASHBOARD_PASSWORD_HASH=$ESCAPED_HASH|" .env
    echo -e "${GREEN}   ✅ Login password hash generated${NC}"
else
    echo -e "${RED}   ❌ Failed to generate password hash${NC}"
    rm -f .env
    exit 1
fi
echo ""

# Frontend port
echo -e "${PURPLE}5. Frontend Port${NC}"
echo "   Port for accessing the dashboard"
read -p "   Port [8082]: " FRONTEND_PORT
FRONTEND_PORT=${FRONTEND_PORT:-8082}
if ! valid_port "$FRONTEND_PORT"; then
    echo -e "${RED}   ❌ '$FRONTEND_PORT' is not a port number${NC}"
    exit 1
fi
ENV_BACKEND_PORT=$(grep -E '^(export )?BACKEND_PORT=' .env | tail -n 1 | sed 's/^[^=]*=//' | tr -d "\"'\r" || true)
ENV_PG_PORT=$(grep -E '^(export )?POSTGRES_HOST_PORT=' .env | tail -n 1 | sed 's/^[^=]*=//' | tr -d "\"'\r" || true)
if [ "$FRONTEND_PORT" = "${ENV_BACKEND_PORT:-3001}" ] || [ "$FRONTEND_PORT" = "${ENV_PG_PORT:-5433}" ]; then
    echo -e "${RED}   ❌ Frontend port $FRONTEND_PORT conflicts with BACKEND_PORT (${ENV_BACKEND_PORT:-3001}) or POSTGRES_HOST_PORT (${ENV_PG_PORT:-5433})${NC}"
    exit 1
fi
sed -i.bak "s|^FRONTEND_PORT=.*|FRONTEND_PORT=$FRONTEND_PORT|" .env
echo -e "${GREEN}   ✅ Frontend port set to: $FRONTEND_PORT (bound to 127.0.0.1)${NC}"
echo ""

# Public address: scheme and port of the address browsers use. CORS_ORIGIN is
# that origin exactly; behind TLS the API's public URL is written too, so every
# onboarding pack names it (DEPLOYMENT.md, Domain and TLS).
echo -e "${PURPLE}6. Public address${NC}"
echo "   The scheme and port in the address people's browsers use. On this machine"
echo "   that is http and the frontend port; behind a TLS reverse proxy it is https"
echo "   and the proxy's port."
# Input that ends before these two questions (a script written for an older
# setup.sh) takes the defaults, which are what that setup.sh wrote.
read -p "   Scheme (http or https) [http]: " PUBLIC_SCHEME || PUBLIC_SCHEME=
PUBLIC_SCHEME=${PUBLIC_SCHEME:-http}
case "$PUBLIC_SCHEME" in
    http) DEFAULT_PUBLIC_PORT=$FRONTEND_PORT ;;
    https) DEFAULT_PUBLIC_PORT=443 ;;
    *)
        echo -e "${RED}   ❌ The scheme must be http or https${NC}"
        exit 1
        ;;
esac
read -p "   Port [$DEFAULT_PUBLIC_PORT]: " PUBLIC_PORT || PUBLIC_PORT=
PUBLIC_PORT=${PUBLIC_PORT:-$DEFAULT_PUBLIC_PORT}
if ! valid_port "$PUBLIC_PORT"; then
    echo -e "${RED}   ❌ '$PUBLIC_PORT' is not a port number${NC}"
    exit 1
fi
PUBLIC_ORIGIN="$PUBLIC_SCHEME://$DOMAIN"
case "$PUBLIC_SCHEME:$PUBLIC_PORT" in
    http:80|https:443) ;;
    *) PUBLIC_ORIGIN="$PUBLIC_ORIGIN:$PUBLIC_PORT" ;;
esac
sed -i.bak "s|^CORS_ORIGIN=.*|CORS_ORIGIN=$PUBLIC_ORIGIN|" .env
grep -q '^RELAYHALL_PUBLIC_API_URL=' .env || echo 'RELAYHALL_PUBLIC_API_URL=' >> .env
if [ "$PUBLIC_SCHEME" = "https" ]; then
    sed -i.bak "s|^RELAYHALL_PUBLIC_API_URL=.*|RELAYHALL_PUBLIC_API_URL=$PUBLIC_ORIGIN/api|" .env
fi
echo -e "${GREEN}   ✅ Public address: $PUBLIC_ORIGIN${NC}"
if [ "$PUBLIC_SCHEME" = "http" ]; then
    case "$DOMAIN" in
        localhost|127.0.0.1|'[::1]') ;;
        *)
            echo -e "${YELLOW}   ⚠️  Account sign-in needs HTTPS or localhost. At $PUBLIC_ORIGIN the browser"
            echo -e "      will not keep the sign-in, and the stack listens on 127.0.0.1 only. Put a TLS"
            echo -e "      reverse proxy in front and answer https (DEPLOYMENT.md, Domain and TLS).${NC}"
            ;;
    esac
fi
echo ""

# Clean up backup files
rm -f .env.bak

# Key sets (after .env is complete: the check renders the Compose file)
provision_key_sets || exit 1

refuse_placeholder_secrets .env || exit 1

# Summary
echo ""
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${BLUE}  Configuration Summary${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""
echo -e "${GREEN}✅ Setup complete!${NC}"
echo ""
echo "📝 Configuration:"
echo "   • Public address: $PUBLIC_ORIGIN"
echo "   • Frontend Port: $FRONTEND_PORT (127.0.0.1)"
echo "   • Database: PostgreSQL 16"
echo "   • Config: ./relayhall.config.json"
echo "   • Key sets: ./relayhall.keys.env"
echo ""
echo -e "${YELLOW}📂 Created directories:${NC}"
mkdir -p data backups
chmod 700 data backups
echo "   • ./data/ (runtime data)"
echo "   • ./backups/ (database backups)"
echo ""

# Next steps
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${BLUE}  Next Steps${NC}"
echo -e "${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""
echo -e "${GREEN}1. Validate and start RelayHall:${NC}"
echo -e "   ${PURPLE}docker compose config --quiet${NC}"
echo -e "   ${PURPLE}docker compose up -d --build --wait${NC}"
echo ""
echo -e "${GREEN}2. Check status:${NC}"
echo -e "   ${PURPLE}docker compose ps${NC}"
echo ""
echo -e "${GREEN}3. View logs:${NC}"
echo -e "   ${PURPLE}docker compose logs -f${NC}"
echo ""
echo -e "${GREEN}4. Access dashboard:${NC}"
echo -e "   ${PURPLE}${PUBLIC_ORIGIN}/dashboard/${NC}"
if [ "$PUBLIC_ORIGIN" != "http://localhost:$FRONTEND_PORT" ]; then
    echo -e "   On this machine: ${PURPLE}http://localhost:${FRONTEND_PORT}/dashboard/${NC}"
fi
echo ""
echo -e "${GREEN}5. Create a database backup:${NC}"
echo -e "   ${PURPLE}./database/backup.sh${NC}"
echo ""
echo -e "${GREEN}6. Default knowledge connector (RelayBrain — Solo-Compose):${NC}"
echo "   Check this host and print the six RelayBrain set-up steps:"
echo -e "   ${PURPLE}./setup.sh --with-default-knowledge${NC}"
echo "   Or drive the Solo-Compose installer step by step (pausing at each human or root gate):"
echo -e "   ${PURPLE}sudo ./setup.sh --with-default-knowledge --install --estate <estate>${NC}"
echo "   After the bundle is registered, write the lifecycle exporter's key and configuration,"
echo "   the relayhall-lifecycle volume and docker-compose.knowledge-exporter.yml:"
echo -e "   ${PURPLE}sudo ./setup.sh --with-knowledge-exporter${NC}"
echo ""
echo -e "${YELLOW}⚠️  Important:${NC}"
echo "   • Keep your .env file secure (it contains passwords)"
echo "   • Back up your database regularly, and relayhall.keys.env with it,"
echo "     stored apart from the dumps: without its keys a restored database"
echo "     cannot read its own credential secrets"
echo "   • Other machines reach the dashboard through a TLS reverse proxy only:"
echo "     DEPLOYMENT.md, Domain and TLS"
echo ""
echo -e "${BLUE}📚 Documentation:${NC}"
echo "   • Mount points: docs/mount-points.md"
echo "   • Reverse proxy / TLS (bring your own): DEPLOYMENT.md"
echo ""
echo -e "${GREEN}Happy coding! 🚀${NC}"
