#!/bin/sh
# Builds the Xray experiments of docs/spike-networks.md and prints their
# sizes (raw and gzip -9). Usage: build.sh <out-dir>. Needs only Go 1.26.11
# (the app's) and the modules; jsport/apply.sh makes the patched copies of
# xray-core and sing that go.mod's replace directives name.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
out=${1:?usage: build.sh <out-dir>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$here"
[ -d jsport/build/xray-core ] || ./jsport/apply.sh jsport/build

build() { GOOS=js GOARCH=wasm go build -trimpath -ldflags='-s -w' "$@"; }
size() { printf '%-28s %10d raw %9d gzip\n' "$(basename "$1")" "$(wc -c <"$1")" "$(gzip -9 -c "$1" | wc -c)"; }

# 1. All of Xray (its main command), with the js patches.
build -o "$out/xray.wasm" github.com/xtls/xray-core/main
# 2. The spike's page side: xclient, minivless, go/sshlink, the bench.
build -o "$out/spike-xray.wasm" ./wasm
install -m 644 "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/wasm_exec.js"

# 3. Size probes: minivless alone (crypto/tls and the WebSocket package),
#    and with uTLS's Chrome hello, what a REALITY client of our own would add.
build -o "$out/probe-mini.wasm" ./probes/mini
build -o "$out/probe-utls.wasm" ./probes/utls

# 4. The app's go/wasm, as is, with xclient, and with minivless alone.
(cd "$repo/go" && build -o "$out/app.wasm" ./wasm)
for v in xclient minivless; do
	d="$out/with-$v"
	rm -rf "$d"
	mkdir -p "$d"
	cp "$repo"/go/wasm/*.go "$d/"
	other=xclient
	[ "$v" = xclient ] && other=minivless
	grep -v "// $other\$" withapp.go.txt >"$d/link.go"
	cat >"$d/go.mod" <<EOF
module withapp

go 1.26.11

require (
	github.com/ImaginationZ/herdr-chromeos/go v0.0.0
	herdr-chromeos/spike/networks/xray v0.0.0
)

replace (
	github.com/ImaginationZ/herdr-chromeos/go => $repo/go
	herdr-chromeos/spike/networks/xray => $here
	github.com/xtls/xray-core => $here/jsport/build/xray-core
	github.com/sagernet/sing => $here/jsport/build/sing
)
EOF
	install -m 644 go.sum "$d/go.sum"
	cat "$repo/go/go.sum" >>"$d/go.sum"
	(cd "$d" && go mod tidy >/dev/null 2>&1 && build -o "$out/app+$v.wasm" .)
done

for f in xray spike-xray probe-mini probe-utls app app+xclient app+minivless; do size "$out/$f.wasm"; done
