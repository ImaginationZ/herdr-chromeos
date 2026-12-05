# Herdr on ChromeOS design

## Goal

Work with the hc terminals and agents of several machines from one Chromebook
window, in an interface close to the Herdr app's: spaces, tabs, panes and an
agents sidebar. Keep SSH private keys on the Chromebook, and let each target
machine hold only its own authorized public key. Run in native Chrome on
ChromeOS, without Linux (Crostini) or Android on the Chromebook, to save
battery: an idle Linux with its usual services costs about 1.6 W, about a
quarter of the Chromebook's draw with the screen on (measured 2026-12-04:
[docs/power.md](docs/power.md), *Owner checks*, 5). Follow upstream as it evolves.

An Isolated Web App (IWA) is Chrome's signed application package. Its Direct
Sockets API supplies raw TCP. A target machine is a machine whose terminals the
app shows. It runs sshd and hc (herdr-core), and nothing else for this app.

### Why Doriterm

The owner leans to Doriterm over Ovis (2026-11-30). The Chromebook is a laptop
and needs no chat view built for phones, and Doriterm is the closest to the
Herdr app. Its client speaks hc's own protocol, so a target machine needs no
web service of its own.

**Chosen: Doriterm** (the agent in the dev machine, 2026-11-30; the owner agreed).
Evidence, read in the dev machine:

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
  Doriterm web client (apps/web, packages/client)
    → ByteLink implementation over SSH
    → SSH client over Chrome Direct Sockets
    → sshd on the target machine, an exec channel running `hc connect`
    → hc on that machine
```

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
- **The app's own entry point.** It replaces the pairing and relay boot of
  `apps/web` with a machine list and SSH connections. Keep changes to
  Doriterm's code small and in a few places.
- **Several machines.** Hold one connection per machine and map each to the
  machine's identity in the interface. Bind each attach stream and request to
  its machine when it starts, so a later selection change cannot redirect it.
  Doriterm's own multi-machine view comes from its host mesh, which this app
  does not run, so check how much of it carries over.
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
  (chosen 2026-11-30 by the agent in the dev machine, PLAN.md *Decisions*).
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
**The device key** (the owner, 2026-12-03: as Herdr's own apps add a server):
the app makes an Ed25519 key on first use and shows its public key as one
`authorized_keys` line, which the owner adds on each machine
(`app/device-key.ts`). It is a non-extractable WebCrypto key stored as a
`CryptoKey` in IndexedDB, as Doriterm keeps its own device key: the page signs
with it (Go's `ssh.Signer` calls into WebCrypto) but can never read it, so it
is in no file, clipboard or log, and needs no passphrase or unlock. It has no
backup: if the app's data is cleared, the app makes a new key, which is
authorized again, and the old line is removed on each machine. The app takes
no other key: pasting a private key was dropped the same day. Bind SSH
host-key verification to each
configured host and port. Ask for confirmation of the initial fingerprint
using a trusted source and reject changes until the owner verifies them.
Disable SSH agent forwarding. On the target machines, restrict the key to what
the app needs where sshd allows it. Bundle executable resources inside the
signed IWA. Keep credentials out of logs, fixtures, release artifacts and
source control.

Hardware-backed SSH keys and PIN-based unlock are separate evaluations.

## Following upstream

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
| Doriterm's client, SSH `ByteLink` to `hc connect` | The Herdr app's model on a laptop, nothing to run on the target machines. This is the initial design. |
| Ovis UI and stock Ovis on each target over SSH | Ovis's chat view and approval UI matter. Needs Ovis on each target machine and HTTP and WebSocket carried over SSH. Explored in `ImaginationZ/ovis-chromeos`. |
| Ovis or the Herdr app inside ChromeOS's Linux | Battery matters less than no development. Works today, but keeps the Linux VM and its services running; about 1.6 W idle, measured ([docs/power.md](docs/power.md), *Owner checks*, 5). |
