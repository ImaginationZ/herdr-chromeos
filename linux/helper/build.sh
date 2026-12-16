#!/bin/sh
# Builds the in-app Linux's helper (src/main.rs) into <out>/herdr-helper.wasm
# in rootless Podman: the official Rust image by digest (Rust 1.91.1),
# stock Rust's wasm32-wasip1 target, no crates. scripts/build-linux.mjs runs
# it and checks the result's SHA-256 against linux/packages.txt.
#
#   linux/helper/build.sh <out>
#
# --pid=host: rootless Podman on the dev machine cannot mount a new /proc.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$(mkdir -p "$1" && cd "$1" && pwd)
podman run --rm --pid=host -v "$here":/src:ro,Z -v "$out":/out:Z -w /src \
  -e CARGO_TARGET_DIR=/tmp/target -e SOURCE_DATE_EPOCH=0 \
  docker.io/library/rust@sha256:eebf495b1e54a2fbe843b2a90524fe5a93bbcac1bba4cd587e420040d808fd04 \
  sh -c 'rustup target add wasm32-wasip1 >/dev/null 2>&1 &&
    cargo build --quiet --locked --release --target wasm32-wasip1 &&
    cp /tmp/target/wasm32-wasip1/release/herdr-helper.wasm /out/'
