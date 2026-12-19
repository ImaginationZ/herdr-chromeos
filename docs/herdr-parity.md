# Parity with the Herdr app

What the app does compared with the Herdr app, and each deviation from it
(DESIGN.md, *The Herdr app's interface*). Nothing differs from the Herdr app
without an entry here.

Matched against herdr-app `a5b0c75000d0` and herdr-core `0b968a2f4218`
(master, 2026-12-04). The detailed reads, with file and line for each claim:

- [parity/workspace.md](parity/workspace.md): the sidebar, tabs and pane
  mods, and where `layouts/main.json` places them.
- [parity/interaction.md](parity/interaction.md): agents, menus, dialogs,
  peek, picker, help, and the palette, welcome, whatsnew and feedback frames.
- [parity/settings.md](parity/settings.md): Settings, Add machine, changes,
  files, worktree, and the other layouts.
- [parity/api.md](parity/api.md): each `herdr.d.ts` function and command,
  where herdr-app implements it, and what backs it.

## What carries over

- **The model.** Spaces, tabs and panes come from each machine's `herdr-app`
  document (compare-and-swap; on a conflict the app re-reads and takes the
  other screen's version) and live terminals from one `events.subscribe`.
  Focus, zoom, settled tabs and the shown space are per screen. All of it
  ports over the in-app core.
- **Mods that work as they are**: `sheet-tabs`, `tabs`, `workspace-chrome`,
  `confirm`, `prompt`, `peek`, `changes`, `files` (its viewer is read-only
  in herdr-app too), `worktree` (its settings from `appHome()`, the app's
  store). Their calls on machines all take `on`, which the in-app core
  routes.
- **Settings and other files.** `settings.json`, `keys.json`, layouts and the
  per-screen files keep their formats in the app's own storage, behind a
  virtual `appHome()`, so the Settings frame and the mods read and write them
  as on a laptop.
- **`hc(args)`.** The shipped mods and frames run only `hc machine ls`,
  `machine add`, `machine rm`, `machine rename`, `machine login`,
  `machine update` and `hc label`, which the in-app core answers
  (`src/herdr/hc-cli.ts`; `machine update` as deviation 6 says).

## This computer

herdr-app names this computer `null`: a space's `machine`, an entry of
`machines()`, and a call whose `on` is left out. In the app, This computer
runs terminals only, in the in-app core (`src/core/local.ts`), and each runs
bash in the in-app Linux (docs/in-app-linux.md), with coreutils, OpenSSH,
grep, less, nano and git, over the app's home (docs/ssh-home.md); `hc` and
the network components' commands there are helpers that run the app's own
shell's (`go/shell/`). Where the in-app Linux cannot start, the terminal
says why and runs that shell instead. No agents run there: `knownAgents`
lists each agent as not installed. A mod's `exec` there runs in the app's
own shell, with its programs only (`ssh`, `hc machine`, `hc label` and a
few file commands), so Files lists This computer's folders. bash says its
folder with OSC 7, and the pane's folder follows `cd`, as hc reads it from
the process (docs/in-app-core.md).
Deviations 2, 3, 5 and 9 say where this differs.

### ChromeOS's folders (dropped by the owner, 2026-12-07)

0.5.1 mounted a folder picked in ChromeOS's picker at `/mnt/NAME` in This
computer's shell (`mount`, `umount`, and herdr-app's `pickFolder` and
`pickFiles`). The owner dropped it, 2026-12-07: mounting a picked ChromeOS
folder is too niche. At start the app deletes the handles it kept (the
core's store, key `folders`). What came with it stays:

- **Deviation 2**: a mod's `exec` without `on` runs in the app's shell, with
  its own programs only (`sh -c` scripts with its builtins, `ls`, `cat` and
  the rest); any other program, `git` among them, fails to start with
  herdr-core's words.
- **Deviation 9**: Files browses This computer's home, and mods read it
  with `readTextFile`.
- **This computer's live folder** is what its shell says with OSC 7, as hc
  reads a terminal's folder from its process.

### Tailscale (agreed by the owner, 2026-12-06)

Step 1 of PLAN.md, *After M5: networks and personal mods*: the app is a
tailnet device of its own, Tailscale's node compiled into the app's
WebAssembly with its SSH (go/tailnet; docs/spike-networks.md). The owner
chose Go 1.27.4 and Tailscale's latest release (v1.106.4), following
upstream, and Tailscale first.

- **As on a laptop running Tailscale**: This computer's shell has
  `tailscale up|down|status|ip|ping|netcheck|logout`, with the CLI's words (`To
  authenticate, visit:`, `Success.`, `Tailscale is stopped.`). `up` signs
  in at a URL, or takes `--auth-key`; `--hostname` and `--login-server` as
  the CLI. Once the device is up, the app's ssh reaches a tailnet address
  (100.64.0.0/10, fd7a:115c:a1e0::/48) or a device's MagicDNS name, short or
  full, through the tailnet, and every other host with the carrier as
  before. So `hc machine add server`, Add machine's `Host`s and `ssh` work
  unchanged: no `ProxyCommand`, as a laptop needs none. PLAN.md's
  `ProxyCommand tailscale nc %h %p` is not needed for this, and the app
  reads it as no `ProxyCommand` (*Xray*; docs/ssh-home.md).
- **Its state** (machine key, node key, prefs) is a secret of the device
  key's kind: in IndexedDB (`keys`, key `tailnet`), never in the app's
  home, so no export carries it; kept across updates. It is plain bytes
  there, as the device key's file is in the home, as `tailscaled` keeps its
  state file on Linux by default (`--encrypt-state` is off unless a policy
  turns it on); ChromeOS's encrypted user data and the IWA's own origin
  guard it. A device that was up joins again when
  the app starts; `down` keeps it but stops it starting by itself;
  `logout` forgets it.
- **Power**: its node lets go with the other connections after the window
  has been hidden for a while, and starts again on the next connection
  (docs/power.md).
- **Direct paths** (the owner, 2026-12-07; released in 0.8.1): the device
  binds a Direct Sockets `UDPSocket` in bound mode, asks the DERP servers'
  STUN where it is seen from, and reaches a peer directly once a disco
  ping answers, through DERP over WebSocket until then and wherever NAT
  traversal finds no way, as Tailscale on a laptop does. `tailscale status`
  shows each active peer's path (`active; direct ip:port` or
  `active; relay "code"`). No UPnP or NAT-PMP port mapping: a page cannot
  reach the router's multicast (`ts_omit_portmapper` stays).
- **What it lacks**, as Tailscale's own WebAssembly build: no Tailscale SSH
  server, Taildrop, exit nodes or subnet routes. Over WebAssembly, a `--login-server` over HTTPS
  must be on port 443 (tailscale's controlhttp/client_js.go drops another
  port), as Tailscale's own server is.
- **Tailscale's code as published plus three patches** (the first from 0.8.1): in
  `js/wasm`, Tailscale turns UDP off by `runtime.GOOS`, so
  `patches/tailscale/0001-magicsock-netcheck-js-udp.patch` adds
  `magicsock.SetJSPacketListener`, which lends magicsock the page's UDP;
  with it, the js special cases in magicsock and netcheck apply only
  without a listener. Without one, and on every other system, nothing
  changes. `patches/tailscale/0002-ts2021-http2-health-checks-js.patch`
  gives control's connection HTTP/2 pings in `js/wasm` only, where a
  browser WebSocket has no TCP keepalive: one that answers nothing for
  10 s closes, and the next request opens a new one.
  `patches/tailscale/0003-controlclient-key-fetch-timeout-js.patch` gives
  the fetch of control's key 10 s in `js/wasm` only, so one that went out
  on a dead pooled connection is tried again on a new one. Like Xray-core, a git-ignored copy that
  `scripts/patched-modules.mjs` makes from the module go.sum vouches for
  and the patch, which go/go.mod's `replace` names. The wasm's tags are
  `cmd/tsconnect`'s but for `ts_omit_udptransport` and
  `ts_omit_nattraversal` (`go/cmd/tstags`). Beyond that, this repository has
  only the glue (`go/tailnet`, `go/wasm/tailnet.go`,
  `go/wasm/tailnet_udp.go`, `app/tailnet.ts`) and its own `tailscale`
  command (`go/shell/tailscale.go`), which calls Tailscale's exported API
  only. `scripts/upstream-check.mjs` (run by `bun run test:go`) fails on a
  replaced (but for the patched modules), vendored or unverified module,
  a copy that differs from upstream plus its patches, a loosened checksum
  database, `unsafe` or `//go:linkname` in our Go, tags other than those,
  or a test-only Tailscale package in the wasm. `scripts/repro-check.mjs`
  checks a release: its `herdr-ssh.wasm` was built from the tag's clean
  commit with go.sum's modules, and rebuilds to the same bytes.

### WireGuard (agreed, 2026-12-07; released in 0.8.0)

Step 3 of PLAN.md, *After M5: networks and personal mods*: the app brings
up WireGuard tunnels of its own, as wg-quick does on a laptop, each a
wireguard-go device with its tun/netstack compiled into the app's
WebAssembly (`go/wgquick`; docs/spike-networks.md, *WireGuard*). The
owner's decisions, 2026-12-07: network component `wireguard` (Go tag
`herdr_wireguard`), a public variant of its own and in the owner's
variant, wireguard-go at its latest commit, unmodified, and the behavior
of wg-quick on a laptop. The owner agreed to the rest of this section,
2026-12-07.

- **As on a laptop running wg-quick**: This computer's shell has
  `wg-quick up|down NAME` (or a path to `NAME.conf`), `wg show [NAME |
  all | interfaces] [public-key]`, `wg genkey`, `wg genpsk` and `wg pubkey`
  (stdin), with wg's words (`interface:`, `peer:`, `latest handshake:`,
  `` `wg0' already exists ``). `wg show` prints `private key: (hidden)` and
  `preshared key: (hidden)`, never a key's value. Several tunnels may be
  up at once. A key made in the app (`wg genkey > ~/.config/wireguard/wg0.key`)
  goes into the file as on a laptop.
- **The files**: wg-quick's format in the app's home, at
  `~/.config/wireguard/NAME.conf` (a laptop's `/etc/wireguard/NAME.conf`;
  the app's home has no `/etc`). `[Interface]` takes `PrivateKey`,
  `Address`, `DNS` (addresses are servers, other entries search domains)
  and `MTU` (1420 by default); `[Peer]` takes `PublicKey`, `PresharedKey`,
  `Endpoint`, `AllowedIPs` and `PersistentKeepalive`. The keys are in the
  files, as the device key is in `~/.ssh/id_ed25519`, so an export carries
  them (intended, the owner, 2026-12-07).
- **Routing**: once a tunnel is up, the app's ssh, `hc machine add` and
  Add machine to an address inside a peer's `AllowedIPs` go through it.
  The longest prefix wins across tunnels, and on a tie the tunnel up first
  (a laptop refuses a second route to the same prefix). `AllowedIPs =
  0.0.0.0/0, ::/0` sends every ssh through the tunnel, but never to a
  peer's endpoint itself (its address, or the one its name resolved to),
  as wg-quick on macOS routes the endpoint around the tunnel. A tailnet's addresses
  and MagicDNS names go to the tailnet first (`viaTailnet` before
  `viaWireguard`, `app/boot.ts`).
- **DNS**: while a tunnel whose file sets `DNS` is up (the one up last, as
  resolvconf orders them), the app looks every host name up with that
  server, inside the tunnel, a name without a dot first with each search
  domain, and then routes the address it answers: through a tunnel if one
  routes it, else with the carrier. A name that server does not know fails,
  as on the laptop. With no such tunnel up, names are the carrier's to
  resolve, as before. A peer's `Endpoint` name is always the carrier's.
- **Kept across restarts**: which tunnels are up is kept in IndexedDB
  (`keys`, key `wireguard`: names and files only), and they come back up
  at the app's start, each read again from its file, as `wg-quick@NAME`
  units do at boot under systemd (the owner, 2026-12-07). On a laptop,
  `wg-quick up` alone lasts until a reboot; here it lasts until `wg-quick
  down`. A tunnel whose file is gone or wrong at start is dropped from the
  list. An export does not carry the list: after an import, `wg-quick up`
  again.
- **Power**: after the window has been hidden for a while, the tunnels let
  their sockets go with the other connections (no keepalives, no
  handshakes), and the next connection through a tunnel opens them again
  (docs/power.md).
- **What it lacks**, as deviations (agreed, 2026-12-07):
  1. UDP is Direct Sockets' `UDPSocket` in connected mode, so in the
     installed IWA only (the test build carries datagrams through its
     relay). Each peer gets one socket connected to its endpoint: a peer
     with no `Endpoint` is never reached, `ListenPort` is read and ignored,
     and a peer that roams to another address is not heard, as the
     app's side cannot listen.
  2. A tunnel carries the app's own ssh only, not the Chromebook's
     traffic: ChromeOS has its own WireGuard for that.
  3. `Table`, `FwMark`, `SaveConfig` and the `PreUp`, `PostUp`, `PreDown`
     and `PostDown` hooks are read and ignored, with a warning: the app has
     no routing tables, and its shell runs no outside program. Another
     unknown key fails, as `wg setconf` fails.
  4. No `wg set`, `wg setconf`, `wg showconf`, `wg syncconf`, `wg-quick
     save` or `wg-quick strip`; `wg show` prints no `listening port`.
- **wireguard-go as published**: `golang.zx2c4.com/wireguard` at its
  latest commit (b3bc704ef0ee, 2026-10-24) is a module in `go/go.mod`,
  never copied or patched; with Tailscale in the same build, Go's module
  selection takes Tailscale's newer gVisor, which wireguard-go's netstack
  builds and runs with. `scripts/upstream-check.mjs` also fails when a
  build without network components links wireguard-go or gVisor, when
  one with Tailscale alone links wireguard-go, or when wireguard-go's
  source is copied in.
### Xray (agreed, 2026-12-07; released in 0.8.0)

Step 2 of PLAN.md, *After M5: networks and personal mods*: upstream
Xray-core v26.11.9 in the app's WebAssembly, in the owner's variant and
custom builds only (docs/xray.md). The owner's decisions, 2026-12-07: Go
1.27.4 and Xray-core's latest release, with the smallest `js/wasm` patches.

- **As on a laptop running Xray**: This computer's shell has `xray
  up|down|status|log|test|run|version`. Its config is an ordinary Xray JSON
  config, by default `~/.config/xray/config.json` in the app's home. `xray
  up` starts it and keeps it, so it starts again with the app, as a service
  would, until `xray down`.
- **The app's SSH through it, as OpenSSH with `nc`**: a `Host` whose
  `ProxyCommand` is `nc -X 5 -x 127.0.0.1:<port> %h %p` (or `-X connect`)
  reaches its machine through that proxy, which the app dials itself, with
  no program run. Add machine, `hc machine add` and `ssh` see an ordinary
  `Host`.
- **ChromeOS's proxy**: each inbound also listens on a real port of
  `127.0.0.1` (a `TCPServerSocket`, in the installed IWA only), so
  ChromeOS's manual proxy setting can name it. Only while the window is
  open; the hidden window's release keeps Xray, its listeners and its
  connections (docs/power.md).
- **Its outbound TCP** is a Direct Sockets `TCPSocket` (Xray's system
  dialer), never the browser's `fetch` or WebSocket. No UDP yet, no geo
  files and no files by path (docs/xray.md, *What it leaves out*).
- **Xray-core's code as published plus two patches**: a patched module
  (as Tailscale is), a git-ignored copy that `scripts/patched-modules.mjs`
  makes from the module go.sum vouches for and `patches/xray-core/`;
  `scripts/upstream-check.mjs` checks it file by file and that builds
  without Xray link none of it. `scripts/repro-check.mjs` accepts the
  patched modules' `replace`s.
- **Agreed with the owner, 2026-12-07**: a change to the deviation on
  `ProxyCommand` (docs/ssh-home.md, *Where the app differs from OpenSSH*).
  Before, the app ignored every `ProxyCommand`. Now it takes the one `nc`
  form above, in every variant (in a build without Xray nothing listens
  there, so it fails with the proxy's address); `none` and `tailscale nc
  %h %p` are read as no `ProxyCommand`, as before; and any other
  `ProxyCommand` is an error that names the `nc` form, where before it was
  ignored and the app connected directly. An error, not a skip, because
  connecting directly where the config says to go through a proxy would
  bypass it unseen.

### Settings > Network (deviation 17, agreed 2026-12-07; released in 0.8.0)

The owner asked, 2026-12-07, for a page of its own in Settings for the
network components. Patch 0013 adds it to herdr-app's Settings frame; the
app's side is `app/network.ts`, given to the herdr module as `network`
(`networkComponents`, `networkStatus`, `networkRun`), as Backup is
(deviation 16).

- **Only what the build has**: a Network page after Machines with a group
  for each network component the build has, in `scripts/variants.mjs`'s
  order; a build with none (the base variant) has no page.
- **The same state as the shell**: each group calls the methods This
  computer's `tailscale`, `wg-quick`, `wg` and `xray` call
  (`herdrSsh.tailnet`, `.wireguard` and `.xray`, `go/wasm`), never their
  output, so the page and the terminal agree. Up, Down, a tunnel's toggle,
  Start and Stop are kept as the commands keep them.
- **Live**: the page reads the state every 1.5 s while it shows, so a
  change made in the terminal shows there; nothing is read on another page
  of Settings, or once Settings closes.
- **Tailscale**: the device's state, its name and tailnet addresses, and
  how many other devices are in the tailnet. Up takes an optional auth key
  (a masked field, cleared once used) and login server, and shows the login
  link, which opens in the browser; Down; Log out after a confirm.
- **WireGuard**: each `~/.config/wireguard/NAME.conf`, and each tunnel up,
  with a toggle and, while up, its address, each peer's endpoint and
  `AllowedIPs`, and the latest handshake. Import a .conf picks a file in
  ChromeOS's picker, checks it as `wg-quick up` would read it, and writes it
  to `~/.config/wireguard/NAME.conf`, after a confirm when it would replace
  another. New key pair writes a key from Go's `wg genkey` into the named
  file (a new one, its other lines commented out to fill in, or one that
  has a key, after a confirm) and shows only the public key, with Copy.
- **Xray**: whether it runs, from which file and since when, each inbound
  with what ChromeOS's manual proxy setting takes for it (`SOCKS host
  127.0.0.1, port N`, or `HTTP proxy 127.0.0.1, port N`), why ChromeOS
  cannot reach one where it cannot, and a note that ChromeOS's proxy works
  only while the window is open. Start (from the file `xray up` kept, or
  `~/.config/xray/config.json`) and Stop; its last 8 log lines, with user
  IDs and emails hidden; Import config.json, checked as `xray test`, after a
  confirm when it would replace the one there.
- **Off the screen**: no private key, preshared key, auth key, user ID or
  key from a config is shown; a peer's or a tunnel's public key is not
  shown either, as the status needs none.

### System notifications (a backport of herdr-app b0e6d7d, agreed 2026-12-19)

herdr-app's main branch, after the pin, posts system notifications
(b0e6d7d, #634; in no release yet). The owner asked for them on
2026-12-19, to be reached while away from the app. The app carries them
as herdr-app has them, not as a deviation:

- **Settings > Alerts > Notifications** (patch 0014): Show notifications,
  In-app (the default) or System, kept as `settings.json`'s
  `notifications`; Send a test notification (`app.test_notification`).
- **System**: every toast (an agent's alert, "Saved", a mod's `notify`)
  is a system notification instead of a toast, through the browser's
  Notification API, which ChromeOS shows in its notification area; a
  click brings the window forward and runs the toast's action. A mod
  closing it takes it down (`src/herdr/window.ts`, `src/herdr/system-notify.ts`).
- **Mods**: `systemNotify`, `withdrawSystemNotification` and
  `nextSystemNotificationClick`, tagged by the mod's name, as herdr-app's.
- **Where it differs**: ChromeOS asks for permission the first time one
  is posted (macOS asks, in herdr-app); with the app closed nothing
  shows, as nothing runs; a click on a notification from a run before
  this one does nothing (herdr-app's OS can start it).

When the pin moves past b0e6d7d, patch 0014 goes.

## Deviations

Agreed with the owner on 2026-12-04; 16 and 17 on 2026-12-07; 18 on 2026-12-16.
"As the Herdr app" means no deviation: the app does what herdr-app does,
through the in-app core.

| # | Where | The Herdr app | In the app |
| --- | --- | --- | --- |
| 1 | New space with no machine named: `+`, menus, palette, picker, welcome | A person's new space goes on the shown space's machine; with no space shown, on this computer (`new_space_machine`, `src/window.rs:5883`; the owner saw the first on a Linux desktop) | As the Herdr app |
| 2 | This computer: sidebar group, machine menu, footer, Settings, welcome; `exec` without `on` | A "This computer" group with New space there, a row in the machine menu, the footer's label; its spaces run agents and terminals; `exec` runs any program there | As the Herdr app, but its spaces open terminals only, each running bash in the in-app Linux (the app's own shell where the in-app Linux cannot start); no agents run there. A mod's `exec` there runs in the app's own shell, with its programs only; another program fails to start |
| 3 | A machine that needs a login (`needs_login`): sidebar, toast, Settings, welcome | Tells the person to run `hc machine login <m>` in a terminal | As the Herdr app: `hc machine login <m>` in This computer's terminal (a helper in bash) takes a password or a code, and the machine's terminals share that login for 10 minutes after the last one closes (as `ControlPersist=600`). Where the machine refuses the device key and asks for nothing else, the terminal prints the device key's `authorized_keys` line to add there |
| 4 | Add machine's host list | Hosts from `~/.ssh/config` and its Includes | As the Herdr app, over the app's own home: Add machine lists the hosts of its `~/.ssh/config`, which the app's SSH reads as ssh would. Add machine writes a `Host` for a typed target; Settings edits the file (DESIGN.md, *Credentials*) |
| 5 | Add machine, when the machine needs something (`hc_missing`, `incompatible`, `login_needed`, `auth_failed`, `host_key`) | ssh would ask in a terminal, so the dialog says to run `hc machine add` there | As the Herdr app: `hc machine add` in This computer's terminal (a helper in bash) asks as ssh would (a new host key's fingerprint, a password or a code), and prints the device key's line where the machine refuses it |
| 6 | Settings > Machines > Update, and Add machine's install | Copies this computer's hc to the machine (`hc machine update`, `--install`) | As the Herdr app, as far as the result goes: the in-app core has no hc binary to copy, so it has the machine update itself (`hc update` there) or run hc's own installer there |
| 7 | Folders shown as `~/…` | Shortened with this computer's `home()` | As the Herdr app: `home()` is the app's own home, so a machine's folders show in full, as a remote machine's do on a laptop whose home differs |
| 8 | Font choices (Settings > Look) | This computer's fonts (`fonts()`) | The fonts the app bundles, and the system's default monospace |
| 9 | This computer's files: `home()`, `readTextFile`, `pickFolder`, `pickFiles`, Files | The real home and the system's pickers | This computer's files are the app's own home (4): bash's programs and the shell's commands write it (the device key's files among them), Settings writes `~/.ssh/config` (4), Files browses it, and mods read it; no pickers for it: `pickFolder` and `pickFiles` resolve null. `appHome()` (settings, keys, layouts) stays writable. The owner dropped ChromeOS's folders at `/mnt`, 2026-12-07 (*ChromeOS's folders*) |
| 10 | Updates (Settings > Updates, the update dot, whatsnew) | The app's and the core's own updater, release notes | This project's versions and release notes, from its own commits; no core row. Later, perhaps an IWA update manifest at a public URL (where it is hosted: the owner's decision) |
| 11 | Telemetry and feedback | Telemetry settings; feedback sent to Herdr's service | Not implemented: the app sends nothing (`telemetry()` is null; `feedbackPreview`, `feedbackAttachImages`, `sendFeedback` and the other feedback calls say there is no feedback) |
| 12 | Window chrome | macOS traffic lights, window buttons, zoom | ChromeOS's own window frame; the app also works as an ordinary web app outside the IWA |
| 13 | Keys (help, Settings) | macOS and other desktop key names | ChromeOS key names (Search for Super) |
| 14 | Layouts | Herdr, Terminals, Herdr 98 (`win98`) | Herdr's default layout (`layouts/main.json`) only |
| 15 | Terminals of panes not shown (another tab or space) | Every tab's terminals stay attached while the window is open (`src/window.rs:1761`) | A terminal attaches when its pane is first drawn; one whose pane has not been drawn for 2 minutes lets go of its stream, and attaches again when its pane is drawn, the core repainting its screen and history. Its status and agent state come from the core's listing and events, so the sidebar and tab marks stay right; `terminalRows()` answers null meanwhile, as without a view. Agreed with the owner, 2026-12-05: a terminal printing in another space cost the main thread about 8% with nothing of it on screen, 3.5% once detached (docs/power.md) |
| 16 | Backup (Settings > Machines) | None: a laptop's files are the person's to copy | Export writes the app's home (the device key among it), the machines and the layouts as plain files into a folder picked in ChromeOS's picker; Import brings such a folder back into another install or variant, replacing what is there, and reloads the window (`app/backup.ts`; the owner, 2026-12-07). Not encrypted: who has the folder has the key |
| 17 | Settings > Network (agreed, 2026-12-07) | None: on a laptop Tailscale, WireGuard and Xray have their own apps and commands | In a build with network components, a Network page after Machines, a group for each one: Tailscale (state, name, addresses, peers; Up with an optional auth key and login server and the login link; Down; Log out after a confirm), WireGuard (each `~/.config/wireguard/NAME.conf` with a toggle and its status; Import a .conf; New key pair, only the public key shown), Xray (running, its file, its inbounds with ChromeOS's proxy setting for each; Start and Stop; its last log lines; Import config.json). It drives the same device, tunnels and Xray as This computer's shell and reads them every 1.5 s while it shows; no private value shows. A build with none has no page (`app/network.ts`; *Settings > Network*) |
| 18 | A finger on a terminal | None: a desktop app, no touch screen | One finger pans the normal screen's history (`touch-action: pan-y`) and turns the wheel on the alternate screen, a notch per row, which a program tracking the mouse hears (Doriterm's `touch-wheel.ts`, imported unchanged). Wide characters in output are laid out in idle time before they are drawn (Doriterm's `glyph-warmup.ts`), so a first scroll through CJK history does not stall. Agreed with the owner, 2026-12-16 (`tests/e2e/terminal.ts`) |

`watchFolder` runs in the Herdr app only for spaces on this computer. In the
app it never resolves, and Files polls, as remote spaces poll on a laptop.
`files`, `changes` and `worktree` need no patch: every call they
make on a machine already takes `on`, and `files` opens its viewer
read-only in herdr-app too.

## Mod patches

A deviation that cannot be met outside a mod is met by a patch to herdr-app's
defaults, in `patches/herdr-app/NNNN-*.patch`.
`scripts/herdr-app-defaults.mjs` copies `upstream/herdr-app/defaults` and
applies the patches to the copy, in order, at build time; the submodule's
working tree is never changed. A patch that no longer applies fails the
build. Each patch is the smallest change that meets its deviation, and
nothing else.

| Patch | Deviation | What it changes |
| --- | --- | --- |
| `0002-search-key-name.patch` | 13 | `formatShortcut` in `help`, `menu`, `new-menu` and `sheet-side` names the platform key Search instead of Super |
| `0004-frames-search-key-name.patch` | 13 | `formatShortcut` in the palette and the welcome names the platform key Search |
| `0007-settings-ssh-config.patch` | 4 | Settings > Machines gains an "ssh config" group: the app home's `~/.ssh/config` as it is, and Edit, with a text area, Cancel and Save. Save writes with compare-and-swap; when the file changed meanwhile, the error says so, the draft stays, and Reload reads it again |
| `0008-settings-own-updates.patch` | 6, 10 | Settings > Updates: no herdr-core group, and the app's row says it installs as an app rather than "a build from source"; a machine's Update says it updates hc there |
| `0009-frames-no-feedback-telemetry.patch` | 11 | Settings has no Privacy section and no Send feedback button; the welcome's last page and What's new drop their "Send feedback" lines |
| `0010-welcome-main-layout-only.patch` | 14 | The welcome's last page drops its card on more layouts (Herdr 98) in Settings |
| `0011-welcome-this-computer-terminal-only.patch` | 2, 9, 14 | The welcome keeps herdr-app's words; page two's row for This computer says "terminal only" in place of "here"; page one drops *Coming from herdr?*; the last page drops *Make it yours* (an agent editing `~/.config/herdr-app`) (the owner, 2026-12-05) |
| `0012-settings-backup.patch` | 16 | Settings > Machines gains a "Backup" group under ssh config: Export, and Import after a line that says what it replaces (`exportBackup`, `importBackup`) |
| `0013-settings-network.patch` | 17 | Settings gains a Network page after Machines when `networkComponents()` lists any, with a Tailscale, WireGuard and Xray group for those listed, over `networkStatus` and `networkRun`; its icon, `network.svg`, is lucide's globe, as the other sections' icons are lucide's |
| `0014-settings-notifications.patch` | Backport (*System notifications*) | Settings > Alerts gains herdr-app b0e6d7d's Notifications group: Show notifications, In-app or System, and Send a test notification; Play sounds' caption drops "A note shows in the corner either way.", as upstream |

The palette and What's new carry no patch but 0004 and 0009: the commands the
app does not run (deviations 10, 11, 12 and 14) are left out of `commands()`
(`src/herdr/window.ts`, `CUT`), so the palette does not offer them.

Add machine (`machine-add`) carries no patch. Deviation 4 is met under it,
in `hc machine add` (`app/add.ts`): a typed target gets a `Host`. The add
from the dialog asks nothing: where a host key is new or a login is needed,
its error makes the dialog say to run `hc machine add` in a terminal, as
herdr-app's does, and that runs in This computer's terminal (deviation 5).

## The window

`src/workspace/` draws the window as herdr-app's `src/window.rs` does, over
the herdr module's model: the shown layout with its option sets, mod blocks,
the active tab's panes in the layout's pane frame, the overlays, and the
keyboard (`keys.json`). Each pane's terminal is Doriterm's (its ghostty
engine and `@wterm/dom` renderer, imported unchanged), attached through the
in-app core. As in herdr-app's `src/terminal.rs`, it has the find bar
(`terminal.search`), Ctrl+click on links (http, https and mailto; a file
path opens nothing, as a remote one in herdr-app), the pane scrollbar
(`pane_scrollbars`), `terminal_scroll_speed` and `copy_on_select`
(`src/workspace/terminal-*.ts`, `tests/e2e/terminal.ts`). Terminal size is negotiated as herdr-app does it: with a core
that offers hc's `size_control`, the view that was last typed into or
focused sets the terminal's size and the others show that grid; the first
focus claims nothing, nor does a reattach (`tests/workspace/size-control.test.ts`).
With a machine whose hc lacks it, as the released 0.1.23 does, the last
view to resize sets the size, as in herdr-app with such a core
(`tests/e2e/iwa.ts`). A machine added while the window is open joins the
sidebar on its next `hc machine ls`, at most 15 seconds later, as in
herdr-app. A popup overlay (a menu, the machines menu, the agents' sort
menu) opens at the last mouse press, as herdr-app's `pointer`, and one
that would cross the window's right or bottom edge moves back to end 8 px
inside (`position_popup`; `placePopup` in `src/workspace/geometry.ts`); it
does not flip to the press's other side. A gpui-base `Popup` (Settings'
font list) hangs from its trigger's bottom-left corner, kept 8 px inside
the window (`popupCorner` in `src/kit/element.js`). Compared with the
Herdr app 0.1.20: `dist/reference/nf-ref-machines-menu.png` and
`dist/herdr-e2e-shots/machines-menu.png`. Where the window does not match
herdr-app yet:

| Where | herdr-app | The app now | Why |
| --- | --- | --- | --- |
| The welcome's text | Page 1 and 4 speak of herdr-core on this computer, "Coming from herdr?" with `herdr-app --skill`, and an agent reading `~/.config/herdr-app/AGENTS.md` | herdr-app's words but for patch 0011: This computer marked "terminal only", *Coming from herdr?* and *Make it yours* gone | The owner, 2026-12-05: herdr-app's wording, with This computer described as terminal only |
| The welcome after an update from 0.3.0 or version 2 | Shown once on a first install (`frame.welcomed` unset) | Shown once on the first launch of this version, since no version before had it | As herdr-app's rule; those versions had no welcome to record |
| Settings > Look: terminal font weight, bold weight, cell width | The terminal draws with them | Written to `settings.json`; the terminal does not apply them yet | `@wterm/dom` takes a font family, size and line height only |
| Settings > Machines > Update | Copies this computer's hc | Runs `hc update` there, or hc's installer (deviation 6); shown, as in herdr-app, only for a machine whose hc is older than the in-app core's 0.1.23 | Not tried on a real machine with an older hc yet |
| What's new media | Pictures from release notes | None: the notes are text only | `CHANGELOG.md` has no pictures (deviation 10) |
| `terminal.adjust_selection`, `terminal.select` of cells | Its own selection | Reply with an error; `terminal.select` takes `mode: "word"` and `"line"` | `@wterm/dom` has no linear cell selection to drive from outside |
| `terminal.paste_image` | Pastes an image | Pastes text, as `terminal.paste` | No image upload to a machine yet |
| `pane.go` into a mod block | Also goes to a focusable mod block, and out of a zoomed pane | Goes between the shown tab's panes | No mod in `main.json` is focusable |
| Pane header in the program's color (`program_background`) | The header and rim take the program's background | The header keeps the theme's background | The terminal's background is not read back from the renderer yet |
| Corners (`corners.outside`) | Cuts corners and paints outside them in the named color | CSS border radius; what is behind shows outside | Same look on `main.json`'s colors |
| Dragging panes (`pane_grip`), floats | Drag a pane to move it; floating mods | Not drawn | Not used by `main.json`'s mods; a later step |

## The panels

`files` and `changes` run unchanged in the layout's `panel`, opened by the
tab row's Files and Changes buttons, `layout.select` and the welcome's page 3;
`worktree` runs unchanged from the space menu and `new-menu`. Each git, sh
and file read goes to the space's machine through the in-app core
(`tests/herdr/panels.test.ts`, `tests/e2e/iwa.ts`). They draw on two kit
pieces made for them, `src/kit/editor.js` (gpui-base's `Editor`, read-only)
and `v_virtual_list` (`src/kit/gpui-base.js`), and on three rules of
herdr-shell's runtime that the kit keeps (`src/kit/host.js`,
`src/kit/element.js`):

- `localeCompare` compares code points, as QuickJS does, so `README.md`
  sorts before `package.json`, as in herdr-app's tree.
- A host call that a mod awaits (`exec`, `readTextFile`, `hc`, `cx.sleep`
  and the rest) resumes as the copy that made it, so `props()` and live
  reads work after the await, as herdr-shell resumes a copy's task.
- Text keeps its spaces, as GPUI shapes them: a diff line's indent shows.

Compared by sight with the Herdr app 0.1.20 in the reference container on
the same repository with real git (2026-12-05, `tests/reference/panels.sh`:
`dist/reference/nf-ref-*.png` beside `dist/herdr-e2e-shots/s6-*.png`), the
panels match: the header, the tree with its git marks (`A`, `M`), the
gutter, the 23 px code rows, Changes' list with its counts (3 files, +7
−5; `old.txt` −2, `src/main.js` +7 −3), the diff's hunk header, numbers
and red and green rows, the commit box, the space menu's worktree rows,
and the worktree dialogs' text (New, Open with its two checkouts, Remove).
A line of a dialog can break a word later than GPUI breaks it (Remove's
"The branch stays."): DOM text is a little narrower. The viewer's colors
are herdr-app's own: its syntect highlighter (`syntax.rs`, syntect 5.3.0
with its default grammars) runs in the page as WebAssembly (`rust/syntax`,
`src/kit/syntax.js`; since 2026-12-05, in place of a tokenizer per language
family), so each run gets the scope name and color it gets there. Where
they do not:

| Where | herdr-app | The app now | Why |
| --- | --- | --- | --- |
| The viewer's reading aids | gpui-base's `Editor`: brace folding (`folding`, on by default), a selection the editor draws over the whole text | No folding; the browser's selection, which a drag extends over the rows drawn only (Ctrl+A then copy gives the whole file) | The kit's `Editor` is read-only and draws only the rows on screen; `files` asks for nothing more |
| The viewer's text | Drawn by GPUI in the terminal font | The same font and size in DOM text: the same rows, a glyph's antialiasing differs | DOM rendering |

## Status of each mod

| Mod or frame | Placed by `main.json` | Status |
| --- | --- | --- |
| `sheet-side` | Yes: the sidebar | Runs in the main layout (`src/workspace/`) on `src/kit/` and the herdr module (`src/herdr/`) over the in-app core (`tests/herdr/`), with This computer's group and New space there (2), and patch 0002 for deviation 13 (`tests/herdr/window.test.ts`, `tests/e2e/iwa.ts`) |
| `sheet-tabs` | Yes: the tab row | Runs unchanged in the main layout over the in-app core with two machines (`tests/herdr/`), and against a fake model (`tests/kit/`) |
| `sheet-pane` | Yes: pane headers | Runs unchanged on each pane's frame (`tests/herdr/`) |
| `confirm` | Opened by others | Runs unchanged (`tests/herdr/`, `tests/kit/`) |
| `menu`, `toast`, `peek`, `picker`, `prompt`, `help` | Opened by others | Run unchanged but for patch 0002 (deviation 13) in `menu` and `help`, opened by right-click, keys, failed commands and `terminal.peek` (`tests/herdr/`) |
| `agents`, `new-menu` | Opened by others | Run unchanged but for 0002 (13) in `new-menu`. `new-menu` lists the machine's agents (`knownAgents` over its login shell), and one started from it that reports over OSC 7501 shows as Working, then Needs you, in the sidebar, with its tab's spinner and dot; `agents` opens its sort menu (`tests/herdr/panels.test.ts`, with a stand-in for Claude Code). Alerts play herdr-app's bundled sounds (`src/herdr/sound.ts`). Not tried: a real coding agent, and the Done alert and sound on a Chromebook |
| `machine-add` | Opened by others | Runs unchanged in the app (`tests/e2e/iwa.ts`), from the welcome, the sidebar's machine menu, `mod.open machine-add`, and at start with no machine once welcomed; 4 is met in `hc machine add`, and 5 in This computer's terminal. Not yet: 6's install, so a machine without hc fails to add with the core's error |
| `changes`, `files` | Yes: `panel` | Run unchanged over the in-app core, opened from the tab row, `layout.select` and the welcome's page 3: Files' tree with git marks and its read-only viewer; Changes' list, diffs in `v_virtual_list`, and Commit (`tests/herdr/panels.test.ts`, `tests/e2e/iwa.ts`; *The panels*). On This computer, Files browses the pane's folder in the app's home, through the app's shell, with no git marks; Changes shows that git cannot start there (2, 9) |
| `worktree` | Opened by others | Runs unchanged from the space menu and `new-menu`: New, Open and Remove, with `worktrees.directory` from `appHome()`'s `settings.json` (`tests/herdr/panels.test.ts`, `tests/e2e/iwa.ts`) |
| Settings | Opened by `app.settings`, the sidebar's gear, the palette | Runs as herdr-app's `frame-settings` with patches 0007 to 0009 (4, 6, 10, 11), and This computer's row (2); Look writes `settings.json` and applies at once; Machines renames, removes and updates over the in-app core and edits `~/.ssh/config`; fonts as 8 (`tests/herdr/`, `tests/e2e/iwa.ts`). Network only where the build has network components (17, patch 0013): over stand-ins in `tests/herdr/e2e.test.ts`, over the real components in `tests/e2e/tailnet.ts`, `wireguard.ts` and `xray.ts`; `iwa.ts` checks the sections against the build's components |
| palette | Opened by `app.palette`, Search or run | Runs unchanged but for 0004 (13); offers only the commands the app runs (`tests/herdr/`) |
| welcome | Opened on a first install and by `app.welcome` | Runs with 0004, 0009, 0010 and 0011 (13, 11, 14, 2 and 9), and lists This computer as terminal only (2); its Add a machine opens Add machine (`tests/herdr/`, `tests/e2e/iwa.ts`) |
| whatsnew | Opened by `app.whats_new` and for a spotlight | Runs unchanged but for 0009 (11), with this project's notes, `CHANGELOG.md` (10) |
| feedback | Opened by commands | Not supported (11) |
| `workspace-chrome` | No (it holds the shared icons) | Its icons used by the others |
| `spaces`, `tabs`, `pane`, `workspace-status`, `terminals-bar`, `terminals-pane` | No (other layouts) | Not supported (14) |
| `win98` | Herdr 98 only | Not supported (14) |

## Settings, row by row

One row for each row of Settings in
[parity/settings.md](parity/settings.md), *Sections and rows*, with the same
Section and the Row's name (its text before a parenthesis or a full stop). *In the app* starts with **As herdr-app**, **Deviation N**
(an agreed deviation above), or **Missing:** and what is missing.
`tests/herdr/ledger.test.ts` checks that the two lists match, and that every
function of herdr.d.ts that parity/api.md plans in TypeScript does something
with its arguments (added 2026-12-18, after Play in Settings > Alerts had been
silent since the first release).

| Section | Row | In the app |
| --- | --- | --- |
| (nav) | Send feedback | Deviation 11: no Send feedback button (patch 0009) |
| Look › Layout | Current layout tile, "In use" badge, title | As herdr-app, for the one layout |
| Look › Other layouts | One tile per other layout | Deviation 14: no other layouts, so no group |
| Look › *Layout* options | One row per `layout().options` entry of kind `switch` or `choice` | As herdr-app, over `main.json`'s options |
| Look › Theme | Appearance: System / Light / Dark | As herdr-app: System follows ChromeOS's appearance |
| Look › Theme | Dark | As herdr-app |
| Look › Theme | Light | As herdr-app |
| Look › Theme | caption | As herdr-app |
| Look › Size and fonts | Zoom | As herdr-app |
| Look › Size and fonts | Terminal font | Deviation 8 |
| Look › Size and fonts | Terminal font weight | Missing: written to `settings.json`, but the terminal does not draw with it (*The window*) |
| Look › Size and fonts | Terminal line height | As herdr-app |
| Look › Size and fonts | Terminal cell width | Missing: written to `settings.json`, but the terminal does not draw with it (*The window*) |
| Look › Size and fonts | Terminal scroll speed | As herdr-app |
| Look › Size and fonts | Interface font | Deviation 8 |
| Keyboard (macOS only) | Option key: Automatic | As herdr-app: hidden off macOS |
| Machines | This computer | Deviation 2 |
| Machines | WSL picker + Restart | As herdr-app: hidden off Windows |
| Machines | One row per machine | As herdr-app |
| Machines › row | ⚠ | As herdr-app: the in-app core reports the field |
| Machines › row | Update | Deviation 6 |
| Machines › row | Rename | As herdr-app |
| Machines › row | Remove | As herdr-app |
| Machines › row | needs_login | Deviation 3 |
| Machines › row | busy/result | As herdr-app |
| Machines | footer | As herdr-app |
| Alerts › Sounds | Play sounds | As herdr-app: an alert plays herdr-app's bundled sound (`src/herdr/sound.ts`) |
| Alerts › Sounds | An agent needs you / An agent finished | Missing: Play and alerts play the bundled sounds, but not an MP3 that `sounds.done` or `sounds.blocked` names, which the caption invites |
| Alerts › Notifications | Show notifications | As herdr-app (b0e6d7d, *System notifications*, patch 0014): System posts ChromeOS notifications |
| Alerts › Notifications | Send a test notification | As herdr-app (b0e6d7d, patch 0014): ChromeOS asks for permission the first time |
| Updates › Herdr | `Herdr <version>` | Deviation 10 |
| Updates › herdr-core | `herdr-core <version>` | Deviation 10: no herdr-core row |
| Privacy › Usage data | Share anonymous usage data | Deviation 11: no Privacy section |
| Privacy › Usage data | What we send | Deviation 11: no Privacy section |
