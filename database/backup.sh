#!/usr/bin/env bash
# Create an atomically published, compressed PostgreSQL dump for this Compose project.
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
KEEP_BACKUPS=${KEEP_BACKUPS:-$(read_env KEEP_BACKUPS 7)}
if [[ ! "$KEEP_BACKUPS" =~ ^[0-9]+$ ]]; then
  echo "Error: KEEP_BACKUPS must be a non-negative integer (got '$KEEP_BACKUPS')." >&2
  exit 1
fi
if [ -L "$BACKUP_DIR" ]; then
  echo "Error: BACKUP_DIR must not be a symlink: $BACKUP_DIR" >&2
  exit 1
fi
if [ -e "$BACKUP_DIR" ] && [ ! -d "$BACKUP_DIR" ]; then
  echo "Error: BACKUP_DIR is not a directory: $BACKUP_DIR" >&2
  exit 1
fi
command -v python3 >/dev/null 2>&1 || { echo "Error: python3 is required for durable backup publish and prune." >&2; exit 1; }

TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_NAME="relayhall_${TIMESTAMP}.sql.gz"
BACKUP_FILE="$BACKUP_DIR/$BACKUP_NAME"

if [ -z "$(docker compose ps --status running -q relayhall-db)" ]; then
  echo "Error: the relayhall-db Compose service is not running." >&2
  echo "Start it with: docker compose up -d relayhall-db" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
TEMP_FILE=$(mktemp "$BACKUP_DIR/.relayhall_${TIMESTAMP}.XXXXXX.sql.gz")
TEMP_NAME=$(basename "$TEMP_FILE")
cleanup_partial() { rm -f -- "$TEMP_FILE"; }
trap cleanup_partial EXIT

echo "Creating $BACKUP_FILE"
docker compose exec -T relayhall-db sh -eu -c \
  'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' \
  | gzip > "$TEMP_FILE"
gzip -t "$TEMP_FILE"
chmod 600 "$TEMP_FILE"

python3 - "$BACKUP_DIR" "$TEMP_NAME" "$BACKUP_NAME" "$KEEP_BACKUPS" <<'PY'
import os
import re
import stat
import sys

backup_dir, temp_name, backup_name, keep_raw = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
keep = int(keep_raw)
pattern = re.compile(r"^relayhall_.+\.sql\.gz$")

dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
dir_fd = os.open(backup_dir, dir_flags)
try:
    st_tmp = os.lstat(temp_name, dir_fd=dir_fd)
    if not stat.S_ISREG(st_tmp.st_mode):
        raise RuntimeError(f"Refusing non-regular temp backup: {temp_name}")
    tfd = os.open(temp_name, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=dir_fd)
    try:
        os.fsync(tfd)
    finally:
        os.close(tfd)

    os.replace(temp_name, backup_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    os.fsync(dir_fd)

    if keep > 0:
        entries = []
        for name in os.listdir(dir_fd):
            if not pattern.match(name):
                continue
            st = os.lstat(name, dir_fd=dir_fd)
            if not stat.S_ISREG(st.st_mode):
                continue
            entries.append((name == backup_name, st.st_mtime_ns, name, st.st_dev, st.st_ino))
        entries.sort(reverse=True)
        for _is_cur, _mtime, name, exp_dev, exp_ino in entries[keep:]:
            if name == backup_name:
                continue
            st2 = os.lstat(name, dir_fd=dir_fd)
            if not stat.S_ISREG(st2.st_mode) or (st2.st_dev, st2.st_ino) != (exp_dev, exp_ino):
                raise RuntimeError(f"Refusing inode-mismatched unlink: {name}")
            os.unlink(name, dir_fd=dir_fd)
        os.fsync(dir_fd)
finally:
    os.close(dir_fd)
PY
trap - EXIT

printf 'Backup complete: %s (%s)\n' "$BACKUP_FILE" "$(du -h "$BACKUP_FILE" | cut -f1)"
