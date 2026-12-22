#!/usr/bin/env bash
# Writes MANIFEST.sha256 (SHA-256 of every file in the bundle) and signs it.
#   deploy/bundle/sign-manifest.sh <bundle-dir> <signing-key.pem>
set -euo pipefail
[[ $# -eq 2 ]] || { echo "usage: $0 <bundle-dir> <signing-key.pem>" >&2; exit 64; }
BUNDLE=$1
KEY=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
cd "$BUNDLE"
rm -f MANIFEST.sha256 MANIFEST.sig
if [[ -n $(find . -type l -o ! -type f ! -type d) ]]; then
  echo "refusing: the bundle holds links or special files:" >&2
  find . -type l -o ! -type f ! -type d >&2
  exit 65
fi
LIST=$(mktemp)
trap 'rm -f "$LIST"' EXIT
find . -type f | LC_ALL=C sort > "$LIST"
if grep -qvE '^\./[A-Za-z0-9._@+/-]+$' "$LIST" || grep -q '/\.\./' "$LIST"; then
  echo "refusing: file names outside [A-Za-z0-9._@+/-]:" >&2
  grep -vE '^\./[A-Za-z0-9._@+/-]+$' "$LIST" >&2 || true
  exit 65
fi
tr '\n' '\0' < "$LIST" | xargs -0 sha256sum > MANIFEST.sha256
openssl dgst -sha256 -sign "$KEY" -out MANIFEST.sig MANIFEST.sha256
echo "manifest: $(wc -l < MANIFEST.sha256) files, signed"
