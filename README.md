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

Status (2026-12-19): 0.9.3 draws the Herdr app's window (Herdr's mods over
the in-app core), with Add machine, Settings, Files, Changes and worktrees,
and This computer's terminals running bash, coreutils, OpenSSH and git in
the app (the in-app Linux). The device key is
an ordinary `~/.ssh/id_ed25519`, and Settings > Machines > Backup exports
and imports the app's home and machines. It comes as variants, a base one,
one with Tailscale and one with WireGuard, with Settings > Network for
them; installs from a variant's update manifest update
themselves. What is left is in [PLAN.md](PLAN.md), *To do*. The Pixelbook
Go is the eventual daily-use target.

## Install

Each version is released as variants: the same app with a different set of
network components, each a signed web bundle with an IWA update manifest
beside it on this repository's
[releases](https://github.com/ImaginationZ/herdr-chromeos/releases).

| Variant | Network components | Update manifest |
| --- | --- | --- |
| Base | none: SSH and This computer's shell | `https://github.com/ImaginationZ/herdr-chromeos/releases/latest/download/update-base.json` |
| Tailscale | Tailscale: the app joins a tailnet as its own device (`tailscale up` in This computer), direct to peers where it can, through DERP otherwise | `https://github.com/ImaginationZ/herdr-chromeos/releases/latest/download/update-tailscale.json` |
| WireGuard | WireGuard: the app brings up wg-quick's tunnels of its own (`wg-quick up` in This computer, files in `~/.config/wireguard/`) | `https://github.com/ImaginationZ/herdr-chromeos/releases/latest/download/update-wireguard.json` |

Each variant is an app of its own, with its own data: they can be
installed side by side. To move from one to another, or to a new install,
export a backup in Settings > Machines > Backup and import it there: the
device key comes along, so no machine needs a new line. Installed from its manifest, Chrome
checks a variant for newer versions and updates it in place, keeping its
data:

1. In Chrome on ChromeOS, open `chrome://flags/#enable-isolated-web-app-dev-mode`
   and enable it, then restart Chrome.
2. Open `chrome://iwa-dev` (Chrome's Isolated Web App developer tools; in
   older versions, Chrome 150 among them, `chrome://web-app-internals`), and
   install from a variant's update manifest URL above.
3. Open Herdr. The welcome opens; its Add a machine adds the first machine.
   First put the device key on that machine, as on a laptop: in This
   computer's terminal, `ssh-copy-id user@host` (it asks the machine's
   password once), or add the line `cat ~/.ssh/id_ed25519.pub` prints to
   the machine's `~/.ssh/authorized_keys`. Add machine shows no key, as in
   the Herdr app.

Uninstalling deletes the app's data and its device key; export a backup
first to keep them. The backup's files are not encrypted, the device key
among them: keep the folder as you keep SSH keys.

Installed from `update.json` before 0.7.1: that manifest is now the base
variant's, signed by another key, so the install no longer updates. Export
a backup, install a variant, and import the backup there.

Updating from 0.6.0 or before: the device key becomes a file,
`~/.ssh/id_ed25519`, made new by the update. The older key still gets the
app in where it is authorized. In This computer's terminal, run
`ssh-copy-id <machine>` for each machine, then `rm ~/.ssh/id_ed25519_webcrypto`
to forget the older key.

### Build your own

Any set of network components builds from the source, signed with a key of
your own (made on first use; keep it, it is the app's identity), in the
environment of *Build and test*:

```sh
node scripts/build-iwa.mjs --sign --with=tailscale --key=my-key.pem
```

`--with=` alone builds none; the components are listed in
`scripts/variants.mjs`. The bundle is `dist/herdr-chromeos-custom-<version>.swbn`:
install it in `chrome://iwa-dev` from the file. `--update-url=<url>` names
an update manifest where you will publish the bundle, and writes it
(`dist/update-custom.json`); `--name=` sets the app's name.

## Build and test

On Linux, with Go 1.27 (through `go.mod`'s toolchain), Rust with its
`wasm32-unknown-unknown` standard library and binaryen's `wasm-opt` for the
syntax highlighter, bun, Node and Playwright's Chromium:

```sh
git submodule update --init
npm install
bun run test                          # every bun test: SSH, the in-app core, the window
bun run test:go                       # go/sshlink, go/shell, go/tailnet, go/wgquick, with and without each network component; then scripts/upstream-check.mjs
bun run test:rust                     # rust/syntax, herdr-app's syntect highlighter
bun test tests/kit tests/herdr tests/workspace   # the window alone (after bun run build:syntax)
node scripts/build-iwa.mjs --test     # the test build in dist/iwa/, every network component (--with= for none)
node scripts/csp-check.mjs dist/iwa   # the built app under the IWA's policy, no violation
bun tests/e2e/iwa.ts                  # the whole app in Chromium: Add machine, two machines, updates
bun tests/e2e/sleep.ts                # typing after a sleep arrives once
bun tests/e2e/away.ts                 # live output again after being away, network late
bun tests/e2e/tailnet.ts              # tailscale up, a machine by its MagicDNS name, a reload
bun tests/e2e/tailnet6.ts             # an installed IWA in a network namespace: direct over IPv6, tailscale ping and netcheck
bun tests/e2e/wireguard.ts            # wg-quick up, a machine by its tunnel address, the tunnel's DNS, a reload
bun tests/e2e/power.ts                # what the app costs, visible and hidden
node scripts/build-iwa.mjs --sign --variant=all   # every variant: dist/<variant's file>-<version>.swbn
```

The e2e tests run on the test build: build it again after a change. They
save screenshots in `dist/e2e-shots/`; `tests/workspace/size-control.test.ts`
saves its own in `dist/size-control-shots/`.

To release a version: bump `package.json`'s version, add its notes to
`CHANGELOG.md`, and sign every variant from a clean tree at the commit the
tag will name (`--sign --variant=all`). Each variant (`scripts/variants.mjs`)
has its own key in `~/.config/herdr-chromeos/` and writes its bundle and
update manifest to `dist/`, and the base variant's manifest also as
`dist/update.json`; publish `dist/`'s bundles and manifests as one release
tagged `v<version>` (`gh release create`). Then check the release:
`node scripts/repro-check.mjs v<version>` rebuilds each bundle's
`herdr-ssh.wasm` from the tag with that bundle's network components and
compares the bytes (0.8.4 and later: the history was rewritten on
2026-12-16, so older releases name commits it no longer holds). Installed
apps then update themselves and keep their
data, the device key among it. `--sign` refuses a version not above every
one signed before with that key (`signed-versions` beside it), since Chrome
takes only a higher version as an update.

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
