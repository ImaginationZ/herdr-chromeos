#!/bin/sh
# Puts the spike's files beside the app's test build copied into www/
# (served by harness.gen.ts, a copy of tests/e2e/harness.ts that serves www/
# in place of dist/iwa), so another session's build of dist/iwa does not
# change what the spike runs.
#
#   node scripts/build-iwa.mjs --test && cp -r dist/iwa spike/in-app-linux/www
#   sh spike/in-app-linux/prepare.sh
#
# vendor/ holds the downloads, each checked against its vendor's SHA-256
# (README.md). The helper is built with helper/build.sh.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
www=$here/www
root=$(cd "$here/../.." && pwd)

# The test build's boot.js hands the spike the app's shell host and carrier opener.
grep -q herdrSpike "$www/app/boot.js" || sed -i 's/Reflect.set(globalThis,"herdrWindow",F)/Reflect.set(globalThis,"herdrWindow",F),Reflect.set(globalThis,"herdrSpike",{host:R,openCarrier:w})/' "$www/app/boot.js"
grep -q herdrSpike "$www/app/boot.js" || { echo "boot.js: the herdrSpike patch did not apply" >&2; exit 1; }

rm -rf "$www/spike" && mkdir -p "$www/spike/pkgs"
cp -r "$here/vendor/sdk/package/dist" "$here/vendor/sdk/package/pkg" "$www/spike/"
mkdir -p "$www/spike/sdk" && mv "$www/spike/dist" "$www/spike/pkg" "$www/spike/sdk/"
# 1. The IWA's policy has no 'unsafe-eval': the one function the SDK builds, written out (spike-wasmer.md).
sed -i 's|const ret = new Function(getStringFromWasm0(arg0, arg1), getStringFromWasm0(arg2, arg3));|const ret = (getStringFromWasm0(arg0, arg1), getStringFromWasm0(arg2, arg3), function (f) { return f(Array.prototype.slice.call(arguments, 1)); });|' "$www/spike/sdk/pkg/wasmer_sdk_js.js"
grep -q "new Function(getStringFromWasm0" "$www/spike/sdk/pkg/wasmer_sdk_js.js" && { echo "new Function patch failed" >&2; exit 1; }
# 2. WISP is never used: its bare import goes to a stub that throws.
printf 'export const client = new Proxy({}, { get() { throw new Error("WISP is not used in the in-app Linux"); } });\n' > "$www/spike/sdk/dist/wisp-stub.js"
sed -i 's|from "@mercuryworkshop/wisp-js/client"|from "./wisp-stub.js"|' "$www/spike/sdk/dist/wisp-network.js"

cp "$here/vendor/wasmer_bash-1.0.25.webc" "$www/spike/pkgs/bash.webc"
cp "$here/vendor/wasmer_coreutils-1.0.27.webc" "$www/spike/pkgs/coreutils.webc"
# OpenSSH's ssh module, cut from its package (atoms are stored one after another).
python3 -I -c 'import sys; d = open(sys.argv[1], "rb").read(); open(sys.argv[2], "wb").write(d[2292703:6050474])' "$here/vendor/icedcoffee_openssh-9.9.2.webc" "$www/spike/pkgs/ssh.wasm"
echo "5d76c0688917a5e5e857911773f643b9ba29b489e393e0fa2fdf0a559a682212  $www/spike/pkgs/ssh.wasm" | sha256sum -c --quiet
cp "$here/helper/target/wasm32-wasip1/release/herdr-helper.wasm" "$www/spike/pkgs/herdr-helper.wasm"
cp "$here/linux.js" "$here/frame.html" "$here/frame.js" "$here/frame-host.js" "$here/linux-worker.js" "$here/worker-host.js" "$www/spike/"
# 3. In a worker there is no window: WISP's check for one (the in-app Linux never uses WISP's transport).
sed -i 's|            if (typeof window === "undefined") {|            if (typeof window === "undefined" \&\& typeof WorkerGlobalScope === "undefined") {|' "$www/spike/sdk/dist/index.js"
grep -q 'typeof WorkerGlobalScope === "undefined") {' "$www/spike/sdk/dist/index.js"

sed -e 's#join(root, "dist/iwa")#join(root, "spike/in-app-linux/www")#' -e 's#from "\.\./support\.ts"#from "../../tests/support.ts"#' "$root/tests/e2e/harness.ts" > "$here/harness.gen.ts"
grep -q 'spike/in-app-linux/www' "$here/harness.gen.ts"
echo "prepared $www/spike"
