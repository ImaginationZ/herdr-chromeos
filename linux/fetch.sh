#!/bin/sh
# Downloads linux/packages.txt into linux/out/vendor, each checked by SHA-256.
# Run in a container (notes rule 11), from the repository root:
#   podman run --rm --pid=host -v "$PWD/linux:/w/linux:Z" -w /w docker.io/library/debian:trixie-slim \
#     sh -c 'apt-get update -qq && apt-get install -qq -y curl ca-certificates >/dev/null && sh linux/fetch.sh'
set -eu
cd "$(dirname "$0")"
mkdir -p out/vendor
grep -v '^#' packages.txt | while read -r name version sha; do
  [ -n "$name" ] || continue
  f="out/vendor/$(echo "$name" | tr / _)-$version.webc"
  if [ ! -f "$f" ]; then
    curl -fsSL -o "$f.part" "https://cdn.wasmer.io/webcimages/$sha.webc"
    mv "$f.part" "$f"
  fi
  echo "$sha  $f" | sha256sum -c --quiet || { echo "checksum mismatch: $f"; rm -f "$f"; exit 1; }
  echo "ok $f $(stat -c %s "$f")"
done
