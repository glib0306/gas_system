#!/usr/bin/env bash
# Builds one signed offline release bundle (SDD 11.1, 11.4).
#
#   deploy/bundle/make-bundle.sh <version> <signing-key.pem> [out-dir]
#
# Runs on the build host, which has Node.js 12.22, npm 6, Podman, OpenSSL and
# access to the npm registry or a mirror. The application servers never need
# network access: the bundle carries the container image.
#
# The bundle holds:
#   images/igpms-<version>.oci.tar   the application image (podman save)
#   db/migrations/                   database migrations, applied in order
#   deploy/                          units, settings examples, scripts
#   VERSION, README.md
#   MANIFEST.sha256                  SHA-256 of every other file
#   MANIFEST.sig                     signature of the manifest
# and is packed as igpms-<version>.tar with a .sha256 beside it.
#
# The signing key never leaves the build host's protected store. Sites hold
# only the public key, installed once by hand as /etc/igpms/release-signing.pub.
# Make a key pair (ECDSA P-256) with:
#   openssl ecparam -name prime256v1 -genkey -noout -out release-signing.pem
#   openssl ec -in release-signing.pem -pubout -out release-signing.pub
#
# Options (environment):
#   BASE_IMAGE=...      Node.js 12.22 base image (see deploy/Containerfile)
#   SKIP_TESTS=1        skip the unit tests (not for a site release)
#   SKIP_IMAGE=1        no container image (for checking the rest of the bundle)
set -euo pipefail

usage() { echo "usage: $0 <version> <signing-key.pem> [out-dir]" >&2; exit 64; }
[[ $# -ge 2 && $# -le 3 ]] || usage
VERSION=$1
KEY=$2
OUT=${3:-dist-bundle}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "version must look like 1.2.3 or 1.2.3-rc.1" >&2; exit 64; }
[[ -r $KEY ]] || { echo "cannot read signing key $KEY" >&2; exit 66; }

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"
node -e 'process.exit(/^v12\.22\./.test(process.version) ? 0 : 1)' || { echo "Node.js 12.22 is required, found $(node -v)" >&2; exit 69; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
step() { printf '\n== %s\n' "$*"; }

step "Install and check"
npm ci --no-audit --no-fund
npm run typecheck
if [[ ${SKIP_TESTS:-0} != 1 ]]; then npx jest; fi

step "Build services and web client"
npm run build
NEXT_TELEMETRY_DISABLED=1 npx next build services/web
NEXT_TELEMETRY_DISABLED=1 npx next export services/web -o services/web/out

step "Stage the application"
APP=$WORK/app
mkdir -p "$APP/packages/shared" "$APP/services"
cp package.json package-lock.json "$APP/"
cp -r packages/shared/package.json packages/shared/dist "$APP/packages/shared/"
# The gateway simulator is a test tool and stays out of production.
for svc in ingest alarm api agg safety-poller notify import; do
  mkdir -p "$APP/services/$svc"
  cp -r "services/$svc/package.json" "services/$svc/dist" "$APP/services/$svc/"
done
mkdir -p "$APP/services/web"
cp -r services/web/out "$APP/services/web/out"
# Source maps stay for stack traces; type declarations are not needed.
find "$APP" -name '*.d.ts' -delete -o -name '*.tsbuildinfo' -delete
(cd "$APP" && npm ci --only=production --ignore-scripts --no-audit --no-fund)

BUNDLE=$WORK/igpms-$VERSION
mkdir -p "$BUNDLE/images" "$BUNDLE/db" "$BUNDLE/deploy"
if [[ ${SKIP_IMAGE:-0} != 1 ]]; then
  step "Build and save the container image"
  podman build --file deploy/Containerfile \
    --build-arg "IGPMS_VERSION=$VERSION" \
    ${BASE_IMAGE:+--build-arg "BASE_IMAGE=$BASE_IMAGE"} \
    --tag "localhost/igpms:$VERSION" "$WORK"
  podman save --format oci-archive --output "$BUNDLE/images/igpms-$VERSION.oci.tar" "localhost/igpms:$VERSION"
else
  echo "SKIP_IMAGE=1: no image in this bundle" > "$BUNDLE/images/NO-IMAGE.txt"
fi

step "Assemble the bundle"
cp -r db/migrations "$BUNDLE/db/"
cp -r deploy/systemd deploy/etc deploy/db deploy/backup deploy/bundle "$BUNDLE/deploy/"
cp deploy/Containerfile deploy/README.md "$BUNDLE/deploy/"
cp README.md "$BUNDLE/"
echo "$VERSION" > "$BUNDLE/VERSION"
# The signing key must never travel in the bundle.
find "$BUNDLE" -name '*.pem' -o -name '*.key' | grep -q . && { echo "refusing: key files in the bundle" >&2; exit 70; }

"$ROOT/deploy/bundle/sign-manifest.sh" "$BUNDLE" "$KEY"

step "Pack"
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
tar -C "$WORK" --owner=0 --group=0 --numeric-owner -cf "$OUT/igpms-$VERSION.tar" "igpms-$VERSION"
(cd "$OUT" && sha256sum "igpms-$VERSION.tar" > "igpms-$VERSION.tar.sha256")
echo
echo "bundle: $OUT/igpms-$VERSION.tar"
cat "$OUT/igpms-$VERSION.tar.sha256"
