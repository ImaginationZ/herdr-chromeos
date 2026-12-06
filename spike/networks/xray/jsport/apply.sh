#!/bin/sh
# Makes js/wasm-buildable copies of xray-core and sing under <dir>: the
# smallest changes that let `GOOS=js` compile them (none changes behavior on
# other systems). Usage: apply.sh <dir>; then point replace directives at
# <dir>/xray-core and <dir>/sing.
#
# 1. transport/internet/filelocker_other.go (unix.Flock) and sing's
#    common/bufio/vectorised_unix.go (writev, sendmsg) skip js; the .go.in
#    files beside this script stand in for them there.
# 2. syscall.RawSockaddrUnix does not exist for js: its Path length (108 on
#    Linux, for abstract unix socket padding) is written out.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dir=${1:?usage: apply.sh <dir>}
xrayVersion=v1.260327.0 # the latest release; main needs Go 1.27
moddir() { (cd / && go mod download -json "$1" | sed -n 's/.*"Dir": "\(.*\)".*/\1/p'); }
xray=$(moddir github.com/xtls/xray-core@$xrayVersion)
singVersion=$(sed -n 's#^	github.com/sagernet/sing \(v[^ ]*\)$#\1#p' "$xray/go.mod")
sing=$(moddir github.com/sagernet/sing@$singVersion)
rm -rf "$dir/xray-core" "$dir/sing"
mkdir -p "$dir"
cp -r "$xray" "$dir/xray-core"
cp -r "$sing" "$dir/sing"
chmod -R u+w "$dir/xray-core" "$dir/sing"

sed -i '1s#^//go:build !windows$#//go:build !windows \&\& !js#; 2s#^// +build !windows$#// +build !windows,!js#' \
	"$dir/xray-core/transport/internet/filelocker_other.go"
sed -i '1s#^//go:build !windows$#//go:build !windows \&\& !js#' "$dir/sing/common/bufio/vectorised_unix.go"
cp "$here/xray-core/transport/internet/filelocker_js.go.in" "$dir/xray-core/transport/internet/filelocker_js.go"
cp "$here/sing/common/bufio/vectorised_js.go.in" "$dir/sing/common/bufio/vectorised_js.go"
grep -rl 'syscall.RawSockaddrUnix{}.Path' "$dir/xray-core" --include=*.go |
	xargs sed -i 's/len(syscall.RawSockaddrUnix{}.Path)/108/'
# goimports would drop syscall where it is now unused; do it by hand.
for f in $(grep -L '^[^/]*syscall\.' $(grep -rl '^	"syscall"$' "$dir/xray-core" --include=*.go)); do
	sed -i '/^	"syscall"$/d' "$f"
done
echo "patched copies in $dir"
