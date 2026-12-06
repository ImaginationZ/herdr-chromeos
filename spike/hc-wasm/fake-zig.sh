#!/bin/sh
# Stand-in for Zig 0.16 (not on this host): leaves libghostty-vt's symbols
# as wasm imports by writing an empty archive where ghostty-vt's build.rs
# expects the real one. Measurement only.
prefix=
while [ $# -gt 0 ]; do
  [ "$1" = --prefix ] && prefix=$2
  shift
done
mkdir -p "$prefix/lib"
printf '!<arch>\n' > "$prefix/lib/libghostty-vt.a"
