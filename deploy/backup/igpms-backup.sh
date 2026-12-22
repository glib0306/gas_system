#!/usr/bin/env bash
# IGPMS database backups (SDD 11.5). Runs on the database server, natively.
#
#   igpms-backup.sh full          full backup (nightly)
#   igpms-backup.sh incremental   incremental on top of the last backup (every 6 hours)
#   igpms-backup.sh binlog-ship   encrypt closed binary logs from the spool to the NAS (every 5 minutes)
#   igpms-backup.sh restore-test  restore the latest chain to a scratch server and check it (monthly)
#   igpms-backup.sh prune         remove backups older than the retention
#
# Every run is recorded in igpms_db.backup_records. Settings in /etc/igpms/backup.env
# (or the file in IGPMS_BACKUP_ENV):
#   BACKUP_DIR        NAS mount, e.g. /mnt/igpms-backup
#   BACKUP_CNF        MySQL option file of the igpms_backup account (create-accounts.sh)
#   RECORD_CNF        option file for writing backup_records on the primary; default BACKUP_CNF
#   BACKUP_KEY_FILE   XtraBackup encryption key; keep it off the NAS (SRS 10 item 14)
#   BINLOG_CERT       certificate whose public key encrypts shipped binary logs;
#                     its private key is kept off the NAS and off this server
#   BINLOG_SPOOL      local folder igpms-binlog-stream.sh writes to
#   KEEP_DAYS         default 35
#   RESTORE_DIR       scratch folder for restore-test (local disk, not the NAS)
#   RESTORE_KEY_FILE  XtraBackup key for restore-test, default BACKUP_KEY_FILE
#   XTRABACKUP, XBSTREAM, MYSQL, MYSQLD, MYSQLADMIN   tool paths (defaults: on PATH)
set -euo pipefail
umask 077

ENV_FILE=${IGPMS_BACKUP_ENV:-/etc/igpms/backup.env}
# shellcheck disable=SC1090
[[ -r $ENV_FILE ]] && . "$ENV_FILE"
: "${BACKUP_DIR:?BACKUP_DIR is not set}" "${BACKUP_CNF:?BACKUP_CNF is not set}"
RECORD_CNF=${RECORD_CNF:-$BACKUP_CNF}
KEEP_DAYS=${KEEP_DAYS:-35}
XTRABACKUP=${XTRABACKUP:-xtrabackup}
XBSTREAM=${XBSTREAM:-xbstream}
MYSQL=${MYSQL:-mysql}
MYSQLD=${MYSQLD:-mysqld}
MYSQLADMIN=${MYSQLADMIN:-mysqladmin}
DATA=$BACKUP_DIR/data
BINLOGS=$BACKUP_DIR/binlog

log() { printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
sql() { "$MYSQL" --defaults-extra-file="$RECORD_CNF" --batch --skip-column-names igpms_db -e "$1"; }
# SQL string literal for text we did not write (error output, paths).
lit() { local s=${1//\\/\\\\}; s=${s//\'/\\\'}; printf "'%s'" "$s"; }
stamp() { date -u +%Y%m%dT%H%M%SZ; }
sha() { sha256sum "$1" | cut -c1-64; }
size() { wc -c < "$1" | tr -d ' '; }

RECORD_ID=""
ERRLOG=$(mktemp)
trap 'rm -f "$ERRLOG"' EXIT
record_start() { RECORD_ID=$(sql "INSERT INTO backup_records (kind, started_at, status) VALUES ('$1', UTC_TIMESTAMP(3), 'running'); SELECT LAST_INSERT_ID();"); }
record_ok() { # location size sha256 [notes]
  sql "UPDATE backup_records SET status = 'ok', finished_at = UTC_TIMESTAMP(3), location = $(lit "$1"), size_bytes = $2,
         sha256 = '$3', notes = $( [[ -n ${4:-} ]] && lit "$4" || echo NULL) WHERE id = $RECORD_ID"
}
record_failed() {
  [[ -n $RECORD_ID ]] || return 0
  local notes; notes=$(tail -c 4000 "$ERRLOG" 2>/dev/null || true)
  sql "UPDATE backup_records SET status = 'failed', finished_at = UTC_TIMESTAMP(3), notes = $(lit "${1:-}${notes:+: $notes}") WHERE id = $RECORD_ID" || true
}
fail() { log "FAILED: $*"; record_failed "$*"; exit 1; }

# The last good full or incremental backup, as "id location".
last_backup() { sql "SELECT id, location FROM backup_records WHERE status = 'ok' AND kind IN ('full', 'incremental') ORDER BY started_at DESC, id DESC LIMIT 1"; }

backup() { # full | incremental
  local kind=$1 base_lsn=""
  : "${BACKUP_KEY_FILE:?BACKUP_KEY_FILE is not set}"
  if [[ $kind == incremental ]]; then
    local last; last=$(last_backup)
    [[ -n $last ]] || { log "no earlier backup: run a full backup first"; exit 1; }
    base_lsn=$(cut -f2 <<<"$last")/lsn
  fi
  record_start "$kind"
  local dir; dir=$DATA/$(stamp)-$kind
  mkdir -p "$dir/lsn"
  [[ -z $base_lsn || -f $base_lsn/xtrabackup_checkpoints ]] || fail "base backup $base_lsn has no checkpoints file"
  log "$kind backup to $dir"
  local tmp; tmp=$(mktemp -d)
  if ! "$XTRABACKUP" --defaults-extra-file="$BACKUP_CNF" --backup --stream=xbstream \
        --encrypt=AES256 --encrypt-key-file="$BACKUP_KEY_FILE" \
        --extra-lsndir="$dir/lsn" --target-dir="$tmp" \
        ${base_lsn:+--incremental-basedir="$base_lsn"} \
        > "$dir/backup.xbstream" 2> "$ERRLOG"; then
    rm -rf "$tmp" "$dir"
    fail "xtrabackup exited with an error"
  fi
  rm -rf "$tmp"
  [[ -s $dir/backup.xbstream && -f $dir/lsn/xtrabackup_checkpoints ]] || { rm -rf "$dir"; fail "xtrabackup wrote no data or no checkpoints"; }
  local h; h=$(sha "$dir/backup.xbstream")
  echo "$h  backup.xbstream" > "$dir/backup.xbstream.sha256"
  record_ok "$dir" "$(size "$dir/backup.xbstream")" "$h" "${base_lsn:+base $base_lsn}"
  log "$kind backup $RECORD_ID ok"
}

binlog_ship() {
  : "${BINLOG_CERT:?BINLOG_CERT is not set}" "${BINLOG_SPOOL:?BINLOG_SPOOL is not set}"
  # Close the current binary log so no more than ~10 minutes of changes wait
  # in it (recovery point about 15 minutes, SDD 11.5).
  local flag=$BINLOG_SPOOL/.last-flush now; now=$(date +%s)
  if [[ ! -f $flag || $(( now - $(cat "$flag") )) -ge 600 ]]; then
    "$MYSQL" --defaults-extra-file="$BACKUP_CNF" -e 'FLUSH BINARY LOGS' && echo "$now" > "$flag"
    sleep 2
  fi
  mkdir -p "$BINLOGS"
  # mysqlbinlog --raw writes each log under its own name; the newest is still open.
  local files=() f
  while IFS= read -r f; do files+=("$f"); done < <(cd "$BINLOG_SPOOL" && ls -1 | grep -E '^[A-Za-z0-9._-]+\.[0-9]{6}$' | LC_ALL=C sort)
  [[ ${#files[@]} -gt 1 ]] || { log "no closed binary log to ship"; return 0; }
  unset 'files[${#files[@]}-1]'
  for f in "${files[@]}"; do
    record_start binlog
    local out; out=$BINLOGS/$(stamp)-$f.cms
    openssl cms -encrypt -binary -aes256 -outform DER -in "$BINLOG_SPOOL/$f" -out "$out.part" "$BINLOG_CERT" 2> "$ERRLOG" \
      || fail "could not encrypt $f"
    mv "$out.part" "$out"
    record_ok "$out" "$(size "$out")" "$(sha "$out")" "binary log $f, $(size "$BINLOG_SPOOL/$f") bytes before encryption"
    rm -f "$BINLOG_SPOOL/$f"
    log "shipped $f"
  done
}

restore_test() {
  : "${RESTORE_DIR:?RESTORE_DIR is not set}"
  local key=${RESTORE_KEY_FILE:-${BACKUP_KEY_FILE:?BACKUP_KEY_FILE is not set}}
  record_start restore_test
  # The newest full backup and every incremental after it, oldest first.
  local chain
  chain=$(sql "SELECT id, location, sha256, kind FROM backup_records WHERE status = 'ok' AND kind IN ('full', 'incremental')
               AND started_at >= (SELECT MAX(started_at) FROM backup_records WHERE status = 'ok' AND kind = 'full')
               ORDER BY started_at, id")
  [[ -n $chain ]] || fail "no full backup to restore"
  local work=$RESTORE_DIR/work base="" ids=() id loc hash kind n=0 total
  total=$(wc -l <<<"$chain")
  rm -rf "$work"; mkdir -p "$work"
  while IFS=$'\t' read -r id loc hash kind; do
    n=$((n + 1)); ids+=("$id")
    [[ $(sha "$loc/backup.xbstream") == "$hash" ]] || fail "backup $id does not match its recorded SHA-256"
    local dir=$work/$n; mkdir -p "$dir"
    "$XBSTREAM" -x -C "$dir" < "$loc/backup.xbstream" 2> "$ERRLOG" || fail "xbstream could not unpack backup $id"
    "$XTRABACKUP" --decrypt=AES256 --encrypt-key-file="$key" --remove-original --target-dir="$dir" 2> "$ERRLOG" || fail "could not decrypt backup $id"
    local only_log=--apply-log-only
    [[ $n -eq $total ]] && only_log=""
    if [[ $kind == full ]]; then
      base=$dir
      "$XTRABACKUP" --prepare $only_log --target-dir="$base" 2> "$ERRLOG" || fail "prepare failed on backup $id"
    else
      "$XTRABACKUP" --prepare $only_log --target-dir="$base" --incremental-dir="$dir" 2> "$ERRLOG" || fail "prepare failed on backup $id"
    fi
  done <<<"$chain"

  # Start a private server on the restored files, with no network, and check it.
  local sock=$RESTORE_DIR/mysqld.sock pid
  "$MYSQLD" --no-defaults --datadir="$base" --socket="$sock" --skip-networking --skip-replica-start \
    --pid-file="$RESTORE_DIR/mysqld.pid" --log-error="$RESTORE_DIR/mysqld.err" &
  pid=$!
  local up=0
  for _ in $(seq 1 120); do
    "$MYSQLADMIN" --no-defaults --socket="$sock" -uroot ping >/dev/null 2>&1 && { up=1; break; }
    sleep 1
  done
  stop_restored() { "$MYSQLADMIN" --no-defaults --socket="$sock" -uroot shutdown >/dev/null 2>&1 || kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
  [[ $up -eq 1 ]] || { cp "$RESTORE_DIR/mysqld.err" "$ERRLOG" 2>/dev/null || true; stop_restored; fail "the restored server did not start"; }
  local r
  r=$("$MYSQL" --no-defaults --socket="$sock" -uroot --batch --skip-column-names -e \
      "SELECT CONCAT_WS(' ', (SELECT MAX(version) FROM igpms_db.schema_migrations), (SELECT COUNT(*) FROM igpms_db.audit_log),
              (SELECT last_id FROM igpms_db.audit_chain_head WHERE id = 1), (SELECT COUNT(*) FROM igpms_db.alarms))" 2> "$ERRLOG") \
    || { stop_restored; fail "the restored database could not be read"; }
  stop_restored
  local version audit head alarms
  read -r version audit head alarms <<<"$r"
  [[ $audit -le $head ]] || fail "audit_log has $audit rows but the chain head is $head"
  local idlist; idlist=$(IFS=,; echo "${ids[*]}")
  sql "UPDATE backup_records SET verified_at = UTC_TIMESTAMP(3) WHERE id IN ($idlist)"
  record_ok "$RESTORE_DIR" 0 "$(printf '%s' "$r" | sha256sum | cut -c1-64)" \
    "restored backups $idlist: schema $version, $audit audit records, $alarms alarms. Run verifyAuditChain on a copy for a full hash check."
  rm -rf "$work"
  log "restore test $RECORD_ID ok: backups $idlist, schema $version"
}

prune() {
  # Keep everything from the newest full backup taken at or before the cutoff,
  # so any moment in the last KEEP_DAYS can still be restored (full backup,
  # incrementals, then binary logs).
  local cutoff keep
  cutoff=$(date -u -d "-$KEEP_DAYS days" +%Y%m%dT%H%M%SZ)
  keep=$(cd "$DATA" 2>/dev/null && ls -1d *-full 2>/dev/null | LC_ALL=C sort | awk -v c="$cutoff" '$0 <= c' | tail -1)
  [[ -n $keep ]] || keep=$(cd "$DATA" 2>/dev/null && ls -1d *-full 2>/dev/null | LC_ALL=C sort | head -1)
  [[ -n $keep ]] || { log "no full backup: nothing pruned"; return 0; }
  local from=${keep%%-*} d n=0
  for d in "$DATA"/*-full "$DATA"/*-incremental "$BINLOGS"/*.cms; do
    [[ -e $d ]] || continue
    local name; name=$(basename "$d")
    if [[ ${name%%-*} < $from ]]; then
      rm -rf "$d"; n=$((n + 1))
      sql "UPDATE backup_records SET notes = CONCAT(COALESCE(notes, ''), ' [pruned $(date -u +%F)]') WHERE location = $(lit "$d") AND status = 'ok'"
    fi
  done
  log "pruned $n item(s) older than $from"
}

case ${1:-} in
  full | incremental) backup "$1" ;;
  binlog-ship) binlog_ship ;;
  restore-test) restore_test ;;
  prune) prune ;;
  *) echo "usage: $0 full|incremental|binlog-ship|restore-test|prune" >&2; exit 64 ;;
esac
