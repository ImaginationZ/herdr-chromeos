# The Herdr app as a reference

To compare the app with the Herdr app by sight, the Herdr desktop app runs in
a rootless Podman container in the dev machine (notes `AGENTS.md` rule 11, software
on trial; notes `hosts/server/STATE.md`, *Podman*). The source in
`upstream/herdr-app` stays the specification; the container shows what that
source draws.

- `tests/reference/Containerfile`: Debian 13 by digest, its packages by
  version, Mesa's software Vulkan (lavapipe) and Xvfb, git (2.47.3, for
  the Files, Changes and worktree panels), and herdr-app 0.1.20 and
  herdr-core 0.1.23 as their installers fetch them, checked against the
  release manifests' SHA-256. The network is used only while the image is
  built. Its tag is `localhost/herdr-chromeos-reference:0.1.20-git`
  (`tests/reference/run.sh`), built when it is missing.
- `tests/reference/run.sh <script.sh>`: starts Xvfb (1280x800) and
  herdr-app on a fresh home with no network, runs the script beside it, and
  copies the app's log out. The script drives the window with
  `herdr-app do <command>`, reads it with `herdr-app status` and `ls`, and
  saves frames with `herdr-app shot /out/<name>.png`, which land in
  `dist/reference/`. `tests/herdr/fixtures` is mounted at `/fixtures`, and
  the pointer is driven with `xdotool`.
- `tests/reference/panels.sh`: the popups and panels, in the steps of
  `tests/herdr/e2e.test.ts` and `tests/herdr/panels.test.ts`, on the
  repository `tests/herdr/fixtures/proj.sh` makes, with real git
  (`dist/reference/nf-ref-*.png`).

What differs from the app's own setting:

- The released herdr-app (0.1.20, 2026-12-03) is a little older than the
  pinned commit (`a5b0c75000d0`, 2026-12-04). Where they differ, the pinned
  source wins.
- Its machine is this computer, with its own hc and no other machine, so it
  shows This computer where the app shows none (deviation 2).
- Nested in the dev machine's Incus container, it runs with `--pid=host`.

When the comparisons are done, the image is removed
(`podman rmi localhost/herdr-chromeos-reference:0.1.20-git`); the next
`run.sh` builds it again.
