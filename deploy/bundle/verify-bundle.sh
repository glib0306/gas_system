#!/usr/bin/env bash
# Checks a release bundle before anything in it is used (SDD 11.4 step 2):
# the manifest signature, then every file against the manifest, and that the
# bundle holds no file the manifest does not list.
#
#   deploy/bundle/verify-bundle.sh <bundle-dir> [public-key]
#
# The public key defaults to /etc/igpms/release-signing.pub. Never use a key
# that came inside the bundle. Exit status 0 only if every check passes.
set -euo pipefail
[[ $# -ge 1 && $# -le 2 ]] || { echo "usage: $0 <bundle-dir> [public-key]" >&2; exit 64; }
BUNDLE=$1
PUB=${2:-/etc/igpms/release-signing.pub}
[[ -r $PUB ]] || { echo "FAIL: cannot read public key $PUB" >&2; exit 66; }
PUB=$(cd "$(dirname "$PUB")" && pwd)/$(basename "$PUB")
cd "$BUNDLE"
fail() { echo "FAIL: $*" >&2; exit 1; }

[[ -f MANIFEST.sha256 && -f MANIFEST.sig ]] || fail "MANIFEST.sha256 or MANIFEST.sig is missing"
[[ -z $(find . -type l -o ! -type f ! -type d) ]] || fail "the bundle holds links or special files"

openssl dgst -sha256 -verify "$PUB" -signature MANIFEST.sig MANIFEST.sha256 >/dev/null 2>&1 \
  || fail "the manifest signature does not match the public key"

# Every line: 64 hex digits, a space, a space or * (binary mode), ./path with plain characters.
if grep -qvE '^[0-9a-f]{64} [ *]\./[A-Za-z0-9._@+/-]+$' MANIFEST.sha256 || grep -q '/\.\./' MANIFEST.sha256; then
  fail "the manifest has a malformed line"
fi

LISTED=$(mktemp); PRESENT=$(mktemp)
trap 'rm -f "$LISTED" "$PRESENT"' EXIT
cut -c 67- MANIFEST.sha256 | LC_ALL=C sort > "$LISTED"
find . -type f ! -path ./MANIFEST.sha256 ! -path ./MANIFEST.sig | LC_ALL=C sort > "$PRESENT"
if ! diff -q "$LISTED" "$PRESENT" >/dev/null; then
  echo "files not in the manifest, or listed but missing:" >&2
  diff "$LISTED" "$PRESENT" | grep '^[<>]' >&2 || true
  fail "the bundle does not match its manifest"
fi

sha256sum --check --strict --quiet MANIFEST.sha256 || fail "a file does not match its SHA-256"
echo "bundle $(cat VERSION 2>/dev/null || echo '?') verified: $(wc -l < MANIFEST.sha256) files, manifest SHA-256 $(sha256sum MANIFEST.sha256 | cut -c 1-64)"
