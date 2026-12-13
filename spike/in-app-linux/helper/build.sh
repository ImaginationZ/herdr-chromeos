#!/bin/sh
# Builds herdr-helper.wasm in rootless Podman: the official Rust image by
# digest, stock Rust's wasm32-wasip1 target, no crates.
set -eu
cd "$(dirname "$0")"
podman run --rm --pid=host -v "$PWD":/src:Z -w /src \
  docker.io/library/rust@sha256:eebf495b1e54a2fbe843b2a90524fe5a93bbcac1bba4cd587e420040d808fd04 \
  sh -c 'rustup target add wasm32-wasip1 >/dev/null 2>&1 && cargo build --release --target wasm32-wasip1'
