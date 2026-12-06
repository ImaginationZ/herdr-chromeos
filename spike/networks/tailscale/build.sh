#!/bin/sh
# Builds the Tailscale experiments of docs/spike-networks.md and prints their
# sizes (raw and gzip -9). Usage: build.sh <out-dir>. Needs only Go: the go
# command fetches Go 1.27.4 (this module's go line) and the modules.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
out=${1:?usage: build.sh <out-dir>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$here"

tags=$(go run ./tags) # cmd/tsconnect's own tags (wasmbuild.Tags)
build() { GOOS=js GOARCH=wasm go build -tags "$tags" -trimpath -ldflags='-s -w' "$@"; }
size() { printf '%-28s %10d raw %9d gzip\n' "$(basename "$1")" "$(wc -c <"$1")" "$(gzip -9 -c "$1" | wc -c)"; }

# 1. cmd/tsconnect's wasm at the pinned commit, as its build makes it
#    (without its wasm-opt pass).
build -o "$out/tsconnect.wasm" tailscale.com/cmd/tsconnect/wasm
# 2. The spike's wasm: tsnode and go/sshlink, no shell.
build -o "$out/spike-ts.wasm" ./wasm
install -m 644 "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/wasm_exec.js"

# 3. The app's go/wasm, as is and with tsnode linked in, both by Go 1.27.4.
rm -rf "$out/withapp"
mkdir -p "$out/withapp"
cp "$repo"/go/wasm/*.go "$out/withapp/"
(cd "$repo/go" && GOTOOLCHAIN=go1.27.4 GOOS=js GOARCH=wasm go build -trimpath -ldflags='-s -w' -o "$out/app.wasm" ./wasm)
cp withapp.go.txt "$out/withapp/tailnet.go"
cat >"$out/withapp/go.mod" <<EOF
module withapp

go 1.27.4

require (
	github.com/ImaginationZ/herdr-chromeos/go v0.0.0
	herdr-chromeos/spike/networks/tailscale v0.0.0
)

replace (
	github.com/ImaginationZ/herdr-chromeos/go => $repo/go
	herdr-chromeos/spike/networks/tailscale => $here
)
EOF
install -m 644 go.sum "$out/withapp/go.sum"
cat "$repo/go/go.sum" >>"$out/withapp/go.sum"
(cd "$out/withapp" && go mod tidy >/dev/null 2>&1 && build -o "$out/app+tailnet.wasm" .)

for f in tsconnect spike-ts app app+tailnet; do size "$out/$f.wasm"; done
