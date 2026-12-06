#!/bin/sh
# Builds cmd/tsconnect's wasm from tailscale.com v1.102.4, the last release
# whose go line (1.26.6) the app's Go 1.26.11 meets, with stock Go. Usage:
# build.sh <out-dir>. Its tags drop tailscale_go, which v1.102 still lists
# and which needs Tailscale's own Go fork (runtime.TailscaleCurrentP).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:?usage: build.sh <out-dir>}
mkdir -p "$out"
cd "$here"
tags=$(go run ./tags | tr ',' '\n' | grep -vx tailscale_go | paste -sd, -)
GOOS=js GOARCH=wasm go build -tags "$tags" -trimpath -ldflags='-s -w' -o "$out/tsconnect-v1.102.4.wasm" tailscale.com/cmd/tsconnect/wasm
f="$out/tsconnect-v1.102.4.wasm"
printf '%-28s %10d raw %9d gzip (%s)\n' "$(basename "$f")" "$(wc -c <"$f")" "$(gzip -9 -c "$f" | wc -c)" "$(go version)"
