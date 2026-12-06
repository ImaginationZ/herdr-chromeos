#!/bin/sh
# Upstream churn in the Rust files src/core ports (their headers name them):
# what a TypeScript port has to read, and maybe port, per upstream step.
# Usage: spike/hc-wasm/ported.sh <herdr-core clone>
set -eu
repo=$1
cd "$repo/crates/herdr-core/src"
files="addr.rs api.rs api/doc.rs api/run.rs api/types.rs events.rs machines.rs remote.rs remote/viewers.rs
  rpc.rs runtime.rs server.rs terminals.rs viewers.rs wire.rs"
cd - >/dev/null
for range in v0.1.20..v0.1.23 v0.1.23..0b968a2 0b968a2..origin/master v0.1.23..origin/master; do
  total=0
  commits=$(git -C "$repo" rev-list --count "$range" -- $(for f in $files; do echo "crates/herdr-core/src/$f"; done))
  for f in $files; do
    n=$(git -C "$repo" diff --numstat "$range" -- "crates/herdr-core/src/$f" | awk '{print $1+$2}')
    total=$((total + ${n:-0}))
  done
  echo "$range: $commits commits touch the ported files, $total lines changed in them"
done
