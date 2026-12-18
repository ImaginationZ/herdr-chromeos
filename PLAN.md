# Execution plan

How the design in [DESIGN.md](DESIGN.md) is built, in order. Agreed with the
owner on 2026-11-30. Work happens on a Linux dev machine (at first the
Chromebook's own Linux); the app is tested on an HP Chromebook and a
Pixelbook Go.

## What upstream already gives us

Read from Doriterm's `dev` branch, `8433f4eb8cb282e58182322fc2d183be2439f471`
(`docs/architecture.md`).

- **`packages/client` is transport-agnostic.** It implements hc's hello gate,
  framed upgrade, concurrent calls, attach streams with credit and the event
  feed over a 4-method `ByteLink`. For a new platform the document says to
  implement `ByteLink` over the platform socket and reuse `packages/client`
  unchanged.
- **The direct shape is already measured.** The document benchmarks the
  client SDK against `hc connect` over stdio, with no host, relay or
  encryption. That is this app's shape, with SSH in place of stdio.
- **`apps/web` is a React 19 PWA** with libghostty-vt in WebAssembly. Its boot
  is built around pairing and the relay, which this app replaces.

## Decisions (the owner, 2026-11-30)

- **Client: Doriterm, chosen 2026-11-30** from the tests in DESIGN.md, *Why
  Doriterm*; the owner agreed. Before that: **the agent on the dev machine chooses Doriterm or Ovis** (the owner,
  2026-11-30), from its local IWA tests and M1.5's checks. The owner leans to
  Doriterm (DESIGN.md, *Why Doriterm*); Ovis's path is planned in
  `ImaginationZ/ovis-chromeos`, branch `execution-plan`. Record the choice and
  its evidence in DESIGN.md and README.md, and tell the owner before M2. If
  Ovis is chosen, rework this plan's Doriterm-specific steps and the license
  (Ovis is MIT).
- **Chosen by the agent on the dev machine** (2026-11-30, evidence in DESIGN.md
  and docs/milestones.md): SSH is Go's `x/crypto/ssh` in WebAssembly; the
  build is `scripts/build-iwa.mjs` over Doriterm's own build, with one patch
  (`patches/`); signing with `wbn-sign`, the key in `~/.config/herdr-chromeos/`;
  carriers interchangeable (Direct Sockets, a WebSocket relay; the owner,
  2026-11-30); Doriterm pinned at release tags.
- **Technical choices are the agent's on the dev machine** (the owner, 2026-11-30):
  it has already run many local IWA tests, so it chooses from that evidence
  the SSH implementation, the build and signing set-up, and the other details
  this plan and DESIGN.md suggest, and records each choice and its evidence
  here and in DESIGN.md. The candidates named in DESIGN.md are suggestions,
  not requirements. Anything outside this repository stays the owner's to
  decide.
- **The Herdr app's behavior, ported** (the owner, 2026-12-04): the
  interface follows the Herdr app strictly, its mods ported to the DOM over
  a TypeScript `herdr.d.ts`, with an in-app core in place of a laptop's hc
  (DESIGN.md, *The Herdr app's interface*). Doriterm stays for its client
  libraries; what it has that the Herdr app does not is dropped. Work is
  paced for correctness, not speed. Steps: *M5 onward* below.
- **A local app, no cloud** (the owner, 2026-12-10): the project is the
  Herdr app for ChromeOS, as its name says, and only an IWA. The app reaches its
  target machines over its own network components only, with no cloud
  service, relay or entry machine in between. Its behavior is the Herdr app
  plus a VPN on a laptop; a Chromebook cannot run a VPN of its own, so the
  network components are the reason for the app. The phone, the web page and
  their cloud side belong to `doriterm-anywhere`; the Doriterm interface
  trial of 2026-12-07 is dropped here (kept in `git stash`).
- **Variants** (the owner, 2026-12-07): people should not have to carry
  network components they do not want. Each release has a public base
  variant with no network component and one public variant per network
  component (Tailscale, then WireGuard); the owner's variant has
  the owner's choice of them, keeps the key, Web Bundle ID and update
  manifest 0.5.x were released with, and is published but not advertised
  (it carries Xray). Xray has no public variant: it is in the owner's
  variant, and anyone may build it in (the owner, 2026-12-07). The owner's
  variant takes each network component as it lands. Anyone may build
  another set from the source (README, *Build your own*). Glossary:
  *variant*, *network component*.
- **The device key as a file; mount gone; export and import** (the owner,
  2026-12-07): the device key becomes an ordinary `~/.ssh/id_ed25519` in the
  app's home, as on a laptop, so the home travels whole; the WebCrypto key
  it replaces keeps working until `ssh-copy-id` puts the new key on each
  machine. Settings exports the home as plain files and imports them in
  another install or variant (who exports looks after the file). The home
  gets no encryption of the app's own: Chrome keeps even a non-extractable
  key's bytes in the profile (tested 2026-12-07), so only ChromeOS's own
  disk encryption guards a copied profile. `mount` and `umount` go, and
  ChromeOS's folders step 2 is dropped (the owner: too niche).
- **No components downloaded at run time** (the owner, 2026-12-07): the
  variants stay; export and import make moving between them easy. The
  owner's variant moves to a secret gist (a new key, so a new Web Bundle
  ID; installed fresh there and the home imported), and the public
  `update.json` becomes the base variant's.
- **Target machines.** The first is the dev machine itself. The second is
  another Linux machine, which needs only sshd and hc, both already there.
- **Tools on the dev machine.** Node 26 is there. Add **bun** from its official
  script, at its default location, since Doriterm builds with bun. Add
  **Playwright's Chromium** for automated tests, at Playwright's default
  location. Ask the owner before each install.
- **License.** AGPL-3.0, as Doriterm's; credit in README.md.

## Steps

### Setup (the dev machine)
- Install bun and Playwright's Chromium.
- Install `openssh-server` from apt (sudo, with the owner's passkey). Add a
  dedicated test key to `authorized_keys`. Keep sshd's defaults.
- Check whether ChromeOS's localhost forwarding reaches port 22 through the
  port bridge. Discuss
  another port with the owner only if 22 is not forwarded.
- Keep the IWA signing key outside this repository (for example in
  `~/.config/herdr-chromeos/`, mode 600; a key made earlier for
  `ovis-chromeos` can be reused), separate from SSH keys. The owner
  keeps a copy in their own password manager.

### M0: skeleton
- Pin Doriterm as a git submodule at an exact commit.
- Add the IWA manifest, the build, and signing with `wbn-sign`.
- Result: a signed `.swbn` that reports Direct Sockets as available.
- Iterate with IWA developer mode installing from the Vite dev server's URL,
  which reaches ChromeOS through the port bridge.

### M1: HP Chromebook platform check (the owner, in native Chrome)
- Record the ChromeOS version and turn on IWA developer mode.
- Install `browser-ssh`'s signed bundle and reach the test SSH endpoint with a
  disposable key.
- Install the M0 bundle.
- **If this fails, stop.** Nothing after it is worth building.

### M1.5: checks before building
1. **IWA content security policy.** IWAs enforce Trusted Types and allow wasm
   only through `wasm-unsafe-eval`. Check that `apps/web` and its ghostty wasm
   run under that policy; add a default Trusted Types policy if needed. This is
   the largest unknown.
2. **Several machines.** Whether `packages/client` can hold one `ByteLink` per
   machine, and how much of Doriterm's mesh-based multi-machine view carries
   over without its host mesh.
3. **Entry point.** How much of `apps/web`'s pairing and relay boot an SSH
   entry point replaces.
4. **Layout.** Whether Doriterm reads and writes the workspace layout the core
   keeps (spaces, tabs, splits: the Herdr app's layout document), so the
   Chromebook shows the same workspace as the laptops' Herdr app, or keeps a
   layout of its own.
5. **SSH implementation.** With the chosen one, connect to the dev machine's sshd
   with an ed25519 key, open an exec channel running `hc connect`, and complete
   hc's hello. Skip what earlier local IWA tests already showed.

Report the results to the owner, and ask before building M2.

### M2: one target (the dev machine)
- The SSH `ByteLink`, and the host-key rule (confirm once, fail closed on a
  change). Configure the one machine by hand.
- Evidence: list terminals, attach one live terminal, type into it, and see
  agent status in the sidebar.

### M3: two targets and an update
- **Add the second machine.** Direct Sockets use ChromeOS's network, and the app adds
  no network of its own: it assumes ChromeOS's owner tier VPN is always on
  (the owner, 2026-12-03). That VPN reaches the second machine's port 22 by
  its name there (checked 2026-12-03: the name resolves, sshd answers).
  Still needed: the app's device key on that machine, its line limited to
  `hc connect` and to the Chromebook's address on the VPN.
- **Routing.** Bind each stream and request to its machine when it starts.
- **Recovery.** Recover after lid close, a network change, and a window hidden
  for an hour, with Energy Saver both on and off. Never replay input whose
  outcome is unknown.
  Emulated 2026-11-30 (`tests/e2e/sleep.ts`: short sleep, network change,
  silently dead socket; typed input arrives once). On the HP Chromebook: still to do.
- **Hidden window.** Let go of connections after the window has been hidden
  for a while (start at 10 minutes) and reattach when it is shown.
  Done 2026-11-30 (`app/boot.ts`, tests in `tests/e2e/power.ts` and
  `tests/machine.test.ts`; docs/power.md).
- **Update.** Install a newer build with the same identity. Saved machines and
  keys must survive.

### M4: Pixelbook Go
As in DESIGN.md.

### M5 onward: the Herdr app's interface

Each step is done on the dev machine with automated tests first; the owner installs
a build only once a step works there. Pins: herdr-app `a5b0c75000d0` and
herdr-core `0b968a2f4218` (master, read 2026-12-04), moved as
DESIGN.md, *Following upstream*, says.

1. **The parity list.** Every mod, the Settings frame, the layout and each
   `herdr.d.ts` function in [docs/herdr-parity.md](docs/herdr-parity.md):
   what it does, what it needs from the core or from this computer, and
   whether the Chromebook can do it. A deviation is agreed with the owner
   before it is built.
2. **The in-app core.** Machine add, list, rename, remove and connect, with
   their states; routing of calls, `terminal.list` and events by
   `machine/…`; attach streams with credit, size negotiation and reattach;
   `doc.get` and `doc.set` on each machine, and its own documents (for
   example the machine order) in the app. Tested against a real hc as a hub,
   with two test machines (`go/cmd/testsshd`) as its machines. Doriterm's interface runs on
   it meanwhile, so this step is usable on its own: several machines, and
   connecting without the setup screen once a machine is saved.
   Done on the dev machine, 2026-12-04 (docs/milestones.md, *M5*): the port
   (`src/core/`, docs/in-app-core.md) and its oracle test; then the app's
   boot on it (`app/session.ts`): Doriterm's `openHcLink` opens a link to
   the in-app core, which holds one SSH connection per saved machine with
   the device key and the host-key pins. The setup screen shows on the first
   run, for a first-use host key and for a machine that refuses the key;
   Add machine is a small button and Ctrl+Shift+M, until `machine-add` is
   ported (step 5). 0.3.0's saved machine and pin carry over on the update.
   Still for the owner: install it on the HP Chromebook and add the second
   machine there.
   Since boot integration (2026-12-05, step 4) the window's connection is
   `app/core-link.ts`, and the setup screen and its button are gone: herdr-app's
   `machine-add` adds machines (step 5).
3. **The `herdr.d.ts` layer and the mods' UI kit.** Spaces, tabs, panes,
   agents, commands, theme, settings and keys over the in-app core, as
   herdr-app's Rust does them; the cuts for this computer return what
   docs/herdr-parity.md says. The spike passed (2026-12-04,
   `tests/kit/`): herdr-app's own `confirm` and `sheet-tabs`, byte for byte
   from `upstream/herdr-app`, render at their own sizes and send the right
   commands in Chromium, under the IWA's policy, on a DOM implementation of
   the part of `gpui-kit` they import (`src/kit/`, about 640 lines). So the
   mods run unchanged; `src/kit/` grows with each mod, and the text
   components (`Input`, `Editor`, `TextView`) are written for the DOM.
   Still to check against a real herdr-app window: text truncation inside a
   flex row.
   The `herdr` module is in (2026-12-04, `src/herdr/`, about 4,300 lines):
   a TypeScript port of `window.rs` without the drawing, and of `model.rs`,
   `layout.rs`, `mirror.rs`, `mirror_sync.rs`, `commands.rs`, `programs.rs`
   and the settings, over Doriterm's `HcConnection` to the in-app core. Its
   exports type-check against `herdr.d.ts`. Tests (`tests/herdr/`): the Rust
   tests ported; two screens over the in-app core with two test machines;
   and Chromium with herdr-app's own `sheet-tabs`, `sheet-side` and
   `confirm` on real spaces and tabs, where a command on one screen changes
   the machine's `herdr-app` document and the other screen shows it. Not
   yet: the commands that need the drawn layout or terminal views
   (`pane.go`, `pane.resize`, swap by direction, the selection, scrolling,
   keys and paste), which come with step 4's panes; the mods' key commands
   (`nextCommand`); and deviation 2, which `sheet-side` draws itself.
4. **The workspace.** `workspace-chrome`, `spaces`, `tabs`, `pane`,
   `agents`, `terminals-bar`, `workspace-status`, `menu`, `new-menu`,
   `confirm`, `toast`, `peek`, with Doriterm's ghostty terminal in the panes.
   From here the ported interface replaces Doriterm's.
   The window is drawn (2026-12-05, `src/workspace/`): a DOM port of
   `window.rs`'s drawing over the herdr module, which lays out
   `layouts/main.json` with its option sets, places its mods, frames the
   active tab's panes with `sheet-pane` headers, opens the overlays, and binds
   `keys.json` in herdr-app's key contexts. Each pane's terminal is
   Doriterm's ghostty engine and `@wterm/dom` renderer, with its output pacer,
   imported unchanged and attached through the in-app core. The commands that
   needed the drawn window now run (`pane.go`, `pane.resize`, selection,
   copy, paste, scrolling, `terminal.send_key`), and so do `nextCommand` and
   `terminalRows`. Deviations 2 and 13 are met by patches to a copy of
   herdr-app's defaults (`patches/herdr-app/`, docs/herdr-parity.md,
   *Mod patches*). `src/kit/` gained `on_hover`, `frames`, `InputState` and
   `Input` for `agents`, `sheet-pane`, `peek`, `picker`, `prompt` and `help`.
   Tests (`tests/workspace/`, `tests/herdr/`): the Rust tests of the pane
   geometry, `pane.go`, the dividers and the option sets ported; the key
   bindings; and Chromium, under the IWA's policy, with two screens and two
   test machines: the whole main layout, a real shell in a pane, a split,
   the pane menu, help, the picker, the rename prompt, a toast, peek,
   closing with confirm, and no This computer anywhere.
   Boot integration (2026-12-05, branch `herdr-boot`): the IWA and the test
   build draw this window instead of Doriterm's `apps/web`, which the app no
   longer ships; it keeps Doriterm's client, ghostty engine, renderer,
   output pacer and Kitty transcoder. `app/boot.ts` keeps what the app did
   before: the device key, the core's lines over the carrier with the app's
   SSH, the hidden-window release and the wake revalidation (typing is held
   until the connection is proven or replaced, then sent once), and the
   updates from 0.3.0 and versions 2 and 3, which ask nothing. `home()` and
   `readTextFile` read the app's home. A pane's terminal negotiates
   `size_control` as herdr-app's does, with the last view to resize winning
   when the machine's hc lacks it (the released 0.1.23 does). Deviation 3
   is in: `patches/herdr-app/0003` shows the device key's line and Try again
   where herdr-app says to run `hc machine login`. Tests:
   `tests/e2e/iwa.ts`, `sleep.ts` and `power.ts` on the built IWA, and
   `tests/workspace/size-control.test.ts`. Not yet: what
   docs/herdr-parity.md, *The window*, lists. `workspace-chrome`, `spaces`,
   `tabs`, `pane`, `terminals-bar` and `workspace-status` belong to the other
   layouts (deviation 14).
5. **Settings and Add machine.** `defaults/frame/settings/` and
   `machine-add`.
   Add machine is in (2026-12-05, branch `herdr-boot`): herdr-app's own
   `machine-add`, unchanged, opened from the sidebar's machine menu, by
   `mod.open machine-add`, and at start when no machine is saved. Its
   `hc machine add` goes through `app/add.ts` to the in-app core with the
   app's SSH: a target resolves through `~/.ssh/config` (deviation 4), a
   typed `user@host[:port]` gets a `Host`, a first-use host key is asked in
   the page with no timeout running and written to `known_hosts`, and a
   machine that refuses the device key shows its `authorized_keys` line with
   Try again (deviations 3 and 5; `app/questions.ts`).
   Settings, the palette, the welcome and What's new are in (2026-12-05,
   branch `herdr-settings`): herdr-app's own `defaults/frame/settings`,
   `palette`, `welcome` and `whatsnew`, run as `frame-<name>` on `src/kit/`
   over the herdr module, with patches 0004 to 0010 for deviations 2, 3, 4,
   6, 10, 11, 13 and 14 (docs/herdr-parity.md, *Mod patches*). Settings
   opens by `app.settings {section?}`, the sidebar's gear and the palette;
   its Look writes `settings.json` in herdr-app's format and the window
   takes it at once (zoom, the fonts the app bundles, sizes, themes and the
   layout's options); its Machines lists, renames, removes and updates
   machines through `hc` over the in-app core (Update has the machine update
   its own hc, deviation 6) and edits the app home's `~/.ssh/config` with
   compare-and-swap (deviation 4). The app opens the welcome on a first
   install, as herdr-app does; its second page opens Add machine. What's new
   shows this project's own notes, `CHANGELOG.md` in herdr-app's format
   (deviation 10). The IWA and the test build carry `licenses/` (this
   project's and Doriterm's AGPL-3.0, herdr-app's Apache-2.0 with a NOTICE,
   the fonts' OFL). Not yet: what docs/herdr-parity.md, *The window*, lists
   for the frames.
6. **The rest of the mods**, in the order the parity list gives.
   In (2026-12-05, branch `herdr-panels`): herdr-app's `files`, `changes`
   and `worktree`, unchanged and with no patch. Files and Changes open in
   the layout's `panel` from the tab row's buttons, `layout.select` and the
   welcome's page 3. `worktree` opens from the space menu and `new-menu`
   and reads `worktrees.directory` from `appHome()`. Every git, sh and file
   read goes to the space's machine with `on`. For them the kit gained a
   read-only `Editor` (`src/kit/editor.js`) and `v_virtual_list`; its
   colors since 2026-12-05 come from herdr-app's syntect highlighter in
   WebAssembly (`rust/syntax`, `src/kit/syntax.js`). It also
   keeps three of herdr-shell's runtime rules: QuickJS's `localeCompare`,
   a host call's await resuming as its copy, and text that keeps its
   spaces. `agents` and `new-menu` were checked with a program that
   reports its status over OSC 7501. Tests: `tests/herdr/panels.test.ts`
   on a testsshd machine with a git repository, `tests/kit/syntax.test.ts`,
   the kit's probes, and `tests/e2e/iwa.ts` step 3c. Not yet: what
   docs/herdr-parity.md, *The panels*, lists, and a real coding agent.
7. **The app's SSH as OpenSSH** (DESIGN.md, *Credentials*; with step 5, as
   Add machine needs it): the app's home with `.ssh/config`,
   `known_hosts` and the device key's handle files; target resolution;
   the first-use host key asked in the page and written to `known_hosts`;
   the pins moved there on update (since step 2 in the core's store in
   IndexedDB, behind `Pins` in `app/machine.ts`).
   Done on the dev machine, 2026-12-04 (docs/ssh-home.md; docs/milestones.md,
   *M5*): the app's home in IndexedDB (version 3, store `home`),
   `~/.ssh/config` resolving each target as ssh_config(5) does for `Host`,
   `HostName`, `User`, `Port`, `IdentityFile` and `Include`, a `Host`
   written for each typed target, and `~/.ssh/known_hosts` in OpenSSH's
   format in place of the pins. The pins of 0.3.0 and version 2 move in as
   pin lines and pass with no question. `homeReader` is the read-only side
   for the `herdr.d.ts` layer; `AppHome.writeTextFile` is the write side
   Settings will use (step 5). Deviations from OpenSSH: docs/ssh-home.md.

The key: since 2026-12-03, the app's device key only (DESIGN.md,
*Credentials*).

### After M5: This computer, terminal only

Agreed with the owner, 2026-12-05; it comes before the networks below,
which it gives a place to be set up. The app has a This computer again
(herdr-app's `null`), as a machine that runs terminals only: no agent can
run in ChromeOS, so `knownAgents()` there lists none installed. Its
terminals run a small shell of the app's own, with only the commands the
Herdr app's connections need, so the mods' own paths work again where they
tell the person to run something in a terminal (`hc machine login <m>`,
`hc machine add`), and those patches go.

1. **The in-app core runs This computer's terminals** (its glossary entry
   changes: it runs terminals for This computer only): hc's terminal
   methods for `null` (create, attach, input, resize, status, end, the
   events), its `herdr-app` document in the app's storage, as a laptop's
   core keeps its own.
2. **The shell**, in Go in the same WebAssembly as the SSH layer:
   `ssh <host> [command]` (an interactive session with a pty, resolved
   through `~/.ssh/config` as the app's SSH does), `hc` (the in-app core's
   `machine add|login|ls|rm|rename|update` and `label`, as hc prints them),
   `ssh-keygen -lf`, `cat`, `ls`, a small editor for `~/.ssh/config`,
   `help`, `clear`, `exit`. Later `tailscale`, `xray` and `wg` (the
   networks below).
3. **Logins in the terminal, as hc's**: `hc machine login <m>` asks there
   for a host key, a password or a code, as ssh would, and the in-app core
   keeps that connection for the machine's lines (hc's shared login,
   ControlPersist 600). Password and keyboard-interactive logins become
   possible this way: the earlier "no password login" is the owner's to
   confirm or keep.
4. **Deviations revisited** (docs/herdr-parity.md, *Deviations*): 1 (back
   to the Herdr app's rule), 2 (This computer, terminal only), 3 and 5
   (back to the Herdr app's paths, in this terminal), 9 (This computer's
   files are the app's home). Patches 0001, 0003, 0005 and 0006 are gone.

Done on the dev machine, 2026-12-05 (docs/milestones.md, *After M5: This
computer, terminal only*), not yet installed. The owner confirmed
password and code logins, 2026-12-05; after one the shell offers nothing,
and `ssh-copy-id` adds the device key (docs/ssh-home.md, *Logins*).

Follow-up, proposed 2026-12-05 after the owner accepted the replay "for
now": the in-app core keeps a screen per terminal on the window's ghostty
engine, so an attach is painted as hc paints its own terminals, the 512 KiB
replay kept only for when the engine is not there. Done on the dev machine
(branch `screen-emulation`; docs/milestones.md, *After M5: the core's
screens*), not yet installed.

### After M5: ChromeOS's own files in This computer

Agreed with the owner, 2026-12-05; after *This computer, terminal only*.

1. **Folders the person picks.** A folder chosen in ChromeOS's picker
   (File System Access, `showDirectoryPicker`; the handle kept in IndexedDB
   with a persistent permission) is mounted in This computer's shell, at
   `/mnt/<name>`. herdr-app's `pickFolder()` and `pickFiles()` open that
   picker, and the Files panel browses what was picked (deviation 9
   shrinks). No Unix modes or symbolic links; file watching only where
   `FileSystemObserver` is there.
2. **The home in ChromeOS's files**, as an option in Settings: by default
   the home stays inside the app, as now; the person may move it to a
   folder they pick, and the app copies the home there the first time.
   Then the key is an ordinary file there, as on a laptop (the owner,
   2026-12-05), and an uninstall no longer loses it: a reinstall picks the
   folder again. The app recommends a folder of its own under My files,
   not Downloads (Android apps may read it), not in Google Drive (the key
   would sync), and not shared with Linux. Writes replace a file whole
   (`createWritable`), so a crash leaves no half-written file; if the
   folder is gone or its permission revoked, the app says so and offers to
   pick it again or to use the copy inside the app.

Step 1 is built on the dev machine on the branch `chromeos-folders`, 2026-12-05,
merged, not installed: `mount /mnt/NAME` in This computer's shell, and
herdr-app's `pickFolder` and `pickFiles`, mount a picked folder; Files
browses it (docs/ssh-home.md, *Folders picked in ChromeOS*). Its choices,
in docs/herdr-parity.md, *ChromeOS's folders*, the owner agreed, 2026-12-05. Not yet tried on a Chromebook: the real picker, Chrome's
permission prompt and its persistence. Step 2 is not started.

### Spike: herdr-core and OpenSSH in Wasmer

Proposed by the owner, 2026-12-05: This computer as a real small Linux in
the page, through Wasmer's WASIX (`@wasmer/sdk`): herdr-core itself, OpenSSH
and bash, so the in-app core's port and the app's own SSH could give way
to upstream's code, and `~/.ssh/config` would apply in full. The key may be
an ordinary OpenSSH key file in that home, as on a laptop (the owner,
2026-12-05: no more risk than the desktop); the home is kept by copying it
to IndexedDB on each write. A spike, in a rootless Podman container
(software on trial never goes on the dev machine itself), answers first:

1. **Network**: does a WASIX ssh client (OpenSSH or Dropbear) reach a test
   sshd through Chrome's Direct Sockets, with no relay?
2. **pty and processes**: does WASIX give herdr-core its pty and child
   shells? Does herdr-core at its pin build for WASIX, and what fails?
3. **The home**: does a copy to IndexedDB on each write keep hc's state and
   `~/.ssh` across a reload, with nothing half written?

Only if 1 and 2 hold is the path worth taking. The Go shell of *This
computer, terminal only* goes on meanwhile.

**Outcome (docs/spike-wasmer.md; the owner, 2026-12-05).** 1 holds for TCP
and DNS, not UDP; 3 holds through the SDK's experimental host mount; 2
fails: WASIX has no pty pairs and herdr-core does not build for it. So:

- This computer stays the in-app core with the Go shell.
- Tailscale, WireGuard and Xray go in the app's own Go WebAssembly, UDP
  over Direct Sockets, not through Wasmer.
- Wasmer stays the best base for an optional Linux terminal, started on
  demand (OpenSSH and bash, the home in the page or in ChromeOS files), for
  later. Should herdr-core itself have to run in the page, v86 is the one
  base with a real pty, its power not yet measured.
- The choices of *This computer, terminal only* (logins, the core's screen
  on the window's engine, where the shell writes) are revisited if that
  path is taken.

### In-app Linux: bash and OpenSSH in This computer

Agreed with the owner, 2026-12-11, ahead of tab completion in the shell:
the long-term choice comes first. This computer gets a real Linux user
space in the page, the *in-app Linux*: bash, coreutils and OpenSSH as
WASIX packages on `@wasmer/sdk`, started on demand and closed when its
last terminal ends, so it costs nothing while not started (spike-wasmer.md,
*Power*). bash's own completion, history and scripts, and OpenSSH with all
of `~/.ssh/config`, come from upstream instead of the shell's own code.

- **Two layers.** The in-app Linux runs the programs; the app's Go
  WebAssembly keeps the network components (Tailscale, WireGuard, Xray),
  since WASIX in the browser has no UDP and no TUN, and Tailscale's direct
  paths need UDP over Direct Sockets. Every TCP connection the in-app
  Linux opens goes out through the Go side's dialer, so OpenSSH reaches
  the tailnet and the WireGuard tunnels as the app's SSH does.
- **Helpers, not ports.** `tailscale`, `wg-quick`, `wg`, `xray` and `hc`
  in the in-app Linux are small programs that hand their arguments and the
  terminal to the Go side's commands of the same name: the same device,
  tunnels and machines as now, with their output unchanged.
- **The app's own connections stay on the Go side** (the owner,
  2026-12-11): the in-app core reaches each machine's hc through the app's
  SSH (`go/sshlink`) as now, and runs whether or not the in-app Linux is
  started. OpenSSH there is for connections typed by hand. Both read the
  same files in the app's home: `~/.ssh/config`, `~/.ssh/known_hosts` and
  the device key. OpenSSH applies every option in `~/.ssh/config` and the
  app's SSH only those it takes, so an option may hold by hand and not for
  the app. The ProxyCommand the app writes (`nc -X 5|connect -x
  127.0.0.1:PORT %h %p`) needs an `nc` helper over `go/proxydial`.
- **Not upstream Tailscale in the page.** tailscaled under WASIX would run
  without UDP, so through DERP only; it stays in the Go side.

**Spike first**, in a rootless Podman container, as
spike-wasmer.md was run:

1. **TCP through the Go side**: WASIX OpenSSH, its connections handed to
   the Go side's dialer, reaches a peer over a test tailnet (testtailnet)
   and runs a command there.
2. **Helpers**: `tailscale status` and `hc machine ls` typed in bash run
   the Go side's commands and print their output, with the terminal's size
   and Ctrl+C passed through.
3. **On demand**: after the last terminal ends, `sandbox.close()` and
   `wasmer.close()` free the workers and the memory, and the page's idle
   cost is back to before the in-app Linux started.

Only if all three hold is the in-app Linux planned in full (the home,
logins, the in-app core's terminals, the IWA's CSP, the download size)
for the owner to agree. The shell stays as it is meanwhile.

**Spike result** (2026-12-11, [spike-in-app-linux.md](docs/spike-in-app-linux.md)):
all three hold. Question 3 holds only with the SDK in a dedicated worker
that the page terminates on close: the SDK's WebAssembly memory never
shrinks, so in the page (or a frame) each start and close kept 25 to 80 MB.
Also found: OpenSSH's package hides bash's `/bin` (its `ssh` goes into a
package of ours), helpers take type-ahead until the Go side says when it
reads input, and exit statuses from 79 up arrive as 79 (Wasmer).

**Full plan** (2026-12-13, [in-app-linux.md](docs/in-app-linux.md)), for
the owner to agree: This computer's terminals run `bash -l` in the in-app
Linux, in a dedicated worker closed 30 s after the last terminal; the home
is the app's home through the SDK's host mount, with bytes and modes in
the store; the Go shell stays behind the helpers, for mods' `exec` and as
the fallback; every package in the Web Bundle (16 MB more, gzipped).
The programs (the owner, 2026-12-13): `bash`, `ssh`, `scp`,
`ssh-keygen`, `ssh-copy-id`, `ls`, `cat`, `cp`, `mv`, `rm`, `mkdir`, `grep`,
`less`, `nano` and `git`. Six steps, packages first. The owner agreed on
2026-12-15: a 30 s close, mods' `exec` stays on the Go shell, and every
variant carries the in-app Linux.

**Step 1 done** (2026-12-13,
[in-app-linux-step1.md](docs/in-app-linux-step1.md)): the owner chose
Wasmer's registry packages as they are, no builds of our own and no patched
SDK, since the in-app Linux is not for serious work. Accepted differences:
the registry's bash 5.1 (no `PIPESTATUS` or `pipefail`), uutils for
coreutils, grep without `-P`, the tiny nano, OpenSSH 9.9; and two runtime
bugs (exit statuses above 78 read as 79, stdio can read as a terminal on a
pipe), already reported and fixed in Wasmer's WASIX rewrite, taken when it
reaches `@wasmer/sdk`.

**Step 2 done** (2026-12-15, in-app-linux.md, *Step 2's findings*): the
worker, the SDK with its three patches and every package in the build
(16.2 MB gzipped), started in about 2 s, under the IWA's policy;
`tests/e2e/linux.ts` passes. Each program the page starts has its own file
system but `/workspace` and mounts, so the home (step 3) is a mount, and
`/tmp` too if terminals share it; loopback stays inside the in-app Linux.

**Step 3 done** (2026-12-15, in-app-linux.md, *Step 3's findings*): the
app's home is mounted at `/home/herdr-chromeos`, answered by the page from
the `home` store (now `{ data, mtime }`, bytes kept), each file stored
whole on close; `/tmp` is a shared mount in memory. No modes: the SDK's
mount carries none. `tests/e2e/linux-home.ts` passes.

**Step 4 done** (2026-12-16, in-app-linux.md, *Step 4's findings*): `hc`,
`nc` and the components' commands in bash are one pinned, reproducible
helper (`linux/helper/`) that the page answers with the Go side's
command; the Go side says when it reads input (type-ahead stays with
bash), takes a piped stdin and its end, and keeps stderr and the terminal
apart. Found: Wasmer's `ssh` cannot fork, so `ProxyCommand` and
`ProxyJump` fail in the in-app Linux. `tests/e2e/linux-helpers.ts` passes.

**Step 5 done** (2026-12-16, in-app-linux.md, *Step 5's findings*): This
computer's terminals run `bash -l` in the in-app Linux, with the Go shell
when it cannot start; `/etc/profile` and `/etc/bash.bashrc` give the
prompt, OSC 7 and `clear`. Found: since step 2 the SDK downloaded
coreutils (12.7 MB) from Wasmer's registry at every start, for bash's
dependency; the worker now answers that lookup from the pinned package and
fetches nothing outside the app (start 0.8 s). The e2e tests install the
app from a signed Web Bundle, as Chrome's install from a URL starts no
second worker. Every e2e test passes.

**Step 6 done** (2026-12-17): herdr-parity.md's This computer and
deviations 2, 3, 5 and 9, the glossary's *Shell* and *In-app Linux*,
DESIGN.md's *The Herdr app's interface* now say that This computer's
terminals run bash. docs/power.md has bash idle at its prompt
(`power.ts --here`): about 0.4% of the main thread and 1.2 to 1.8% of a
core in all, shown or hidden, nothing once the in-app Linux has ended.
The in-app Linux is built; it ships with the next version, after the
owner's checks on the HP Chromebook.

### After M5: networks and personal mods

Proposed 2026-12-05, agreed with the owner to plan; each step starts only
after M5 is installed, and each new deviation is the owner's to agree
before it goes into docs/herdr-parity.md.

**Networks as the app's SSH sees them.** A Herdr mod has no network layer:
`herdr.d.ts` gives `exec`, `hc`, files and the window, and the core reaches
each machine with the system's ssh. On a laptop, a VPN or a proxy sits
outside Herdr: the system's VPN, or a `ProxyCommand` or `ProxyJump` in
`~/.ssh/config`. The app does the same in its own home: its SSH takes a
small set of built-in transports where OpenSSH runs a `ProxyCommand`, so
Add machine and the other mods see only an ordinary `Host`. One deviation
covers all of them: the app's SSH runs no outside program, and its
`ProxyCommand` names a built-in transport only. Secrets (a tailnet node's
state, an Xray user ID, a WireGuard private key) stay in the app's
storage, never in `~/.ssh/config`. Each transport is Go compiled into the
same WebAssembly as the SSH layer (`go/sshlink`), handing it a `net.Conn`;
the in-app core is unchanged. In order:

1. **Tailscale**, relayed: done on `herdr-interface` 2026-12-06, not yet
   released (docs/milestones.md, *After M5: Tailscale*). The owner chose
   Go 1.27.4 and Tailscale's latest release (v1.106.4, built as
   `cmd/tsconnect` builds its wasm: gVisor's netstack, DERP over
   WebSocket). This computer's `tailscale up` joins the app's own device
   with a login URL or `--auth-key`; tailnet addresses and MagicDNS names
   then route as on a laptop, with no `ProxyCommand` (docs/herdr-parity.md,
   *Tailscale*). The node state is kept in IndexedDB beside the device key
   and released when the window is hidden (docs/power.md). A tag and ACL
   in the tailnet's policy and `from=` in `authorized_keys` are optional now,
   the owner's choice. Left: the owner's try on the HP Chromebook against the
   real tailnet. Direct paths over Direct Sockets UDP: released in 0.8.1
   (patches/tailscale), DERP as the fallback.
2. **Xray**: done 2026-12-07, released in 0.8.0 (the owner's variant) (docs/milestones.md, *After M5: Xray*; docs/xray.md). The
   owner's decisions, 2026-12-07: upstream Xray-core v26.11.9 with the
   smallest `js/wasm` patches (two), Go 1.27.4; in the owner's variant and
   custom builds only. This computer's `xray up` runs an Xray JSON config
   from the app's home (`~/.config/xray/config.json`, so its user ID is a
   file of the home, as on a laptop, and an export carries it); its
   outbound TCP goes by Direct Sockets. Its inbounds are proxies on
   `127.0.0.1` for the app's SSH (`ProxyCommand nc -X 5 -x
   127.0.0.1:PORT %h %p`) and, while the window is open, for ChromeOS's
   proxy setting. TCP only. Of the three, the one ChromeOS has no route
   for without Android.
3. **WireGuard**: done 2026-12-07, released in 0.8.0 (docs/milestones.md, *After M5: WireGuard*). `wireguard-go`
   at its latest commit with its `tun/netstack` (`go/wgquick`), over
   Direct Sockets UDP in connected mode, in the IWA only; a public variant
   of its own and in the owner's variant (the owner, 2026-12-07). As
   wg-quick on a laptop: `wg-quick up NAME` reads
   `~/.config/wireguard/NAME.conf`; addresses in its `AllowedIPs` and, with
   `DNS` set, names that server answers route through it, with no
   `ProxyCommand`; `wg show`, `wg genkey`, `wg pubkey`; tunnels up come
   back at the app's start (docs/herdr-parity.md, *WireGuard*, agreed
   2026-12-07; released in 0.8.0). Left: a try
   on the HP Chromebook against a real WireGuard server (the first run of
   Direct Sockets UDP). ChromeOS has WireGuard of its own; what this adds
   is a tunnel for the app alone.

Go's WebAssembly is single-threaded and its ciphers pure Go: enough for
terminals, slower for large file transfers.

**Personal mods.** In the Herdr app, a person's own mods live in the app
home's `mods/<name>/` (`mod.json`, `main.js`), reload on save, and come
from Duplicate mod or from shared folders (herdr-app
`defaults/AGENTS.md`, *Layouts and mods other people made*). The app
bundles herdr-app's mods at build time, and the IWA's policy
(`script-src 'self' 'wasm-unsafe-eval'`) runs no script outside the signed
bundle. The plan:

1. A host for personal mods in QuickJS compiled to WebAssembly, as
   herdr-app runs its mods in QuickJS, with the kit's calls bridged to the
   DOM.
2. Where personal mods come from, the owner's choice: a machine's
   `~/.config/herdr-app/mods`, read through the in-app core and reloaded
   when it changes, so an agent on that machine writes them; or the app's
   home with an editor in the app.
3. What they cannot do, as deviations: no programs on this computer (there
   is none; `exec` and `hc` with `on` work), `fetch` under the browser's
   cross-origin rules, files of the app's home only, and no
   `herdr-app check` or control socket.

Personal layouts stay out with deviation 14.

## To do

As of 2026-12-07, after 0.8.1; in no fixed order unless marked.

- **The owner's checks on the HP Chromebook**: the move to the owner's variant
  (export, a fresh install, import); an update arriving by itself; `tailscale
  up` against the real tailnet; export and import with ChromeOS's real
  picker; the signing keys backed up.
- **On the HP Chromebook, after 0.8.0**: WireGuard against a real server (the
  first run of Direct Sockets UDP), Xray with a real server and ChromeOS's
  proxy setting, and Settings > Network with ChromeOS's real file picker.
  The deviations of WireGuard, Xray's `ProxyCommand` and Settings > Network
  (17) were agreed 2026-12-07.
- **Xray, later perhaps**: UDP over Direct Sockets, geo files; the two
  `js/wasm` patches proposed upstream, only when the owner asks.
- **Tailscale's direct paths** (first, the owner, 2026-12-07): released in
  0.8.1. A bound Direct Sockets `UDPSocket` for magicsock, DERP as the
  fallback, with `patches/tailscale` (one patch, `scripts/patched-modules.mjs`)
  and the wasm keeping `udptransport` and `nattraversal`; tested end to end
  over the relay's stand-in (`tests/e2e/tailnet.ts`, step 3). On the
  HP Chromebook still: a bound `UDPSocket` in a real IWA (never run yet), and
  `tailscale status` showing `direct` to a real peer. First real run
  (the Pixelbook Go, Chrome 150, 2026-12-10): the bound `UDPSocket` opens and
  STUN works (the peer's `tailscale debug peer-endpoint-changes` lists the
  app's public endpoint), but the path to that peer stays on DERP. Both
  sit behind the same public IPv4 (no hairpin), the peer inside a NAT of
  its own, and that Wi-Fi hands out 100.64.0.0/10 addresses, which
  Tailscale's `netmon.LocalAddresses` skips as its own range on every OS,
  so the app's LAN endpoint is never offered; a laptop running Tailscale
  there would relay too. But two Linux laptops with Tailscale on that
  Wi-Fi go direct over IPv6, and the app does not: 0.8.2 fixes the
  IPv6 local endpoint's port (it carried the IPv4 socket's) and adds
  `tailscale ping` and `tailscale netcheck`; `tests/e2e/tailnet6.ts` goes
  direct over IPv6 on Linux, before the fix too. On the Pixelbook after
  0.8.2 (2026-12-11): `tailscale netcheck` finds UDP, IPv4 and IPv6, and
  `tailscale ping` to one of those laptops answers directly over IPv6 at
  the first ping (14 ms). So the port was it: done. The peer with IPv4
  only stays on DERP from that Wi-Fi (no hairpin), as a laptop would.
- **Personal mods** (*After M5: networks and personal mods*): where they
  come from is the owner's choice.
- **Two windows on one terminal**: wait for herdr-core's and herdr-app's
  size_control releases, then `hc update` on the dev machine and check again.

