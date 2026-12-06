#!/bin/sh
# What a wasm platform layer has to track, per upstream version: the public
# items of platform/unix.rs (wasm.rs mirrors them), the threads hc starts,
# and the timers that wake it.
# Usage: spike/hc-wasm/surface.sh <herdr-core clone>
set -eu
repo=$1
for rev in v0.1.20 v0.1.23 origin/master; do
  items=$(git -C "$repo" show "$rev:crates/herdr-core/src/platform/unix.rs" | grep -c '^pub')
  resume=$(git -C "$repo" show "$rev:crates/herdr-core/src/platform/unix_resume.rs" 2>/dev/null | grep -c '^pub' || true)
  threads=$(git -C "$repo" grep -h 'thread::spawn\|thread::Builder' "$rev" -- crates/herdr-core/src \
    | grep -vc '^\s*//' || true)
  blocking=$(git -C "$repo" grep -h 'spawn_blocking' "$rev" -- crates/herdr-core/src | grep -vc '^\s*//' || true)
  echo "$rev: unix.rs pub items $items, unix_resume.rs $resume; thread spawns $threads, spawn_blocking $blocking (tests included)"
done
echo "-- timers in the core at v0.1.23 (sleep, interval)"
git -C "$repo" grep -n 'time::sleep\|interval(\|HC_FOREGROUND_MS' v0.1.23 -- \
  crates/herdr-core/src/server.rs crates/herdr-core/src/runtime.rs crates/herdr-core/src/remote.rs \
  crates/herdr-core/src/foreground.rs crates/herdr-core/src/runtime/persistence.rs | sed 's/^v0.1.23://'
