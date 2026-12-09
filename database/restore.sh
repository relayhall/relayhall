#!/usr/bin/env bash
# Restore a compressed SQL dump into the current RelayHall Compose project.
set -euo pipefail
umask 077

if [ ! -f .env ]; then
  echo "Error: .env not found. Run from the RelayHall repository root." >&2
  exit 1
fi

read_env() {
  local wanted=$1 fallback=$2 key value found=0
  local result=$fallback
  while IFS='=' read -r key value || [ -n "${key:-}" ]; do
    key=${key#export }
    key=${key%%[[:space:]]*}
    if [ "$key" = "$wanted" ]; then
      value=${value%$'\r'}
      case "$value" in
        \"*\") value=${value#\"}; value=${value%\"} ;;
        \'*\') value=${value#\'}; value=${value%\'} ;;
      esac
      result=$value
      found=1
    fi
  done < .env
  if [ "$found" = 1 ] && [ -n "$result" ]; then
    printf '%s' "$result"
  else
    printf '%s' "$fallback"
  fi
}

BACKUP_DIR=${BACKUP_DIR:-$(read_env BACKUP_DIR ./backups)}
ASSUME_YES=false
if [ "${1:-}" = "--yes" ]; then ASSUME_YES=true; shift; fi
BACKUP_FILE=${1:-}

if [ -L "$BACKUP_DIR" ]; then
  echo "Error: BACKUP_DIR must not be a symlink: $BACKUP_DIR" >&2
  exit 1
fi
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

if [ -z "$BACKUP_FILE" ]; then
  mapfile -t BACKUPS < <(python3 - "$BACKUP_DIR" <<'PY'
import os, re, stat, sys
d = sys.argv[1]
pat = re.compile(r"^relayhall_.+\.sql\.gz$")
dfd = os.open(d, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
try:
    rows = []
    for name in os.listdir(dfd):
        if not pat.match(name):
            continue
        st = os.lstat(name, dir_fd=dfd)
        if stat.S_ISREG(st.st_mode):
            rows.append((st.st_mtime_ns, name))
    rows.sort(reverse=True)
    for _m, name in rows:
        print(os.path.join(d, name))
finally:
    os.close(dfd)
PY
  )
  if [ "${#BACKUPS[@]}" -eq 0 ]; then
    echo "No RelayHall backups found in $BACKUP_DIR" >&2
    exit 1
  fi
  printf 'Available backups:\n'
  for i in "${!BACKUPS[@]}"; do printf '  [%d] %s\n' "$((i + 1))" "${BACKUPS[$i]}"; done
  read -r -p "Select backup number: " selection
  [[ "$selection" =~ ^[0-9]+$ ]] || { echo "Invalid selection" >&2; exit 1; }
  [ "$selection" -ge 1 ] && [ "$selection" -le "${#BACKUPS[@]}" ] || { echo "Invalid selection" >&2; exit 1; }
  BACKUP_FILE=${BACKUPS[$((selection - 1))]}
fi

[ -f "$BACKUP_FILE" ] || { echo "Backup not found: $BACKUP_FILE" >&2; exit 1; }
gzip -t "$BACKUP_FILE" || { echo "Backup is not a valid gzip stream: $BACKUP_FILE" >&2; exit 1; }
[ -n "$(docker compose ps --status running -q relayhall-db)" ] || { echo "Database service is not running" >&2; exit 1; }

if ! $ASSUME_YES; then
  read -r -p "Restore $BACKUP_FILE and replace current data? Type yes: " confirm
  [ "$confirm" = yes ] || { echo "Restore cancelled"; exit 0; }
fi

SAFETY_BACKUP="$BACKUP_DIR/pre-restore_$(date +%Y%m%d_%H%M%S).sql.gz"
SAFETY_TEMP=$(mktemp "$BACKUP_DIR/.pre-restore.XXXXXX.sql.gz")
BACKEND_STOPPED=false
RESTART_BACKEND_ON_EXIT=true
cleanup() {
  rm -f -- "$SAFETY_TEMP"
  if $BACKEND_STOPPED && $RESTART_BACKEND_ON_EXIT; then
    docker compose start relayhall-backend >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

restart_backend() {
  if ! docker compose start relayhall-backend >/dev/null; then
    RESTART_BACKEND_ON_EXIT=false
    echo "Backend could not be restarted; leave it stopped and recover manually." >&2
    return 1
  fi
  BACKEND_STOPPED=false
}

docker compose exec -T relayhall-db sh -eu -c \
  'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' | gzip > "$SAFETY_TEMP"
gzip -t "$SAFETY_TEMP"
chmod 600 "$SAFETY_TEMP"
python3 - "$BACKUP_DIR" "$(basename "$SAFETY_TEMP")" "$(basename "$SAFETY_BACKUP")" <<'PY'
import os, stat, sys
d, tmp, dst = sys.argv[1], sys.argv[2], sys.argv[3]
dfd = os.open(d, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
try:
    st = os.lstat(tmp, dir_fd=dfd)
    if not stat.S_ISREG(st.st_mode):
        raise RuntimeError("safety backup temp is not regular")
    fd = os.open(tmp, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=dfd)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, dst, src_dir_fd=dfd, dst_dir_fd=dfd)
    os.fsync(dfd)
finally:
    os.close(dfd)
PY

docker compose stop relayhall-backend >/dev/null
BACKEND_STOPPED=true

if gunzip -c "$BACKUP_FILE" | docker compose exec -T relayhall-db sh -eu -c \
  'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; then
  :
else
  RESTORE_RC=$?
  echo "Restore failed; applying safety backup." >&2
  if gunzip -c "$SAFETY_BACKUP" | docker compose exec -T relayhall-db sh -eu -c \
    'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; then
    restart_backend
    echo "Requested restore failed; safety backup restored and backend restarted." >&2
    exit "$RESTORE_RC"
  else
    ROLLBACK_RC=$?
    RESTART_BACKEND_ON_EXIT=false
    echo "CRITICAL: restore and safety rollback both failed; backend remains stopped for manual recovery." >&2
    exit "$ROLLBACK_RC"
  fi
fi

restart_backend
trap - EXIT
docker compose exec -T relayhall-db sh -eu -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='"'"'public'"'"';"' \
  | sed 's/^/Public tables after restore: /'
printf 'Restore complete. Safety backup: %s\n' "$SAFETY_BACKUP"
