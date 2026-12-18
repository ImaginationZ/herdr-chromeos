# Herdr on ChromeOS design

## Goal

Work with the hc terminals and agents of several machines from one Chromebook
window, with the Herdr app's behavior: its spaces, tabs, panes, agents
sidebar, menus, Settings and Add machine, as the Herdr app does them, except
where the Chromebook cannot (*The Herdr app's interface*). Keep SSH private keys on the Chromebook, and let each target
machine hold only its own authorized public key. Run in native Chrome on
ChromeOS, without Linux (Crostini) or Android on the Chromebook, to save
battery: an idle Linux with its usual services costs about 1.6 W, about a
quarter of the Chromebook's draw with the screen on (measured 2026-12-04:
[docs/power.md](docs/power.md), *Owner checks*, 5). Follow the Herdr app and
herdr-core as they evolve.

An Isolated Web App (IWA) is Chrome's signed application package. Its Direct
Sockets API supplies raw TCP. A target machine is a machine whose terminals the
app shows. It runs sshd and hc (herdr-core), and nothing else for this app.

## The Herdr app's interface

Decided with the owner, 2026-12-04. Until then the app showed Doriterm's own
interface, which follows its own product (its machine mesh, phones first)
and could only come close to the Herdr app's. Now:

- **The Herdr app is the specification.** Its interface is public
  (`herdrdev/herdr-app`, Apache-2.0): mods in JavaScript
  (`defaults/mods/`, `defaults/frame/`), the window's structure
  (`defaults/layouts/main.json`), and the API they call (`defaults/herdr.d.ts`),
  implemented in its Rust (`src/model.rs`, `src/layout.rs`,
  `src/mirror_sync.rs`). Its mods draw with GPUI (`gpui-kit`), which no
  browser runs. The mods, though, use a small part of it: about 20
  components (`div`, `h_flex`, `v_flex`, `View`, `svg`, `Input`,
  `Scrollbar` …) and builder methods that are mostly flexbox styles. So the
  first choice is to run herdr-app's own mod sources on a DOM implementation
  of that part and of `herdr.d.ts`, changing a mod only for a deviation.
  A spike showed it works (PLAN.md, M5, 3). The mods are read from
  `upstream/herdr-app`, a submodule pinned like Doriterm. Where a mod cannot
  run as it is, it is ported by hand, its logic kept in its own structure. Either way each mod records the
  herdr-app commit it matches, so an update is that commit's diff, carried
  over.
- **The in-app core.** On a laptop the Herdr app talks to the laptop's core,
  and that core reaches other machines with `hc machine add`. The Chromebook
  has no core and no `ssh` command, so the app runs an in-app core: the part
  of hc that adds machines, holds a line to each and routes calls, streams and
  events by `machine/…` (herdr-core `crates/herdr-core/src/remote.rs`,
  `remote/`, `machines.rs`). Each line is an SSH connection with the device
  key (*Credentials*). Its own terminals are This computer's. It is
  tested against a real hc acting as the same hub.
- **The in-app Linux** (the owner, 2026-12-11; built 2026-12-13 to
  2026-12-17, docs/in-app-linux.md): This computer's terminals run bash,
  coreutils, OpenSSH, grep, less, nano and git as Wasmer's WASIX packages
  in a worker, started with the first terminal and ended 30 s after the
  last. The network components stay in the app's Go WebAssembly. The
  in-app Linux's TCP goes out through its dialer, and `tailscale`,
  `wg-quick`, `wg`, `xray`, `hc` and `nc` there are helpers that run the
  Go side's commands. The app's own connections to each machine's hc stay
  on the app's SSH and do not need the in-app Linux. Both read the same
  `~/.ssh/config`, `known_hosts` and device key. Where the in-app Linux
  cannot start, a terminal runs the app's own shell instead.
- **This computer runs terminals only** (the owner, 2026-12-05). herdr-app
  marks it as `null` (a space's `machine`, `machines()`, `on` omitted). The
  in-app core runs its terminals, each running bash in the in-app Linux
  (above); mods' `exec` there runs in the app's own shell (`ssh`, `hc
  machine`, `hc label` and a few file commands over the app's home); no
  agents run there. As hc does for its terminals, the in-app core keeps a
  screen for each of them, on the ghostty engine the window runs, and
  paints a viewer from it when it attaches (docs/in-app-core.md, *This
  computer's terminals*). What else only this computer offers is met over the
  app's own storage or cut: the folder and file pickers, `home()`,
  `appHome()`, `fonts()`, `watchFolder`, `exec`, `readTextFile` or
  `writeTextFile` without `on`, and the `~/.ssh/config` hosts Add machine
  lists. Each is a deviation, listed in
  [docs/herdr-parity.md](docs/herdr-parity.md) with what the app does
  instead; nothing differs from the Herdr app without an entry there.
- **Doriterm supplies libraries, not the interface.** Kept: its hc client
  (`packages/client`), protocol types and layout sync (`packages/protocol`)
  and its ghostty terminal in WebAssembly. Its mesh, pairing, relay, vault,
  push and its own screens are not used. If one base had to go, it would be
  Doriterm (the owner, 2026-12-04): the protocol can be generated from
  herdr-core's `schema/hc.openrpc.json`, the client is about 3,000 lines,
  and herdr-core has a ghostty crate of its own.

### Why Doriterm

Doriterm was chosen on 2026-11-30 for its client and its interface. Since
2026-12-04 only its libraries are used (*The Herdr app's interface*). The
reasons below still hold for the client.

The owner leans to Doriterm over Ovis (2026-11-30). The Chromebook is a laptop
and needs no chat view built for phones, and Doriterm is the closest to the
Herdr app. Its client speaks hc's own protocol, so a target machine needs no
web service of its own.

**Chosen: Doriterm** (the agent, 2026-11-30; the owner agreed).
Evidence, read on the dev machine:

- Doriterm's `packages/client`, unchanged, works over an SSH exec channel
  running `hc connect` (`spike/ssh-exec-link.ts`: Doriterm's `ProcessLink`
  over OpenSSH to the dev machine's sshd on `127.0.0.1:2223`, with a key forced to
  `hc connect`): hello in 124 ms (hc 0.1.22), `terminal.list`, the
  `herdr-app` layout document read, attach with a first paint at 153 ms, typed
  input echoed in 3 ms.
- Native Chrome 158 installs a signed IWA and its Direct Sockets reach that
  sshd (`ImaginationZ/ovis-chromeos`, `docs/milestones.md`).
- The audit of Doriterm `dev` at `9568c7be` ([docs/doriterm-audit.md](docs/doriterm-audit.md)):
  the `ByteLink` is a plain byte stream; `apps/web` runs no relay or Noise code
  outside relay mode and has a loopback branch to copy (`connect.ts`); the
  layout is hc's shared `herdr-app` document; agent status comes from hc's
  events alone; the built app has no inline scripts and loads its wasm with
  `compileStreaming`.
- Against Ovis: Ovis needs its service and, where `OVIS_TOKEN` is set, a token
  beside the SSH key on each target; its chat view is not needed on a laptop.

Costs: an SSH client in the browser that opens exec channels; three
`innerHTML` writes and some `Worker` URLs under Trusted Types; notifications
through the IWA instead of the host's web push; a fast-moving upstream with
one main author (*Following upstream*); AGPL-3.0.

## Architecture

```text
ChromeOS IWA
  the Herdr app's mods, ported to the DOM, over the herdr.d.ts API
    → Doriterm's hc client (packages/client), one connection
    → the in-app core: machine list, routing by machine/…
    → per machine: SSH over Chrome Direct Sockets, with the device key
    → sshd on the target machine, an exec channel running `hc connect`
    → hc on that machine
```

Until boot integration (2026-12-05, PLAN.md, M5, 4), Doriterm's `apps/web`
was the interface, with the in-app core in place of a single SSH link. The
app now ships the ported window and keeps only Doriterm's client and
terminal (docs/upstream.md).

- **The seam is Doriterm's `ByteLink`.** `packages/client` is a
  transport-agnostic hc client (`HcConnection.open(link)`) over a 4-method
  `ByteLink`. Doriterm's architecture document lists "implement `ByteLink`
  over the platform socket and reuse `packages/client` unchanged" as the path
  for a new platform. Here, one `ByteLink` is one SSH exec channel running
  `hc connect`. hc documents `hc connect` as carrying its protocol over stdin
  and stdout, including through SSH.
- **No Noise layer and no relay.** Doriterm encrypts with Noise because its
  bytes cross a relay. SSH already authenticates and encrypts the direct
  connection, so this app links `packages/client` to the SSH channel without
  `packages/crypto` or `packages/relay-client`. Doriterm's architecture
  document measures this direct shape ("client SDK → `hc connect` over stdio").
- **The app's own entry point.** `app/boot.ts` starts the in-app core and
  the window, in place of `apps/web`'s pairing and relay boot. Doriterm's
  code is used unchanged.
- **Several machines.** The in-app core holds one SSH connection per machine,
  as hc holds one line per machine it added, and the interface sees one core
  with machines, as the Herdr app does. Bind each attach stream and request to
  its machine when it starts, so a later selection change cannot redirect it.
  Doriterm's own multi-machine view comes from its host mesh, which this app
  does not run.
- **Layout.** The Herdr app keeps each machine's spaces, tabs and splits in
  that machine's core, shared by every connected screen. Prefer that shared
  layout over a layout of the app's own, if Doriterm can use it.
- **Connections on demand.** Establish a connection when its machine is opened.
  On wake, a network change or the window becoming visible, revalidate it and
  reattach. Do not automatically replay input whose outcome is unknown
  (Doriterm holds input until a woken link proves itself). Let go of the
  connection once the window has been hidden for 10 minutes and connect again
  when it is shown: a terminal's output costs CPU and traffic even in a hidden
  window. Measurements and the sleep cases: [docs/power.md](docs/power.md).
- **SSH implementation: Go's `golang.org/x/crypto/ssh` in WebAssembly**
  (chosen 2026-11-30 by the agent, PLAN.md *Decisions*).
  `go/sshlink` opens one SSH connection per machine and exec channels on it;
  `go/wasm` exposes it to the page as `herdrSsh`; `src/ssh/ssh-link.ts` is the
  `ByteLink`. Why: it was already proven in this setup (`ovis-chromeos`'s
  tunnel, 16 tests), it is maintained by the Go team (BSD), it compiles with
  only `'wasm-unsafe-eval'`, and the same code runs natively for tests. The
  cost is a 6.9 MB module. `@microsoft/dev-tunnels-ssh` stays the
  alternative if size matters (not tried). Pinned Go 1.26.11 (`go.mod`
  toolchain) and `x/crypto` v0.59.0.
- **Carriers are interchangeable** (the owner, 2026-11-30: a wider reach).
  SSH runs in the page above a byte stream, so the stream's provider only
  ever carries SSH ciphertext (`src/carrier/`): **Direct Sockets** in an
  IWA, or a **WebSocket relay** for an ordinary web page on any browser. A
  build picks its carriers (`scripts/build-iwa.mjs --carriers=`); the IWA
  build has Direct Sockets only. A relay must be `wss:`, limit the targets it
  reaches and ask for a token, or it is an open TCP forwarder; where to run
  one is the owner's decision. Its trade-offs against the IWA: a service to
  run, one more hop, and the served page (not a signed bundle) holds the
  decrypted key while in use.
- **Trusted Types.** IWAs enforce them. `app/trusted-types.js`, the page's
  first script, is a default policy that admits only `innerHTML = ""` (the
  clears in `@wterm/dom`) and same-origin script URLs (Workers, pdf.js), and
  never script text; anything else throws and shows in the tests.

[Doriterm architecture](https://github.com/sisyphuslabs/doriterm/blob/dev/docs/architecture.md) ·
[Herdr Core client API](https://github.com/herdrdev/herdr-core#build-your-own-client) ·
[Chrome Direct Sockets](https://developer.chrome.com/docs/iwa/direct-sockets) ·
[dev-tunnels-ssh](https://github.com/microsoft/dev-tunnels-ssh) ·
[browser-ssh](https://github.com/o16s/browser-ssh)

## Credentials

The SSH key is the only credential. hc's protocol arrives through the
authenticated SSH channel, with no token of its own.

Use a revocable SSH key dedicated to the Chromebook on the target machines.
**The device key** (the owner, 2026-12-03: as Herdr's own apps add a server;
as a file, the owner, 2026-12-07): the app makes an Ed25519 key on first use
and shows its public key as one `authorized_keys` line, which the owner adds
on each machine (`app/device-key.ts`). It is an ordinary OpenSSH key pair in
the app's home, `~/.ssh/id_ed25519` and its `.pub`, as on a laptop, so it
travels with the home: Settings exports it with the machines and layouts as
plain files, and an import in another install or variant brings it back
(`app/backup.ts`). Up to 0.6.0 it was a non-extractable WebCrypto key: the
page could sign with it but not read it. That guarded the key against code
in the page only; Chrome keeps even a non-extractable key's bytes in the
profile's files (tested 2026-12-07), so a copied profile carried it all the
same, and only ChromeOS's encrypted user data guards a profile at rest. The
page runs only this project's code under the IWA's policy, so the file is no
weaker in practice, as `~/.ssh` is readable by every program of the person
on a laptop. That older key stays usable after the update, offered after
the file's, until `rm ~/.ssh/id_ed25519_webcrypto` forgets it
(docs/ssh-home.md). The app takes
no other key: pasting a private key was dropped the same day. Bind SSH
host-key verification to each
configured host and port. Ask for confirmation of the initial fingerprint
using a trusted source and reject changes until the owner verifies them.
Disable SSH agent forwarding. On the target machines, restrict the key to what
the app needs where sshd allows it. Bundle executable resources inside the
signed IWA. Keep credentials out of logs, fixtures, release artifacts and
source control.

**The app's SSH behaves as OpenSSH, in the app's own home** (the owner,
2026-12-04). The in-app core opens each line with the app's SSH as hc uses
`ssh`, and that SSH follows OpenSSH's rules over files in the app's home:

- `~/.ssh/config`: `Host`, `HostName`, `User`, `Port` and `IdentityFile`
  resolve a target as ssh does. Add machine writes a `Host` for a typed
  `user@host[:port]`; Settings edits the file. Mods read it, as on a laptop.
- `~/.ssh/known_hosts`: written once a first-use host key is confirmed in
  This computer's terminal, as ssh asks there; a changed key is refused, as
  ssh refuses it. It replaces the pins kept in `localStorage` until then.
- `~/.ssh/id_ed25519` and `id_ed25519.pub`: the device key, as ssh-keygen
  writes it. The public file is its `authorized_keys` line.
- Logins in This computer's terminal (the owner, 2026-12-05; it replaces
  "no password login"): the device key first, then a password or a code
  where the machine asks, never stored. The connection is shared with the
  machine's lines for 10 minutes. Where the machine refuses the device key
  and asks nothing else, the terminal shows the device key's line to add
  there (docs/ssh-home.md, *Logins*). After a typed login, `ssh` behaves as
  OpenSSH's does on Linux: it offers nothing; adding the key there is a
  command of its own, as `ssh-copy-id` (the owner, 2026-12-05).

The home is read-only to mods (docs/herdr-parity.md, 9); the app's SSH,
Settings and the shell write it.

Hardware-backed SSH keys and PIN-based unlock are separate evaluations.

## Following upstream

Three upstreams, each followed at its own layer: the Herdr app for the
interface and behavior, herdr-core for the in-app core and the protocol, and
Doriterm for the client libraries. For the first two:

- **The Herdr app.** Each ported mod and the `herdr.d.ts` layer name the
  herdr-app commit they match ([docs/herdr-parity.md](docs/herdr-parity.md)).
  To update, read herdr-app's diff from that commit, carry each change over or
  record it as a deviation, and move the recorded commit.
- **herdr-core.** The in-app core names the herdr-core version whose routing
  it follows. Its tests run against that hc as a hub; a new hc release is
  read for changes to `remote.rs`, `machines.rs` and the schema before the
  version moves.

The rest of this section is about Doriterm.

Doriterm moves fast (about 2,100 commits in its first four weeks, nearly all
by one author), so the app is built to take its changes cheaply, and to give
back what helps both projects (the owner, 2026-11-30).

- **Seams before edits.** This project's code sits behind Doriterm's own
  extension points: the `ByteLink`, its connection modes, and the
  `window.doriface` object a native shell provides. An edit to a Doriterm file
  is the exception: few, small, marked, and listed in
  [docs/upstream.md](docs/upstream.md) with why it exists.
- **Each upstream-worthy change on its own.** A fix Doriterm would want (for
  example Trusted Types safe writes) is its own commit with a write-up ready
  to become a pull request, so the private patch set shrinks as upstream
  takes them.
- **Contact with the author goes through the owner.** Issues, pull requests
  and messages are drafted in `docs/upstream.md`; the owner decides whether,
  when and how they are sent.
- **Updates are tested, not followed live.** Move the pin deliberately, run
  this project's tests and Doriterm's client tests against it, and read the
  diff of the seams before taking it.

1. Pin Doriterm as a git submodule at an exact commit, and build with its
   dependency lockfile. Keep the ChromeOS entry point and the SSH `ByteLink`
   in this project. Propose generally useful changes upstream.
2. Compatibility follows two versions: Doriterm's client and each target
   machine's hc. hc's `hello` exchange negotiates the protocol. Test the
   pinned client against the hc versions the target machines run, and publish
   the actual compatibility matrix.
3. Add a check that opens a version update when Doriterm or hc releases.
4. Test two machines with overlapping terminal identifiers. Verify terminal
   streaming and resize, status events, the agents sidebar, selecting another
   machine while a request is pending, and reconnecting without duplicate
   input.
5. Publish passing builds as signed web bundles with a stable IWA identity and
   a monotonic app version. Record the Doriterm and hc revisions in each build.
   Keep the release signing key outside the repository and separate from SSH
   keys. Hold a failing update at the last compatible release. Confirm install
   and update behavior on personal ChromeOS before committing to automatic
   distribution through an update manifest.

[Doriterm releases](https://github.com/sisyphuslabs/doriterm/releases) ·
[Chrome IWA installation and updates](https://developer.chrome.com/docs/iwa/introduction)

### Upstream's maintainers and what the app trusts

Read from GitHub on 2026-11-30.

- **Doriterm is young and has one maintainer.** The repository was created on
  2026-11-03 and reached v0.1.32 within four weeks, often with several
  releases a day. Its author, YeonGyu Kim (`code-yeongyu`, also the author of
  `oh-my-openagent`), made nearly all of its commits, issues and pull
  requests. It has few outside users yet (66 stars, 7 forks). Its company,
  SisyphusLabs, builds coding-agent harnesses on herdr. Commits name a
  private `sisyphuslabs/doriterm-ultimate`, which may be a separate
  commercial edition.
- **Ovis has more users but also one main author.** It was created on
  2026-09-17 and has 2,276 stars and 326 forks. `devswha` made most of its
  commits, with several outside contributors.
- **What the app trusts is the pinned code, not the project.** The app
  bundles a pinned Doriterm commit in its own signed IWA. It does not use
  Doriterm's relay or its hosted app, and it calls none of their services
  at run time. Review upstream's diff before moving the pin, and build only
  from its lockfile.
- **The risks are churn and a single maintainer.** Keep the app's dependence
  small: the 4-method `ByteLink` and hc's own protocol, which hc owns, not
  Doriterm. Keep the app's changes to Doriterm's code in a few places so that
  moving the pin stays cheap. If upstream stops or changes course, the
  AGPL-3.0 lets this project carry on from its last pin.

## First milestones

| Milestone | Evidence to capture |
| --- | --- |
| 1. HP Chromebook platform check | In native Chrome, record the ChromeOS version and install the existing signed `browser-ssh` bundle. Confirm it reports Direct Sockets and reaches an authorized test SSH endpoint using a disposable test key. Install this project's first signed bundle. Try the update manifest path separately. |
| 2. One target | Over the app's SSH connection to one machine, open hc's protocol through `hc connect`, list terminals, attach one live terminal, type into it, and see agent status in the sidebar. |
| 3. Two targets and an update | Switch between two machines without cross-routing, recover after lid close, a network change and a long-hidden window, and install a newer signed build with the same identity. Confirm saved machine settings and the local key store still work. |
| 4. Pixelbook Go | Repeat the native Chrome install, SSH reachability and suspend/resume tests once it arrives. Measure battery use under a representative session. |

Use the HP Chromebook's native Chrome for milestones that depend on ChromeOS. A
Chromium inside ChromeOS's Linux cannot establish whether native Chrome
supports the install and networking path.

[browser-ssh signed bundle and update manifest](https://o16s.github.io/browser-ssh/) ·
[Google's developer installation instructions](https://support.google.com/chrome/a/answer/9367354)

## Alternatives

| Approach | Use it when |
| --- | --- |
| The Herdr app's mods ported, Doriterm's client, the in-app core over SSH | The Herdr app's behavior matters, and the device key stays on the Chromebook. Chosen 2026-12-04. |
| Doriterm's interface, SSH `ByteLink` to `hc connect` | Doriterm's own interface is enough. The initial design, until 2026-12-04. |
| Doriterm's interface patched toward the Herdr app's | Never chosen: every Doriterm release would conflict with the patches, and a Herdr change would mean patching Doriterm again. |
| One hub machine's hc adds the others (`hc machine add` there) | Little code, but the other machines trust the hub's SSH key, not the device key, and all of them go when the hub does. |
| Ovis UI and stock Ovis on each target over SSH | Ovis's chat view and approval UI matter. Needs Ovis on each target machine and HTTP and WebSocket carried over SSH. Explored in `ImaginationZ/ovis-chromeos`. |
| Ovis or the Herdr app inside ChromeOS's Linux | Battery matters less than no development. Works today, but keeps the Linux VM and its services running; about 1.6 W idle, measured ([docs/power.md](docs/power.md), *Owner checks*, 5). |
