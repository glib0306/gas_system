#!/usr/bin/env bash
# Installs a release bundle on an application server (SDD 11.4).
#
#   install.sh <igpms-VERSION.tar> [--restart] [--reason "<change reference>"]
#
# Order for an update (SDD 11.4):
#   1. On the DB primary, take a backup, then run deploy/db/migrate.sh.
#   2. Install on the standby server with --restart and check it.
#   3. Switch roles (move the virtual IP), then install on the other server.
#
# The bundle is checked with the verifier and public key installed once at
# site setup, never with the copies inside the bundle:
#   /usr/local/sbin/igpms-verify-bundle   (deploy/bundle/verify-bundle.sh, checked by hand)
#   /etc/igpms/release-signing.pub
#
# Roll back: /etc/igpms/release.env.previous holds the release before this
# one. Copy it over /etc/igpms/release.env and restart igpms.target. Roll
# back the database only from the backup taken in step 1.
set -euo pipefail

VERIFY=/usr/local/sbin/igpms-verify-bundle
PUB=/etc/igpms/release-signing.pub
BASE=/opt/igpms
ETC=/etc/igpms
DATA=/var/lib/igpms
# The container's node user (uid 1000) writes these folders.
SVC_UID=1000

usage() { echo "usage: $0 <igpms-VERSION.tar> [--restart] [--reason TEXT]" >&2; exit 64; }
[[ $# -ge 1 ]] || usage
TAR=$1; shift
RESTART=0
REASON="release install"
while [[ $# -gt 0 ]]; do
  case $1 in
    --restart) RESTART=1; shift ;;
    --reason) [[ $# -ge 2 ]] || usage; REASON=$2; shift 2 ;;
    *) usage ;;
  esac
done
[[ $(id -u) -eq 0 ]] || { echo "run as root" >&2; exit 77; }
[[ -x $VERIFY && -r $PUB ]] || { echo "the site verifier $VERIFY or key $PUB is missing (site setup, deploy/README.md)" >&2; exit 78; }
[[ -f $TAR ]] || { echo "no such file: $TAR" >&2; exit 66; }
log() { printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*"; }

if [[ -f $TAR.sha256 ]]; then
  log "checking $TAR against $TAR.sha256"
  (cd "$(dirname "$TAR")" && sha256sum --check --strict --quiet "$(basename "$TAR").sha256")
fi

# One top-level folder igpms-<version>, no absolute paths, no "..", no links.
TOP=$(tar -tf "$TAR" | cut -d/ -f1 | sort -u)
[[ $(wc -l <<<"$TOP") -eq 1 && $TOP =~ ^igpms-([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?)$ ]] || { echo "unexpected bundle layout" >&2; exit 65; }
VERSION=${BASH_REMATCH[1]}
if tar -tf "$TAR" | grep -qE '(^/|(^|/)\.\.(/|$))'; then echo "bundle has unsafe paths" >&2; exit 65; fi
if tar -tvf "$TAR" | grep -qE '^[lhbcps]'; then echo "bundle holds links or special files" >&2; exit 65; fi

DEST=$BASE/releases/$VERSION
[[ ! -e $DEST ]] || { echo "release $VERSION is already installed at $DEST" >&2; exit 73; }
mkdir -p "$BASE/releases"
INCOMING=$(mktemp -d "$BASE/releases/.incoming.XXXXXX")
trap 'rm -rf "$INCOMING"' EXIT
log "unpacking $VERSION"
tar -C "$INCOMING" --no-same-owner --no-same-permissions -xf "$TAR"
log "verifying the signature and every file"
"$VERIFY" "$INCOMING/igpms-$VERSION" "$PUB"

B=$INCOMING/igpms-$VERSION
IMAGE_TAR=$B/images/igpms-$VERSION.oci.tar
[[ -f $IMAGE_TAR ]] || { echo "the bundle has no container image" >&2; exit 65; }
log "loading the container image"
podman load --input "$IMAGE_TAR"
podman image exists "localhost/igpms:$VERSION" || { echo "image localhost/igpms:$VERSION not found after load" >&2; exit 70; }

log "installing units and folders"
install -m 0644 "$B"/deploy/systemd/*.service "$B"/deploy/systemd/*.target /etc/systemd/system/
install -d -m 0750 "$ETC" "$ETC/secrets" "$ETC/examples"
# Public keys that AI model packages must be signed with (SDD 9.4). Public keys
# only, so readable by the tool's container user; never put the private key here.
install -d -m 0755 "$ETC/ai-trust"
install -m 0640 "$B"/deploy/etc/*.example "$ETC/examples/"
install -d -m 0750 -o "$SVC_UID" -g "$SVC_UID" "$DATA" "$DATA/journal" "$DATA/import" \
  "$DATA/import/inbox" "$DATA/import/inbox/dock" "$DATA/import/inbox/access" "$DATA/import/archive" "$DATA/import/rejected"
for f in common api ingest alarm agg notify import poller; do
  [[ -f $ETC/$f.env ]] || log "note: $ETC/$f.env does not exist yet; start from $ETC/examples/$f.env.example"
done
compgen -G "$ETC/ai-trust/*.pem" > /dev/null || log "note: $ETC/ai-trust holds no public key yet; AI model packages cannot be registered until one is added (deploy/README.md, site setup step 6)"

mv "$B" "$DEST"
chmod -R go-w "$DEST"
ln -sfn "$DEST" "$BASE/current"

MEM=1g
if [[ -f $ETC/release.env ]]; then
  cp -p "$ETC/release.env" "$ETC/release.env.previous"
  MEM=$(sed -n 's/^IGPMS_MEMORY_LIMIT=//p' "$ETC/release.env" | tail -1)
  MEM=${MEM:-1g}
fi
printf 'IGPMS_IMAGE=localhost/igpms:%s\nIGPMS_MEMORY_LIMIT=%s\n' "$VERSION" "$MEM" > "$ETC/release.env.new"
chmod 0644 "$ETC/release.env.new"
mv "$ETC/release.env.new" "$ETC/release.env"
systemctl daemon-reload

if [[ $RESTART -eq 1 ]]; then
  log "restarting services"
  systemctl restart igpms.target
  systemctl list-units --plain --no-legend 'igpms-poller@*' | awk '{print $1}' | xargs -r systemctl restart
fi

# Audit entry (SDD 11.4 step 5), written through the API's database account.
if [[ -f $ETC/api.env ]]; then
  podman run --rm --network host --read-only --cap-drop all --security-opt no-new-privileges \
    --env-file "$ETC/common.env" --env-file "$ETC/api.env" --env "IGPMS_OPS_ACTOR=${SUDO_USER:-root}@$(hostname)" \
    --volume "$ETC/secrets:$ETC/secrets:ro,Z" "localhost/igpms:$VERSION" \
    node services/api/dist/tools/auditEvent.js --action release.install --entity release --entity-id "$VERSION" \
      --reason "$REASON" --detail "{\"host\":\"$(hostname)\",\"restarted\":$([[ $RESTART -eq 1 ]] && echo true || echo false)}" \
    || log "WARNING: the audit entry was not written; record this install by hand"
else
  log "WARNING: $ETC/api.env is missing, so no audit entry was written"
fi
log "release $VERSION installed at $DEST"
