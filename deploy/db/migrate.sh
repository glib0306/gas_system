#!/usr/bin/env bash
# Applies the database migrations that are not yet in schema_migrations, in
# order, stopping at the first error (SDD 11.4 step 3). Run on the primary.
#
#   migrate.sh <admin.cnf> <migrations-dir> (--backup-id N | --fresh) [--dry-run]
#
# admin.cnf is a MySQL option file for an administrator account, mode 0600:
#   [client]
#   user=...
#   password=...
#   host=...
#   ssl-mode=VERIFY_IDENTITY
#   ssl-ca=/etc/igpms/secrets/site-ca.pem
#
# --backup-id N   required for an existing database: the backup_records row
#                 of a successful backup finished in the last 24 hours, the
#                 restore point if a migration goes wrong.
# --fresh         only when igpms_db does not exist yet (first install).
# MYSQL_BIN       the mysql client to use (default: mysql).
set -euo pipefail

usage() { echo "usage: $0 <admin.cnf> <migrations-dir> (--backup-id N | --fresh) [--dry-run]" >&2; exit 64; }
[[ $# -ge 3 ]] || usage
CNF=$1; DIR=$2; shift 2
BACKUP_ID=""; FRESH=0; DRY=0
while [[ $# -gt 0 ]]; do
  case $1 in
    --backup-id) [[ $# -ge 2 && $2 =~ ^[0-9]+$ ]] || usage; BACKUP_ID=$2; shift 2 ;;
    --fresh) FRESH=1; shift ;;
    --dry-run) DRY=1; shift ;;
    *) usage ;;
  esac
done
[[ -r $CNF ]] || { echo "cannot read $CNF" >&2; exit 66; }
[[ -d $DIR ]] || { echo "no such folder: $DIR" >&2; exit 66; }
MYSQL=${MYSQL_BIN:-mysql}
q() { "$MYSQL" --defaults-extra-file="$CNF" --batch --skip-column-names -e "$1"; }
log() { printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*"; }

EXISTS=$(q "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = 'igpms_db'")
if [[ $EXISTS == 0 ]]; then
  [[ $FRESH -eq 1 ]] || { echo "igpms_db does not exist; use --fresh for a first install" >&2; exit 65; }
  APPLIED=""
else
  [[ $FRESH -eq 0 ]] || { echo "igpms_db already exists; --fresh is only for a first install" >&2; exit 65; }
  [[ -n $BACKUP_ID ]] || { echo "give --backup-id: the backup to restore if a migration fails" >&2; exit 65; }
  OK=$(q "SELECT COUNT(*) FROM igpms_db.backup_records WHERE id = $BACKUP_ID AND status = 'ok'
          AND kind IN ('full', 'incremental') AND finished_at >= UTC_TIMESTAMP(3) - INTERVAL 24 HOUR")
  [[ $OK == 1 ]] || { echo "backup $BACKUP_ID is not a successful full or incremental backup from the last 24 hours" >&2; exit 65; }
  APPLIED=$(q "SELECT version FROM igpms_db.schema_migrations ORDER BY version")
fi

# Migration files: NNN_name.sql. Anything else in the folder is an error.
FILES=()
while IFS= read -r f; do FILES+=("$f"); done < <(cd "$DIR" && ls -1 | LC_ALL=C sort)
PENDING=()
KNOWN=""
for f in "${FILES[@]}"; do
  [[ $f =~ ^([0-9]{3})_[a-z0-9_]+\.sql$ ]] || { echo "unexpected file in $DIR: $f" >&2; exit 65; }
  v=${BASH_REMATCH[1]}
  KNOWN+="$v"$'\n'
  grep -qx "$v" <<<"$APPLIED" || PENDING+=("$f")
done
# A database that has migrations this release does not know is newer than it.
for v in $APPLIED; do
  grep -qx "$v" <<<"$KNOWN" || { echo "the database has migration $v, which this release does not have: refusing to go on" >&2; exit 65; }
done
# Migrations apply in order: none may be pending before one already applied.
if [[ ${#PENDING[@]} -gt 0 && -n $APPLIED ]]; then
  first=${PENDING[0]:0:3}; last=$(tail -1 <<<"$APPLIED")
  [[ $first > $last ]] || { echo "migration $first is pending but $last is applied: fix by hand" >&2; exit 65; }
fi

if [[ ${#PENDING[@]} -eq 0 ]]; then log "nothing to apply; database is at $(tail -1 <<<"$APPLIED")"; exit 0; fi
log "pending: ${PENDING[*]}"
[[ $DRY -eq 0 ]] || { log "dry run: nothing applied"; exit 0; }

for f in "${PENDING[@]}"; do
  v=${f:0:3}
  log "applying $f"
  if ! "$MYSQL" --defaults-extra-file="$CNF" --batch < "$DIR/$f"; then
    echo "migration $f FAILED. Stop here. Check the error, then restore backup ${BACKUP_ID:-(none, first install)} if needed." >&2
    exit 1
  fi
  [[ $(q "SELECT COUNT(*) FROM igpms_db.schema_migrations WHERE version = '$v'") == 1 ]] \
    || { echo "migration $f ran but did not record version $v" >&2; exit 1; }
done
log "done; database is at ${PENDING[-1]:0:3}"
log "record it: install.sh writes the release entry, or run services/api/dist/tools/auditEvent.js --action db.migrate"
