#!/usr/bin/env bash
# Creates the MySQL account for each IGPMS service (SDD 10.5), grants its
# role, and writes the connection secret for the service.
#
#   create-accounts.sh <admin.cnf> <db-host[:port]> <client-host-pattern> <secrets-dir> [--rotate] [service ...]
#
#   db-host[:port]        how services reach the database, e.g. 10.1.20.10:3306
#   client-host-pattern   where services connect from, e.g. 10.1.10.%
#   secrets-dir           e.g. /etc/igpms/secrets (copied to each APP server)
#   --rotate              give existing accounts a new password
#   service               default: api ingest alarm agg poller notify import ai backup
#
# Each account must use TLS (REQUIRE SSL). Passwords are 48 random hex digits
# and go to MySQL on standard input, so they never show in the process list.
# Writes <service>.db-url (mysql://user:password@host/igpms_db), and for the
# backup account backup.cnf, a MySQL option file. All mode 0600.
# AI_DB_HOST sets the host in ai.db-url: the AI service reads the replica (DB-2).
# MYSQL_BIN sets the mysql client (default: mysql).
set -euo pipefail

usage() { echo "usage: $0 <admin.cnf> <db-host[:port]> <client-host-pattern> <secrets-dir> [--rotate] [service ...]" >&2; exit 64; }
[[ $# -ge 4 ]] || usage
CNF=$1; DBHOST=$2; PATTERN=$3; SECRETS=$4; shift 4
ROTATE=0
[[ ${1:-} == --rotate ]] && { ROTATE=1; shift; }
SERVICES=("$@")
[[ ${#SERVICES[@]} -gt 0 ]] || SERVICES=(api ingest alarm agg poller notify import ai backup)
[[ $DBHOST =~ ^[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || { echo "db-host must be host or host:port" >&2; exit 64; }
[[ $PATTERN =~ ^[A-Za-z0-9.%_-]+$ ]] || { echo "client-host-pattern has characters that are not allowed" >&2; exit 64; }
[[ -r $CNF ]] || { echo "cannot read $CNF" >&2; exit 66; }
MYSQL=${MYSQL_BIN:-mysql}
umask 077
mkdir -p "$SECRETS"
q() { "$MYSQL" --defaults-extra-file="$CNF" --batch --skip-column-names; }

for svc in "${SERVICES[@]}"; do
  [[ $svc =~ ^(api|ingest|alarm|agg|poller|notify|import|ai|backup)$ ]] || { echo "unknown service: $svc" >&2; exit 64; }
  user="igpms_$svc"
  role="igpms_${svc}_role"
  [[ $(q <<<"SELECT COUNT(*) FROM mysql.user WHERE user = '$role' AND host = '%'") == 1 ]] \
    || { echo "role $role does not exist: run the migrations first" >&2; exit 65; }
  exists=$(q <<<"SELECT COUNT(*) FROM mysql.user WHERE user = '$user' AND host = '$PATTERN'")
  if [[ $exists == 1 && $ROTATE -eq 0 ]]; then
    echo "$user@$PATTERN exists; left unchanged (use --rotate for a new password)"
    continue
  fi
  pw=$(openssl rand -hex 24)
  if [[ $exists == 1 ]]; then
    q <<<"ALTER USER '$user'@'$PATTERN' IDENTIFIED BY '$pw';"
    echo "$user@$PATTERN: new password"
  else
    q <<<"CREATE USER '$user'@'$PATTERN' IDENTIFIED BY '$pw' REQUIRE SSL PASSWORD EXPIRE NEVER;
          GRANT '$role' TO '$user'@'$PATTERN';
          SET DEFAULT ROLE '$role' TO '$user'@'$PATTERN';"
    echo "$user@$PATTERN: created with $role"
  fi
  host=$DBHOST
  [[ $svc == ai && -n ${AI_DB_HOST:-} ]] && host=$AI_DB_HOST
  if [[ $svc == backup ]]; then
    printf '[client]\nuser=%s\npassword=%s\nhost=%s\nport=%s\nssl-mode=REQUIRED\n' "$user" "$pw" "${host%%:*}" "$([[ $host == *:* ]] && echo "${host##*:}" || echo 3306)" > "$SECRETS/backup.cnf.new"
    mv "$SECRETS/backup.cnf.new" "$SECRETS/backup.cnf"
  else
    printf 'mysql://%s:%s@%s/igpms_db\n' "$user" "$pw" "$host" > "$SECRETS/$svc.db-url.new"
    mv "$SECRETS/$svc.db-url.new" "$SECRETS/$svc.db-url"
  fi
done
echo "secrets written to $SECRETS; restart the services whose password changed"
