# Herdr on ChromeOS

An installable ChromeOS client for the terminals and coding agents that
[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) runs on several
machines. The planned client is
[Doriterm](https://github.com/sisyphuslabs/doriterm)'s web client, packaged as
an Isolated Web App, with an SSH transport in place of Doriterm's relay.
Doriterm was chosen over Ovis after tests in the dev machine (2026-11-30;
[DESIGN.md](DESIGN.md), *Why Doriterm*). The
Chromebook holds the SSH keys and connects to each machine directly. The app uses ChromeOS's own browser and runs without Linux
or Android on the Chromebook, which saves battery.

- [Design](DESIGN.md)
- [Execution plan](PLAN.md)

Status (2026-11-30): native Chrome on the HP Elite HP Chromebook installs a
signed IWA whose Direct Sockets reach SSH; the whole app works end to end in
automated tests in the dev machine; it waits for its first run in native Chrome
([docs/milestones.md](docs/milestones.md)). The Pixelbook Go is the eventual
daily-use target.

## Build and test

In the dev machine (Go 1.26 through `go.mod`'s toolchain, bun, Node, Playwright's
Chromium; notes `hosts/laptop/STATE.md`):

```sh
git submodule update --init
npm install
bun run test                          # the SSH layer and Doriterm's client, end to end
bun run test:go                       # go/sshlink
node scripts/build-iwa.mjs --test     # the test build in dist/iwa/
bun tests/e2e/iwa.ts                  # the whole app in Chromium under the IWA's policy
node scripts/build-iwa.mjs --sign     # the IWA: dist/herdr-chromeos-<version>.swbn
```

To update the installed app, keep it installed: bump `package.json`'s
version, sign, and install the new bundle over the old one from
`chrome://web-app-internals`. An update keeps the app's data, its device key
among it; uninstalling deletes the key, which each machine must then
authorize again. `--sign` refuses a version not above every one signed before
(`~/.config/herdr-chromeos/signed-versions`), since Chrome takes only a
higher version as an update.

`scripts/build-iwa.mjs` applies `patches/` to `upstream/doriterm`
([docs/upstream.md](docs/upstream.md)).

## Credit and license

The client's interface and its hc protocol code are Doriterm's, by Sisyphus
Labs, used under the GNU Affero General Public License v3.0. This project is a
derivative of it and is licensed under the same terms ([LICENSE](LICENSE)).
Doriterm's own copyright notices stay in its code, and changes made here are
marked. Generally useful changes, such as the SSH `ByteLink`, are proposed
upstream.

It replaces an earlier design built on Ovis, `ImaginationZ/ovis-chromeos`.
