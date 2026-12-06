#!/bin/sh
# Builds a patched herdr-core checkout for wasm32-wasip1 and reports sizes.
# Usage: spike/hc-wasm/build.sh <herdr-core checkout> <out.wasm> [opt-level]
#
# - Host Rust here is 1.85; herdr-core needs 1.88+ for let chains, so
#   RUSTC_BOOTSTRAP enables them as a feature. With Rust 1.95 (herdr-core's
#   CI) neither that nor --ignore-rust-version is needed.
# - ZIG points at fake-zig.sh: Zig 0.16 is not on this host, so
#   libghostty-vt's symbols stay wasm imports (module "env") and its size is
#   not in the result.
# - wasm32-wasip1 has the same cfg as wasm32-wasip1-threads, the real target;
#   only the threads one's std is missing here.
set -eu
src=$1
out=$2
opt=${3:-3}
here=$(cd "$(dirname "$0")" && pwd)
cd "$src"
RUSTC_BOOTSTRAP=1 RUSTFLAGS="-Zcrate-attr=feature(let_chains)" ZIG="$here/fake-zig.sh" \
  CARGO_PROFILE_RELEASE_OPT_LEVEL=$opt \
  cargo build --ignore-rust-version --offline --release -p herdr-core --target wasm32-wasip1 \
  --target-dir "target-o$opt"
cp "target-o$opt/wasm32-wasip1/release/herdr-core.wasm" "$out"
wasm-opt -Oz --strip-debug --strip-producers \
  --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
  --enable-mutable-globals --enable-reference-types --enable-multivalue \
  "$out" -o "${out%.wasm}.oz.wasm"
for f in "$out" "${out%.wasm}.oz.wasm"; do
  echo "$(wc -c < "$f") bytes, $(gzip -9c "$f" | wc -c) gzip -9: $f"
done
node -e '
const m = new WebAssembly.Module(require("fs").readFileSync(process.argv[1]));
const by = {};
for (const i of WebAssembly.Module.imports(m)) (by[i.module] ??= []).push(i.name);
for (const k in by) console.log(`imports ${k}: ${by[k].length}`);
' "$out"
