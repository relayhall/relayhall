#!/usr/bin/env bash
# Unified RelayHall + RelayBrain Solo-Compose stack installer (E1124).
#
# Installs/builds RelayHall from source, refuses .env.example placeholder secrets,
# drives RelayBrain Solo-Compose setup cleanly through ./setup.sh --with-default-knowledge --install,
# supports --accept-measured-bounds (running full D1 clock and lifecycle measurements without typing yes),
# supports --with-digester (weight-free document digester chosen before registration, E1126),
# verifies health and readiness, and prints the TWO browser links a human must open:
#   1. Create the first administrator
#   2. Approve Knowledge Source registration
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RELAYBRAIN_BIN=${RELAYHALL_DEFAULT_KNOWLEDGE_RELAYBRAIN_BIN:-relaybrain}

ESTATE=""
NON_INTERACTIVE=0
DRY_RUN=0
ACCEPT_BOUNDS=0
READ_ONLY=0
KEYWORD_ONLY=0
WITH_DIGESTER=0
SKIP_BUILD=0
PUBLIC_ORIGIN_ARG=""
INIT_ARGS=()

usage() {
  cat <<'USAGE'
Usage:
  sudo ./install-stack.sh --estate <dir> [options]

  (install-stack.sh lives at the repository root: run ./install-stack.sh; it is not under scripts/.)

Options:
  --estate <dir>               Absolute non-symlink directory for the RelayBrain estate (required;
                               never under /tmp or /var/tmp: relaybrain-clockd.service runs with
                               PrivateTmp=yes and fails with status=203/EXEC there)
  --accept-measured-bounds     Accept D1 measured clock and lifecycle bounds non-interactively
                               (still runs full clock and lifecycle measurements)
  --non-interactive            Stop cleanly (exit 2) on prompts/gates not handled by flags
  --read-only                  Forward --read-only to `relaybrain install init`
  --keyword-only               Configure RelayBrain embedder with `relaybrain install embedder --keyword-only`
  --with-digester              Run `relaybrain install digester --weight-free` BEFORE the registration
                               bundle is generated, so the core pins write.document at registration
                               and document upload works out of the box (incompatible with --read-only)
  --dry-run                    Validate configuration and print the next driven step without mutating
  --skip-build                 Skip `docker compose up -d --build --wait` image build (use existing local build)
  --public-origin <url>        Override printed browser origin (defaults to CORS_ORIGIN in .env)
  --init-arg <arg>             Forward an extra argument to `relaybrain install init` (repeatable;
                               a --venv path must not be under /tmp or /var/tmp either)
  -h, --help                   Show this help message

Exit codes:
  0  RelayHall built/started, RelayBrain installed, measured bounds verified, health checks passed
  1  Prerequisite failure, refused .env.example placeholder secret, refused /tmp path, or command error
  2  Paused cleanly at a human gate (prints both browser links and exact resume command)
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --estate) shift; [ "$#" -gt 0 ] || { echo "Error: --estate requires a directory" >&2; exit 1; }; ESTATE=$1 ;;
    --estate=*) ESTATE=${1#--estate=} ;;
    --accept-measured-bounds) ACCEPT_BOUNDS=1 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    --read-only) READ_ONLY=1 ;;
    --keyword-only) KEYWORD_ONLY=1 ;;
    --with-digester) WITH_DIGESTER=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --public-origin) shift; [ "$#" -gt 0 ] || { echo "Error: --public-origin requires a URL" >&2; exit 1; }; PUBLIC_ORIGIN_ARG=$1 ;;
    --public-origin=*) PUBLIC_ORIGIN_ARG=${1#--public-origin=} ;;
    --init-arg) shift; [ "$#" -gt 0 ] || { echo "Error: --init-arg requires a value" >&2; exit 1; }; INIT_ARGS+=("$1") ;;
    --init-arg=*) INIT_ARGS+=("${1#--init-arg=}") ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

[ -n "$ESTATE" ] || { echo "Error: --estate <dir> is required" >&2; exit 1; }

# relaybrain-clockd.service runs with PrivateTmp=yes: a venv or estate under /tmp
# (or /var/tmp) is invisible to it and the unit fails with status=203/EXEC (E1126).
refuse_private_tmp_path() {
  local what=$1 path=$2 resolved
  resolved=$(realpath -m -- "$path" 2>/dev/null || printf '%s' "$path")
  case "$resolved/" in
    /tmp/*|/var/tmp/*)
      echo "Error: Refusing $what '$path' under /tmp or /var/tmp: relaybrain-clockd.service runs with PrivateTmp=yes and cannot see it (systemd status=203/EXEC). Use a persistent path such as /var/lib/relaybrain (estate) or /opt/relaybrain-venv (venv)." >&2
      return 1 ;;
  esac
  return 0
}
refuse_private_tmp_path "--estate" "$ESTATE" || exit 1
prev_init_arg=""
init_read_only=0
for arg in "${INIT_ARGS[@]}"; do
  case "$arg" in
    --venv=*) refuse_private_tmp_path "--venv" "${arg#--venv=}" || exit 1 ;;
    --read-only) init_read_only=1 ;;
  esac
  if [ "$prev_init_arg" = "--venv" ]; then
    refuse_private_tmp_path "--venv" "$arg" || exit 1
  fi
  prev_init_arg=$arg
done
if [ "$WITH_DIGESTER" = 1 ] && { [ "$READ_ONLY" = 1 ] || [ "$init_read_only" = 1 ]; }; then
  echo "Error: --with-digester enables document uploads and cannot be combined with --read-only." >&2
  exit 1
fi

cd "$SCRIPT_DIR"

env_val() {
  local key=$1 line
  [ -f .env ] || return 1
  line=$(grep -E "^(export )?${key}=" .env | tail -n 1 || true)
  [ -n "$line" ] || return 1
  line=${line#*=}
  line=${line%$'\r'}
  case "$line" in
    \"*\") line=${line#\"}; line=${line%\"} ;;
    \'*\') line=${line#\'}; line=${line%\'} ;;
  esac
  printf '%s' "$line"
}

check_no_placeholders() {
  local pg_pass jwt_sec dash_hash failed=0
  if [ ! -f .env ]; then
    echo "Error: .env not found in $SCRIPT_DIR. Run ./setup.sh interactively first to generate real secrets." >&2
    return 1
  fi
  pg_pass=$(env_val POSTGRES_PASSWORD || true)
  jwt_sec=$(env_val JWT_SECRET || true)
  dash_hash=$(env_val DASHBOARD_PASSWORD_HASH || true)
  if [ -z "$pg_pass" ] || [ "$pg_pass" = "CHANGE_ME_SECURE_PASSWORD" ]; then
    echo "Error: Refusing placeholder POSTGRES_PASSWORD in .env (still empty or CHANGE_ME_SECURE_PASSWORD)." >&2
    failed=1
  fi
  if [ -z "$jwt_sec" ] || [ "$jwt_sec" = "change-this-to-a-random-string" ]; then
    echo "Error: Refusing placeholder JWT_SECRET in .env (still empty or change-this-to-a-random-string)." >&2
    failed=1
  fi
  if [ -z "$dash_hash" ] || [ "$dash_hash" = "changeme" ]; then
    echo "Error: Refusing placeholder DASHBOARD_PASSWORD_HASH in .env (still empty or changeme)." >&2
    failed=1
  fi
  return "$failed"
}

resolve_public_origin() {
  if [ -n "$PUBLIC_ORIGIN_ARG" ]; then
    printf '%s' "${PUBLIC_ORIGIN_ARG%/}"
    return
  fi
  local cors port
  cors=$(env_val CORS_ORIGIN || true)
  if [ -n "$cors" ]; then
    printf '%s' "${cors%/}"
    return
  fi
  port=$(env_val FRONTEND_PORT || true)
  printf 'http://localhost:%s' "${port:-8082}"
}

warn_insecure_public_origin() {
  local origin=$1 rest hostport host
  case "$origin" in
    http://*)
      rest=${origin#http://}
      hostport=${rest%%/*}
      case "$hostport" in
        \[*\]:*) host="[${hostport#\[}"; host="${host%%\]*}]" ;;
        \[*\]) host="$hostport" ;;
        *) host="${hostport%%:*}" ;;
      esac
      case "$host" in
        localhost|127.0.0.1|'[::1]'|::1) ;;
        *)
          echo ""
          echo "Warning: Account sign-in and first-administrator setup require HTTPS or localhost."
          echo "  At ${origin}, browsers drop the Secure session cookie; expose HTTPS before signing in as an Account."
          ;;
      esac
      ;;
  esac
}

print_human_browser_links() {
  local origin
  origin=$(resolve_public_origin)
  echo ""
  echo "Human browser links (open in your browser when prompted):"
  echo "  1. Create the first administrator:        ${origin}/dashboard/"
  echo "  2. Approve Knowledge Source registration: ${origin}/dashboard/admin/services?connector=relaybrain"
  warn_insecure_public_origin "$origin"
}

# Step 1: Validate .env secrets (refuse .env.example placeholders)
if [ ! -f .env ]; then
  if [ "$NON_INTERACTIVE" = 1 ] || [ "$DRY_RUN" = 1 ] || [ ! -t 0 ]; then
    echo "Error: .env not found in $SCRIPT_DIR. Run ./setup.sh interactively first (never starting with .env.example)." >&2
    exit 1
  fi
  echo "[1/5] Configuring RelayHall (.env, relayhall.config.json, relayhall.keys.env)..."
  ./setup.sh
fi
check_no_placeholders || exit 1

command -v docker >/dev/null 2>&1 || { echo "Error: docker is required." >&2; exit 1; }
if [ ! -f relayhall.keys.env ]; then
  if ! docker compose config --format json relayhall-backend 2>/dev/null | python3 -c '
import json, sys
try:
    cfg = json.load(sys.stdin)
except Exception:
    sys.exit(1)
env = ((cfg.get("services") or {}).get("relayhall-backend") or {}).get("environment") or {}
ok = bool(str(env.get("RELAYHALL_CREDENTIAL_KEYS") or "").strip()) and bool(str(env.get("RELAYHALL_CREDENTIAL_ACTIVE_KEY") or "").strip())
sys.exit(0 if ok else 1)
'; then
    echo "Error: relayhall.keys.env missing; run ./setup.sh to provision key sets." >&2
    exit 1
  fi
fi

# Step 2: Validate Compose and build/start RelayHall from source
echo "[2/5] Validating Compose configuration and starting RelayHall (built from source)..."
docker compose config --quiet
if [ "$DRY_RUN" != 1 ]; then
  if [ "$SKIP_BUILD" = 1 ]; then
    docker compose up -d --wait
  else
    docker compose up -d --build --wait
  fi
fi

# Step 3: Drive RelayBrain install via setup.sh
echo "[3/5] Driving RelayBrain Solo-Compose setup (estate: $ESTATE)..."
setup_args=(--with-default-knowledge --install --estate "$ESTATE")
[ "$NON_INTERACTIVE" = 1 ] && setup_args+=(--non-interactive)
[ "$DRY_RUN" = 1 ] && setup_args+=(--dry-run)
[ "$ACCEPT_BOUNDS" = 1 ] && setup_args+=(--accept-measured-bounds)
[ "$WITH_DIGESTER" = 1 ] && setup_args+=(--with-digester)
[ "$READ_ONLY" = 1 ] && setup_args+=(--init-arg --read-only)
for arg in "${INIT_ARGS[@]}"; do
  setup_args+=(--init-arg "$arg")
done

rc=0
./setup.sh "${setup_args[@]}" || rc=$?
if [ "$rc" = 2 ]; then
  print_human_browser_links
  exit 2
elif [ "$rc" != 0 ]; then
  exit "$rc"
fi

# Step 4: Optional keyword-only embedder configuration
if [ "$KEYWORD_ONLY" = 1 ] && [ "$DRY_RUN" != 1 ]; then
  echo "[4/5] Configuring RelayBrain embedder (--keyword-only)..."
  "$RELAYBRAIN_BIN" install embedder --estate "$ESTATE" --keyword-only
else
  echo "[4/5] Embedder step skipped or handled externally."
fi

# Step 5: Final health & verify checks
# The backend answers its health check at /health on BACKEND_PORT; /api/health is the
# frontend's proxied path on FRONTEND_PORT (backend /api/health is 404).
echo "[5/5] Verifying RelayHall health and RelayBrain readiness..."
backend_port=$(env_val BACKEND_PORT || true)
backend_port=${backend_port:-3001}
if [ "$DRY_RUN" != 1 ]; then
  if command -v curl >/dev/null 2>&1; then
    curl -fsS "http://127.0.0.1:${backend_port}/health" >/dev/null \
      || { echo "Error: RelayHall backend health check failed (http://127.0.0.1:${backend_port}/health)" >&2; exit 1; }
  fi
  "$RELAYBRAIN_BIN" install verify --estate "$ESTATE"
fi

echo ""
echo "✅ RelayHall + RelayBrain stack installation verified (estate: $ESTATE)."
print_human_browser_links
echo ""
echo "Final verification command:"
echo "  $RELAYBRAIN_BIN install verify --estate $ESTATE && curl -fsS http://127.0.0.1:${backend_port}/health"
