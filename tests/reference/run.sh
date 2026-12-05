#!/bin/sh
# Runs a script beside the Herdr desktop app, in its reference container
# (docs/reference.md): Xvfb on :1 at 1280x800, herdr-app started on a fresh
# home, then the script, which drives it with `herdr-app do`, `status` and
# `shot /out/<name>.png`. Screenshots land in dist/reference/; the fixtures
# of tests/herdr/fixtures are at /fixtures (panels.sh makes its repository
# with /fixtures/proj.sh).
#   tests/reference/run.sh <script.sh>
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
script=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
image=localhost/herdr-chromeos-reference:0.1.20-git
out="$root/dist/reference"
mkdir -p "$out"
# Nested in devbox's unprivileged Incus container, crun cannot mount a
# container's own /proc, so the container shares devbox's PID namespace
# (fleet hosts/devbox/STATE.md, Podman).
podman image exists "$image" || podman build --pid=host -t "$image" "$here"
podman run --rm --network=none --pid=host --userns=keep-id \
  -v "$out:/out:Z" -v "$script:/script.sh:ro,Z" -v "$root/tests/herdr/fixtures:/fixtures:ro,Z" "$image" sh -c '
    Xvfb :1 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
    export DISPLAY=:1; sleep 1
    herdr-app >/tmp/app.log 2>&1 &
    for i in $(seq 50); do herdr-app status >/dev/null 2>&1 && break; sleep 0.2; done
    sh /script.sh; status=$?
    cp /tmp/app.log /out/app.log
    exit $status'
