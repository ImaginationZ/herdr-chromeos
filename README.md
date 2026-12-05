# Herdr on ChromeOS

An installable ChromeOS client for the terminals and coding agents that
[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) runs on several
machines, packaged as an Isolated Web App. It is to behave as the
[Herdr app](https://github.com/herdrdev/herdr-app) does: its interface is
ported from the Herdr app's mods, over
[Doriterm](https://github.com/sisyphuslabs/doriterm)'s hc client and an
in-app core that reaches each machine over SSH (2026-12-04;
[DESIGN.md](DESIGN.md), *The Herdr app's interface*). Since boot
integration (2026-12-05), the app draws the ported window and no longer
ships Doriterm's own interface. The
Chromebook holds the SSH keys and connects to each machine directly. The app uses ChromeOS's own browser and runs without Linux
or Android on the Chromebook, which saves battery: an idle Linux costs about
1.6 W ([docs/power.md](docs/power.md), *Owner checks*, 5).

- [Design](DESIGN.md)
- [Execution plan](PLAN.md)
- [Parity with the Herdr app](docs/herdr-parity.md)
- [In-app core](docs/in-app-core.md)
- [Glossary](docs/glossary.md)

Status (2026-12-04): the app (0.3.0, Doriterm v0.1.35) runs in native
Chrome on the HP Elite HP Chromebook. It connects to the dev machine and to the dev machine
over Direct Sockets with its device key, shows the agents in the sidebar,
takes typing and voice input, and keeps its key across updates. Still to
confirm there: switching between the two machines, and recovery after lid
close and a network change ([docs/milestones.md](docs/milestones.md), M3).
The Pixelbook Go is the eventual daily-use target.

## Build and test

In the dev machine (Go 1.26 through `go.mod`'s toolchain, bun, Node, Playwright's
Chromium; notes `hosts/server/STATE.md`):

```sh
git submodule update --init
npm install
bun run test                          # every bun test: SSH, the in-app core, the window
bun run test:go                       # go/sshlink
bun test tests/kit tests/herdr tests/workspace   # the window alone: the kit, the herdr module, the workspace
node scripts/build-iwa.mjs --test     # the test build in dist/iwa/
node scripts/csp-check.mjs dist/iwa   # the built app under the IWA's policy, no violation
bun tests/e2e/iwa.ts                  # the whole app in Chromium: Add machine, two machines, updates
bun tests/e2e/sleep.ts                # typing after a sleep arrives once
bun tests/e2e/power.ts                # what the app costs, visible and hidden
node scripts/build-iwa.mjs --sign     # the IWA: dist/herdr-chromeos-<version>.swbn
```

The e2e tests run on the test build: build it again after a change. They
save screenshots in `dist/e2e-shots/`; `tests/workspace/size-control.test.ts`
saves its own in `dist/size-control-shots/`.

To update the installed app, keep it installed: bump `package.json`'s
version, sign, and install the new bundle over the old one from
`chrome://web-app-internals`. An update keeps the app's data, its device key
among it; uninstalling deletes the key, which each machine must then
authorize again. `--sign` refuses a version not above every one signed before
(`~/.config/herdr-chromeos/signed-versions`), since Chrome takes only a
higher version as an update.

`scripts/build-iwa.mjs` bundles `app/boot.ts` with herdr-app's mods
(`scripts/app-bundle.ts`), from a copy of herdr-app's defaults with
`patches/herdr-app/` applied (docs/herdr-parity.md, *Mod patches*). It uses
Doriterm's client and terminal pieces unchanged; no patch to Doriterm is
needed now ([docs/upstream.md](docs/upstream.md)).

## Credit and license

The client's hc protocol code and its terminal are Doriterm's, by Sisyphus
Labs, used under the GNU Affero General Public License v3.0. The interface's
mods, their defaults and the app's icon are the Herdr app's, used under the
Apache License 2.0 (`upstream/herdr-app/LICENSE`); `patches/herdr-app/`
marks each change made to them. This project is a
derivative of it and is licensed under the same terms ([LICENSE](LICENSE)).
Doriterm's own copyright notices stay in its code, and changes made here are
marked. Generally useful changes, such as the SSH `ByteLink`, are proposed
upstream.

It replaces an earlier design built on Ovis, `ImaginationZ/ovis-chromeos`.
