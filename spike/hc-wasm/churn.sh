#!/bin/sh
# Upstream churn over the files the wasm patch touches, per range.
# Usage: spike/hc-wasm/churn.sh <herdr-core clone> <patch file>
set -eu
repo=$1
patch=$2
files=$(grep '^+++ b/' "$patch" | sed 's|^+++ b/||' | sort -u)
for range in v0.1.20..v0.1.23 v0.1.23..origin/master; do
  echo "== $range: $(git -C "$repo" rev-list --count "$range") commits"
  git -C "$repo" diff --shortstat "$range" -- crates
  echo "-- by file (lines changed), top 15"
  git -C "$repo" diff --numstat "$range" -- crates | awk '{print $1+$2, $3}' | sort -rn | head -15
  echo "-- the patch's files: commits touching each, lines changed"
  for f in $files; do
    n=$(git -C "$repo" rev-list --count "$range" -- "$f")
    l=$(git -C "$repo" diff --numstat "$range" -- "$f" | awk '{print $1+$2}')
    echo "$n ${l:-0} $f"
  done
  echo "-- new files: $(git -C "$repo" diff --diff-filter=A --name-only "$range" -- crates | tr '\n' ' ')"
  echo "-- Cargo.toml dependency lines added:"
  git -C "$repo" diff "$range" -- crates/herdr-core/Cargo.toml | grep '^+[a-z]' || true
done
