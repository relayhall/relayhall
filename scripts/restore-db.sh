#!/usr/bin/env bash

#############################################
# RelayHall PostgreSQL Restore Script
#############################################
# Restores a backup to the production database
#############################################

set -euo pipefail
umask 077

# Configuration
BACKUP_DIR="${BACKUP_DIR:-./data/backups}"
LOG_FILE="${BACKUP_DIR}/restore.log"
CONTAINER_NAME="${CONTAINER_NAME:-relayhall-db}"
DB_NAME="${DB_NAME:-relayhall}"
DB_USER="${DB_USER:-relayhall_prod}"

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

# Logging function
log() {
    local msg="[$(date '+%Y-%m-%d %H:%M:%S')] $1"
    if [ -d "${BACKUP_DIR}" ]; then
        echo "${msg}" | tee -a "${LOG_FILE}"
    else
        echo "${msg}" >&2
    fi
}

# Error handler (always writes to stderr so callers catch failures even when logging to file)
error_exit() {
    local msg="[$(date '+%Y-%m-%d %H:%M:%S')] ERROR: $1"
    if [ -d "${BACKUP_DIR}" ]; then
        printf '%s\n' "${msg}" | tee -a "${LOG_FILE}" >&2
    else
        printf '%s\n' "${msg}" >&2
    fi
    exit 1
}

# Usage
usage() {
    echo "Usage: $0 [--yes] <backup-file>"
    echo ""
    if [ -d "${BACKUP_DIR}" ]; then
        echo "Available backups:"
        find "${BACKUP_DIR}" -maxdepth 1 -name "relayhall-prod-*.sql.gz" -type f -printf "%f\n" | sort -r | head -10
    fi
    exit 1
}

ASSUME_YES=false
if [ "${1:-}" = "--yes" ]; then
    ASSUME_YES=true
    shift
fi

# Check arguments
if [ $# -ne 1 ]; then
    usage
fi

BACKUP_FILE="$1"

# If only filename provided, prepend backup directory
if [[ "${BACKUP_FILE}" != /* ]]; then
    BACKUP_PATH="${BACKUP_DIR}/${BACKUP_FILE}"
else
    BACKUP_PATH="${BACKUP_FILE}"
fi

# Validate backup file and gzip integrity BEFORE writing logs or dropping live data
if [ ! -f "${BACKUP_PATH}" ]; then
    error_exit "Backup file does not exist: ${BACKUP_PATH}"
fi
if [ ! -s "${BACKUP_PATH}" ]; then
    error_exit "Backup file is empty: ${BACKUP_PATH}"
fi
if ! gzip -t "${BACKUP_PATH}" 2>/dev/null; then
    error_exit "Backup file is not a valid gzip stream: ${BACKUP_PATH}"
fi

# Check if container is running
if ! "${DOCKER_CMD[@]}" ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
    error_exit "Container ${CONTAINER_NAME} is not running"
fi

# Start restore
log "=========================================="
log "Starting restore from: $(basename "${BACKUP_PATH}")"

# Warning prompt
if ! $ASSUME_YES; then
    echo ""
    echo "⚠️  WARNING: This will OVERWRITE the current database!"
    echo "   Database: ${DB_NAME}"
    echo "   Container: ${CONTAINER_NAME}"
    echo "   Backup: $(basename "${BACKUP_PATH}")"
    echo ""
    read -p "Are you sure you want to continue? (yes/no): " -r
    if [[ ! $REPLY =~ ^[Yy][Ee][Ss]$ ]]; then
        log "Restore cancelled by user"
        exit 0
    fi
fi

# Drop existing connections
log "Terminating existing database connections..."
"${DOCKER_CMD[@]}" exec "${CONTAINER_NAME}" psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d postgres -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME}' AND pid <> pg_backend_pid();" \
    </dev/null || log "Warning: Could not terminate all connections"

# Drop and recreate database
log "Dropping database ${DB_NAME}..."
"${DOCKER_CMD[@]}" exec "${CONTAINER_NAME}" psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d postgres -c "DROP DATABASE IF EXISTS ${DB_NAME};" \
    </dev/null || error_exit "Failed to drop database"

log "Creating database ${DB_NAME}..."
"${DOCKER_CMD[@]}" exec "${CONTAINER_NAME}" psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d postgres -c "CREATE DATABASE ${DB_NAME} OWNER ${DB_USER};" \
    </dev/null || error_exit "Failed to create database"

# Restore backup
log "Restoring database from backup..."
if gunzip -c "${BACKUP_PATH}" | "${DOCKER_CMD[@]}" exec -i "${CONTAINER_NAME}" psql -v ON_ERROR_STOP=1 -U "${DB_USER}" -d "${DB_NAME}"; then
    log "SUCCESS: Database restored from $(basename "${BACKUP_PATH}")"
else
    error_exit "Failed to restore database"
fi

log "Restore completed successfully"
log "=========================================="

exit 0
