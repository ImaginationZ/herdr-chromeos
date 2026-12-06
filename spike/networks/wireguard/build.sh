#!/bin/sh
# Builds the WireGuard experiments of docs/spike-networks.md and prints their
# sizes (raw and gzip -9). Usage: build.sh <out-dir>. Needs only Go 1.26.11
# (the app's) and the modules.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
out=${1:?usage: build.sh <out-dir>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$here"

build() { GOOS=js GOARCH=wasm go build -trimpath -ldflags='-s -w' "$@"; }
size() { printf '%-28s %10d raw %9d gzip\n' "$(basename "$1")" "$(wc -c <"$1")" "$(gzip -9 -c "$1" | wc -c)"; }

# 1. The spike's page side: wgnode, wsdgram, go/sshlink.
build -o "$out/spike-wg.wasm" ./wasm
install -m 644 "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/wasm_exec.js"

# 2. The app's go/wasm, as is and with wgnode linked in.
(cd "$repo/go" && build -o "$out/app.wasm" ./wasm)
d="$out/withapp"
rm -rf "$d"
mkdir -p "$d"
cp "$repo"/go/wasm/*.go "$d/"
cp withapp.go.txt "$d/wireguard.go"
cat >"$d/go.mod" <<EOF
module withapp

go 1.26.11

require (
	github.com/ImaginationZ/herdr-chromeos/go v0.0.0
	herdr-chromeos/spike/networks/wireguard v0.0.0
)

replace (
	github.com/ImaginationZ/herdr-chromeos/go => $repo/go
	herdr-chromeos/spike/networks/wireguard => $here
)
EOF
install -m 644 go.sum "$d/go.sum"
cat "$repo/go/go.sum" >>"$d/go.sum"
(cd "$d" && go mod tidy >/dev/null 2>&1 && build -o "$out/app+wireguard.wasm" .)

for f in spike-wg app app+wireguard; do size "$out/$f.wasm"; done
