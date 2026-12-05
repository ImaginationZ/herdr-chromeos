# Herdr on ChromeOS

An installable ChromeOS client for the terminals and coding agents that
[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) runs on several
machines, packaged as an Isolated Web App. It is to behave as the
[Herdr app](https://github.com/herdrdev/herdr-app) does: its interface is
ported from the Herdr app's mods, over
[Doriterm](https://github.com/sisyphuslabs/doriterm)'s hc client and an
in-app core that reaches each machine over SSH (2026-12-04;
[DESIGN.md](DESIGN.md), *The Herdr app's interface*). Until that interface is
ready, the app shows Doriterm's own. The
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
bun run test                          # the SSH layer and Doriterm's client, end to end
bun run test:go                       # go/sshlink
bun test tests/kit                    # herdr-app's mods on the DOM kit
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
