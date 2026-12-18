# Glossary

Terms this project uses: one term per concept, defined here at its first use.

- **App's home**: the files the app keeps as a home of its own, under
  `/home/herdr-chromeos` in IndexedDB: `~/.ssh/config`, `~/.ssh/known_hosts`
  and the device key's two files, and whatever the shell writes there
  ([ssh-home.md](ssh-home.md)). It is what `home()` gives mods, and This
  computer's files. Avoid *virtual filesystem*.
- **Core's screen**: the screen the in-app core keeps for each of This
  computer's live terminals, on the window's ghostty engine, as hc keeps
  one per terminal; a viewer's first paint comes from it
  ([in-app-core.md](in-app-core.md)). Say *the core's screen*, not
  *screen* alone, where *screen* could mean a viewer (*two screens on one
  terminal*).
- **Dev machine**: the Linux machine where the project is built and its
  tests run: an unprivileged container with no GPU. Machines are named by
  their role, never by host name: this repository is public (the owner,
  2026-12-16). Say *test machine* or *target machine* for others.
- **HP Chromebook** and **Pixelbook Go**: the two Chromebooks the app is
  tested on in native Chrome. Avoid their host names.
- **Deviation**: a way the app differs from the Herdr app on purpose, listed
  in [herdr-parity.md](herdr-parity.md). Avoid *difference* or *gap* for
  one that is agreed.
- **Device key**: the Ed25519 key the app makes on the Chromebook, an
  ordinary OpenSSH key pair in the app's home, `~/.ssh/id_ed25519` and its
  `.pub` (DESIGN.md, *Credentials*; the owner, 2026-12-07). An export
  carries it to another install or variant.
- **Older key**: the device key as 0.6.0 and before made it, a
  non-extractable WebCrypto key in IndexedDB. The app offers it after the
  device key until `rm ~/.ssh/id_ed25519_webcrypto` forgets it. Say *older
  key*, not *old device key*: the device key is the file.
- **Export** and **import**: Settings' Backup group (`app/backup.ts`):
  the home, the machines and the layouts as plain files in a folder picked
  in ChromeOS's picker, and back. Avoid *sync*: nothing is kept in step.
- **In-app Linux**: bash, coreutils, OpenSSH, grep, less, nano and git as
  Wasmer's WASIX packages that the app runs in a worker on `@wasmer/sdk`,
  for This computer's terminals: started with the first of them, ended
  30 s after the last (docs/in-app-linux.md). Say *in-app Linux*, not
  *Linux* or *Linux terminal* alone: on a Chromebook those mean ChromeOS's
  own Linux (Crostini, docs/power.md). The Go side is the app's own Go
  WebAssembly beside it; a **helper** is a command in the in-app Linux
  (`hc`, `nc`, `tailscale`, `wg`, `wg-quick`, `xray`) that runs the Go
  side's command of that name.
- **Inbound** and **outbound**: Xray's own words. An inbound is a proxy the
  app's Xray listens as on `127.0.0.1` (SOCKS, HTTP); an outbound is how it
  reaches its server ([xray.md](xray.md)). **ChromeOS's proxy** is
  ChromeOS's manual proxy setting naming an inbound's port. Say
  *ChromeOS's proxy*, not *system proxy*: the app's shell and its home are
  a system of their own, so *system* alone is unclear.
- **In-app core**: the part of hc (herdr-core) that the app runs itself: it
  adds machines, holds an SSH connection to each and routes calls by
  `machine/…`, and runs This computer's terminals, each in the app's shell
  ([in-app-core.md](in-app-core.md)). It stands in for a laptop's own core. Avoid *mini hc* and *hub*, except for a real hc
  that adds other machines.
- **Network component**: a network tool built into `herdr-ssh.wasm` under
  its own Go build tag, with its shell command and its dial path:
  Tailscale, WireGuard and Xray (Xray in the owner's variant and custom builds
  only; `scripts/variants.mjs`,
  `components`; `--with=` in the build scripts). A build without it has
  none of its code. Say *network component* in prose: *component* alone
  also means GPUI's UI components and WASI's component model here (the
  owner's word is 组件, 2026-12-07).
- **Network page**: the app's Settings > Network (`app/network.ts`,
  deviation 17): a group per network component the build has,
  over the same state as its shell command. ChromeOS's own **Settings >
  Network**, where ChromeOS's proxy is set, is another page: say *ChromeOS's
  network settings* for it, and *the app's Settings > Network* where both
  could be meant. The page's group names are the components' product
  names (Tailscale, WireGuard, Xray); its buttons keep the commands' words
  (Up, Down, Log out, Start, Stop), so the page and the terminal match.
- **Pin**: a host key kept by its fingerprint only, as 0.3.0 and version 2
  kept them before `~/.ssh/known_hosts`. On an update each becomes a *pin
  line*, a comment to ssh, until its next connection writes the key
  ([ssh-home.md](ssh-home.md), *Updates*). Use *host key* or *known_hosts
  line* for what the file holds now. Doriterm's pinned tabs and a pinned
  submodule commit are other meanings: qualify them.
- **Port**: a Herdr app mod rewritten for the DOM, its logic kept in the
  mod's structure, matched to a recorded herdr-app commit.
- **Target machine**: a machine whose terminals the app shows. It runs sshd
  and hc, and nothing else for this app.
- **Shell**: the app's own shell (`go/shell/`): `ssh`, `hc machine`, `hc
  label`, `hc ls` and a few file commands over the app's home. Mods'
  `exec` on This computer runs in it, and This computer's terminals run it
  where the in-app Linux cannot start; otherwise they run bash there. Say
  *This computer's shell* or *the Go shell* where bash could be meant.
  Avoid *login shell* for it; `bash -l` is one.
- **Variant**: a released app with one set of network components, signed
  with its own key, so with its own Web Bundle ID, data and update
  manifest; variants install side by side and share nothing. The public
  ones are the *base variant* (no network component) and one per network
  component, such as the *Tailscale variant* and the *WireGuard variant*;
  the release's `update.json`
  is the base variant's. The *owner's variant* has the owner's choice of
  them and is published in a secret gist only (`scripts/variants.mjs`,
  `scripts/publish-owner.mjs`; the owner, 2026-12-07).
  A *custom build* is any other set, signed by whoever builds it. Avoid
  *edition* (DESIGN.md's commercial edition) and *version*, which is the
  version number; Rust's enum variants in upstream code are another meaning.
- **WireGuard tunnel**: one wg-quick file brought up in the app with
  `wg-quick up NAME` (`~/.config/wireguard/NAME.conf`), a wireguard-go
  device with its own netstack (`go/wgquick`). wg and wg-quick call it an
  *interface*, and their output keeps that word (`interface: wg0`); in
  prose say *tunnel*, since the app has no network interface of the
  system. Its *peers* are *WireGuard peers*, qualified where a tailnet's
  peers are near; a peer's *endpoint* is its `Endpoint` (host:port).
- **This computer**: the machine the Herdr app runs on, `null` in
  herdr-app's API. In the app it runs terminals only, in the shell; no agents
  (herdr-parity.md, *This computer*).
