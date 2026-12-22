#!/usr/bin/env bash
# Streams the primary's binary log to a local spool, continuously (SDD 11.5).
# igpms-backup.sh binlog-ship encrypts closed files from the spool to the NAS.
#   igpms-binlog-stream.sh            (settings from /etc/igpms/backup.env)
# BINLOG_FIRST names the log to start from on a new spool, e.g. binlog.000123
# (default: the oldest log the server still has).
set -euo pipefail
umask 077
ENV_FILE=${IGPMS_BACKUP_ENV:-/etc/igpms/backup.env}
# shellcheck disable=SC1090
[[ -r $ENV_FILE ]] && . "$ENV_FILE"
: "${BACKUP_CNF:?}" "${BINLOG_SPOOL:?}"
MYSQL=${MYSQL:-mysql}
MYSQLBINLOG=${MYSQLBINLOG:-mysqlbinlog}
mkdir -p "$BINLOG_SPOOL"
cd "$BINLOG_SPOOL"
# Start again from the newest file in the spool; it is rewritten from its start.
start=$(ls -1 | grep -E '^[A-Za-z0-9._-]+\.[0-9]{6}$' | LC_ALL=C sort | tail -1 || true)
if [[ -z $start ]]; then
  start=${BINLOG_FIRST:-$("$MYSQL" --defaults-extra-file="$BACKUP_CNF" --batch --skip-column-names -e 'SHOW BINARY LOGS' | head -1 | cut -f1)}
fi
[[ $start =~ ^[A-Za-z0-9._-]+\.[0-9]{6}$ ]] || { echo "cannot tell which binary log to start from" >&2; exit 1; }
# A server ID no real server uses, so the primary sees a distinct replica.
exec "$MYSQLBINLOG" --defaults-extra-file="$BACKUP_CNF" --read-from-remote-server --raw --stop-never \
  --connection-server-id="${BINLOG_SERVER_ID:-4242}" --result-file=./ "$start"
