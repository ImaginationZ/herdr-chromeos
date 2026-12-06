#!/bin/sh
# Replays the wasm patch over upstream steps and counts what git cannot merge.
# Usage: spike/hc-wasm/replay.sh <herdr-core clone>
#
# Each step applies the patch as resolved at the earlier base onto the later
# base with `git apply --3way`, then reports the files and regions left in
# conflict. A clean merge can still fail to build; the build errors after
# each step are in docs/spike-hc-wasm.md (*Replay*). The resolved patches
# are the hc-wasm-*.patch files beside this script. It leaves the clone on
# a detached HEAD at the last base with the last step's changes in place.
set -eu
repo=$(cd "$1" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
step() {
  base=$1
  patch=$2
  git -C "$repo" checkout -q --force --detach "$base"
  git -C "$repo" clean -qfd crates
  if git -C "$repo" apply --3way "$patch" >/dev/null 2>&1; then
    echo "$patch onto $base: clean"
  else
    files=$(git -C "$repo" diff --name-only --diff-filter=U)
    regions=0
    for f in $files; do
      regions=$((regions + $(grep -c '^<<<<<<<' "$repo/$f")))
    done
    echo "$patch onto $base: conflicts in $(echo "$files" | wc -w) files, $regions regions: $files"
  fi
}
step v0.1.20 "$here/hc-wasm-v0.1.23.patch"
step v0.1.23 "$here/hc-wasm-v0.1.20.patch"
step origin/master "$here/hc-wasm-v0.1.23.patch"
