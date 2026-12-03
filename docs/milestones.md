# Milestone evidence

## M0: skeleton

Done 2026-11-30 in the dev machine. Doriterm pinned at v0.1.32; `apps/web` builds
with bun 1.4.5; `node scripts/build-iwa.mjs --sign` makes
`dist/herdr-chromeos.swbn` (Web Bundle ID
`cggpq5katgm7mxghizhrjbjkbcnbhjkjhlt2heehivogg2zd24oaaaic`, signing key in
`~/.config/herdr-chromeos/`, not in the repository). Not yet installed in
native Chrome.

## M1: HP Chromebook platform check

Done 2026-11-30 with the owner, recorded in `ImaginationZ/ovis-chromeos`,
`docs/milestones.md`: Chrome 158.0.8127.98; the published browser-ssh bundle
does not install ("Primary URL must not be present"), so this project's
bundles carry none; a signed probe IWA's Direct Sockets reach `github.com:22`
and the dev machine's sshd on `127.0.0.1:2223`. ChromeOS does not forward port
2222. The update manifest path is not tried yet.

## M1.5: checks before building

Read 2026-11-30 (`docs/doriterm-audit.md`, `spike/ssh-exec-link.ts`):

1. **IWA content security policy.** Stock `apps/web` under the IWA's policy
   in Playwright's Chromium: one violation, the service worker registration,
   which `main.tsx` skips outside http(s). With `app/trusted-types.js`, the
   whole app, a live terminal included, runs with no violation
   (`tests/e2e/iwa.ts`).
2. **Several machines.** One `HcConnection` per `ByteLink`; three on one SSH
   connection work (`tests/ssh-link.test.ts`). Doriterm's mesh view needs
   its host mesh; hc's own machine list is the cheaper route (M3).
3. **Entry point.** One seam (`patches/0001`) and an entry of our own
   (`app/boot.ts`); no pairing or relay code runs.
4. **Layout.** Doriterm reads and writes hc's shared `herdr-app` document.
5. **SSH implementation.** See DESIGN.md.

## M2: one target

Automated, 2026-11-30, in the dev machine:

- `bun test`: Doriterm's `packages/client` through the WebAssembly SSH layer
  to `go/cmd/testsshd` (a real, isolated `hc connect`): hello, run, attach,
  first paint, typed output, resize, kill; three connections on one SSH
  connection; host key fails closed; wrong key refused; a dropped socket
  closes the link with an error; writes after close throw; probe.
- `go test ./...` (`go/sshlink`, 14 tests and one against a real target:
  hc's hello through the dev machine's sshd with the `hc connect`-only key).
- `bun tests/e2e/iwa.ts`: the test build in Playwright's Chromium under the
  IWA's policy, through a same-origin relay standing in for Direct Sockets:
  setup, first-use host key confirmation (the fingerprint matches), Doriterm's
  UI lists the target's terminal, its output is drawn, the key is pinned; no
  CSP or Trusted Types violation.

In native Chrome, with the owner, 2026-11-30: `dist/herdr-chromeos.swbn`
(build of `82ae207`, Doriterm v0.1.32) installed on the HP Chromebook
(Chrome 158) and connected to the dev machine over Direct Sockets
(`127.0.0.1:2223`, the `hc connect`-only key, the host key confirmed once):
Doriterm's UI showed the owner's own hc session, with the agents in the
sidebar.

Typing and Doriterm's voice input reach the attached terminal: the owner
wrote to the agent in the dev machine (Claude Code in an hc terminal) from the app.

Still to confirm in native Chrome: reconnecting after lid close and a
network change (M3).

## M3: two targets and an update

the dev machine over ChromeOS's owner tier VPN, with the device key (DESIGN.md,
*Credentials*), with the owner, 2026-12-03: the app (0.2.0) on the
HP Chromebook connected to `server.homelab.internal:22` as `user` over
Direct Sockets; the app adds no network of its own. Its line on the dev machine's
`authorized_keys` is notes's (`hosts/server/STATE.md`).

Updates installed over it (0.2.1 to 0.3.0, `chrome://web-app-internals`)
kept the device key: the dev machine kept accepting it (the owner, 2026-12-03).

The terminal drew soft after a scroll and sharp again after a touch with
Doriterm v0.1.32, only in the terminal, while Doriterm in a Chrome tab drew
sharp; with Doriterm v0.1.35 (app 0.3.0) it draws sharp (the owner,
2026-12-03). Builds 0.2.2 to 0.2.5 tried fixes in this project (a hinted
font, snapping the scroll position, a diagnostic panel, forcing WebGL); none
helped, and all were removed.

Still to confirm: switching between two machines; recovery after lid close
and a network change in native Chrome.
