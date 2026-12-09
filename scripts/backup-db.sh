#!/usr/bin/env bash

#############################################
# RelayHall PostgreSQL Backup Script
#############################################
# Backs up the production database, compresses it,
# and rotates old backups (keeps 7 days)
#############################################

set -euo pipefail
umask 077

# Configuration
BACKUP_DIR="${BACKUP_DIR:-./data/backups}"
LOG_FILE="${BACKUP_DIR}/backup.log"
CONTAINER_NAME="${CONTAINER_NAME:-relayhall-db}"
DB_NAME="${DB_NAME:-relayhall}"
DB_USER="${DB_USER:-relayhall_prod}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
TIMESTAMP=$(date +"%Y%m%d-%H%M%S")
BACKUP_FILE="relayhall-prod-${TIMESTAMP}.sql.gz"
BACKUP_PATH="${BACKUP_DIR}/${BACKUP_FILE}"

if [ -n "${RELAYHALL_DOCKER_CMD:-}" ]; then
    read -r -a DOCKER_CMD <<< "${RELAYHALL_DOCKER_CMD}"
elif [ "$(id -u)" = 0 ]; then
    DOCKER_CMD=(docker)
else
    DOCKER_CMD=(sudo docker)
fi

[[ "${CONTAINER_NAME}" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "ERROR: Invalid container name: ${CONTAINER_NAME}" >&2; exit 1; }
[[ "${DB_NAME}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "ERROR: Invalid database name: ${DB_NAME}" >&2; exit 1; }
[[ "${DB_USER}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "ERROR: Invalid database user: ${DB_USER}" >&2; exit 1; }
if [[ ! "${RETENTION_DAYS}" =~ ^[0-9]+$ ]]; then
    echo "ERROR: RETENTION_DAYS must be a non-negative integer (got '${RETENTION_DAYS}')" >&2
    exit 1
fi
if [ -L "${BACKUP_DIR}" ]; then
    echo "ERROR: Backup directory must not be a symlink: ${BACKUP_DIR}" >&2
    exit 1
fi
if [ -L "${LOG_FILE}" ]; then
    echo "ERROR: Log file must not be a symlink: ${LOG_FILE}" >&2
    exit 1
fi

# Logging function (only tees once BACKUP_DIR exists so pre-dir errors never mask themselves)
log() {
    local msg="[$(date '+%Y-%m-%d %H:%M:%S')] $1"
    if [ -d "${BACKUP_DIR}" ]; then
        echo "${msg}" | tee -a "${LOG_FILE}"
    else
        echo "${msg}" >&2
    fi
}

# Error handler (always writes to stderr so callers/cron catch failures even when logging to file)
error_exit() {
    local msg="[$(date '+%Y-%m-%d %H:%M:%S')] ERROR: $1"
    if [ -d "${BACKUP_DIR}" ]; then
        printf '%s\n' "${msg}" | tee -a "${LOG_FILE}" >&2
    else
        printf '%s\n' "${msg}" >&2
    fi
    exit 1
}

# Check if backup directory exists before writing logs or backups
if [ ! -d "${BACKUP_DIR}" ]; then
    error_exit "Backup directory ${BACKUP_DIR} does not exist"
fi
chmod 700 "${BACKUP_DIR}"
command -v python3 >/dev/null 2>&1 || error_exit "python3 is required for durable backup publish and prune"

# Start backup
log "=========================================="
log "Starting backup: ${BACKUP_FILE}"

# Check if container is running
if ! "${DOCKER_CMD[@]}" ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
    error_exit "Container ${CONTAINER_NAME} is not running"
fi

# Perform atomic backup into a temp file, validate gzip, fsync file+dir before pruning
TEMP_PATH=$(mktemp "${BACKUP_DIR}/.relayhall-prod-${TIMESTAMP}.XXXXXX.sql.gz")
TEMP_NAME=$(basename "${TEMP_PATH}")
cleanup_partial() { rm -f -- "${TEMP_PATH}"; }
trap cleanup_partial EXIT

log "Dumping database ${DB_NAME}..."
if ! "${DOCKER_CMD[@]}" exec "${CONTAINER_NAME}" pg_dump -U "${DB_USER}" "${DB_NAME}" </dev/null | gzip > "${TEMP_PATH}"; then
    error_exit "Failed to create database backup"
fi

if [ ! -s "${TEMP_PATH}" ] || ! gzip -t "${TEMP_PATH}"; then
    error_exit "Backup file is empty or failed gzip verification"
fi
chmod 600 "${TEMP_PATH}"

log "Publishing and rotating old backups (retention: ${RETENTION_DAYS} days)..."
DELETED_COUNT=0
while IFS= read -r pruned_name; do
    [ -n "${pruned_name}" ] || continue
    log "Deleted old backup: ${pruned_name}"
    DELETED_COUNT=$((DELETED_COUNT + 1))
done < <(python3 - "${BACKUP_DIR}" "${TEMP_NAME}" "${BACKUP_FILE}" "${RETENTION_DAYS}" <<'PY'
import os
import re
import stat
import sys
import time

backup_dir, temp_name, backup_name, days_raw = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
cutoff_ns = int(time.time() * 1e9) - int(days_raw) * 86400 * 1_000_000_000
pattern = re.compile(r"^relayhall-prod-.+\.sql\.gz$")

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

    entries = []
    for name in os.listdir(dir_fd):
        if not pattern.match(name):
            continue
        st = os.lstat(name, dir_fd=dir_fd)
        if not stat.S_ISREG(st.st_mode):
            continue
        entries.append((name == backup_name, st.st_mtime_ns, name, st.st_dev, st.st_ino))
    entries.sort(reverse=True)
    # Never prune the just-published backup, and always retain at least one newest verified backup.
    for idx, (is_cur, mtime_ns, name, exp_dev, exp_ino) in enumerate(entries):
        if idx == 0 or is_cur:
            continue
        if mtime_ns < cutoff_ns:
            st2 = os.lstat(name, dir_fd=dir_fd)
            if not stat.S_ISREG(st2.st_mode) or (st2.st_dev, st2.st_ino) != (exp_dev, exp_ino):
                raise RuntimeError(f"Refusing inode-mismatched unlink: {name}")
            os.unlink(name, dir_fd=dir_fd)
            print(name)
    os.fsync(dir_fd)
finally:
    os.close(dir_fd)
PY
)
trap - EXIT

BACKUP_SIZE=$(du -h "${BACKUP_PATH}" | cut -f1)
log "SUCCESS: Backup created: ${BACKUP_FILE} (${BACKUP_SIZE})"

if [ "${DELETED_COUNT}" -eq 0 ]; then
    log "No old backups to delete"
else
    log "Deleted ${DELETED_COUNT} old backup(s)"
fi

# Count remaining regular backups cleanly
BACKUP_COUNT=$(find "${BACKUP_DIR}" -maxdepth 1 -name "relayhall-prod-*.sql.gz" -type f | wc -l)
log "Total backups: ${BACKUP_COUNT}"

log "Backup completed successfully"
log "=========================================="

exit 0
