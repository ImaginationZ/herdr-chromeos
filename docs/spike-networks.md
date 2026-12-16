# Spike: networks in the app's SSH

This spike checks the plan in PLAN.md, *After M5: networks and personal
mods*: Tailscale, Xray and WireGuard as built-in transports, each Go in the
same WebAssembly as `go/sshlink`, each handing it a `net.Conn` where OpenSSH
would run a `ProxyCommand`. It answers four questions:

1. Tailscale: does `cmd/tsconnect` build with the app's Go, how big is it,
   what does it need from the page, where does its node state go, and how
   does it hand `go/sshlink` a connection?
2. Xray: do the packages for a VLESS client over TLS and WebSocket build
   for `js/wasm`, and if not, what would a client of our own take?
3. WireGuard: does `wireguard-go` with `tun/netstack` build for `js/wasm`,
   and what would a UDP socket over Direct Sockets need?
4. For each: how it plugs into the app, its power and memory costs, what the
   owner provides, and a first implementation step.

Run on 2026-12-05 on the dev machine. Each transport ran end to end against
servers on loopback, in-process and from the transport's own module: no
real tailnet, no VPN server, no sign-in, no real keys. The experiments are
in `spike/networks/`, each a Go module of its own; `go/go.mod` is
unchanged. The two Tailscale modules were removed once Tailscale went into
`go/tailnet` (2026-12-07); they are in git at 0ffeafa.

## Answers

| Transport | Builds for `js/wasm` | Adds to the app's wasm (raw / gzip) | Ran in Chromium | Verdict |
| :--- | :--- | :--- | :--- | :--- |
| Tailscale (`cmd/tsconnect`) | **Yes, with Go 1.27.4.** The current commit needs Go 1.27.4; the app pins 1.26.11. v1.102.4 builds with 1.26.11 (one build tag dropped). | +19.8 MB / +4.1 MB | **Yes**: joined a test tailnet over WebSocket (control and DERP), SSH to a peer, came back from kept state after a reload | Feasible as planned; first decide the Go version |
| Xray (Xray-core) | **No, without patches**: two packages fail. **Yes** with 4 mechanical patches. | Xray-core client: +24.1 MB / +4.7 MB. Own VLESS client: +2.4 MB / +0.5 MB | **Yes**: Xray-core over TLS, uTLS, WebSocket, REALITY and REALITY with Vision; our VLESS client over TLS and WebSocket | Start with our own VLESS client; REALITY later |
| WireGuard (`wireguard-go`) | **Yes, unchanged**, with Go 1.26.11 | +5.7 MB / +1.1 MB | **Yes**: handshake and SSH through the tunnel, datagrams over a stand-in for Direct Sockets UDP | Feasible; needs a UDP carrier |

All three hand `go/sshlink.Open` an ordinary `net.Conn`, and `go/sshlink`
needs no change. Tailscale and WireGuard carry packets through gVisor's
netstack and move about 5 MB/s of SSH data in Chromium; VLESS carries a
stream and moves 20 to 35 MB/s. A terminal needs about 10 KB/s
([power.md](power.md)).

## Method

- **Go**: the app's Go 1.26.11, and Go 1.27.4 where Tailscale's current
  commit asks for it. The `go` command downloaded Go 1.27.4 as a toolchain
  module (`GOTOOLCHAIN=auto`) into the module cache, as it fetched 1.26.11
  for `go/`; nothing else was installed.
- **Browser**: Playwright's Chromium already on the dev machine (Chrome for
  Testing 159.0.8154.6, headless), driven by `chromedp` from each Go test.
  The page is an ordinary web page, not an Isolated Web App, so it has no
  Direct Sockets. Where a transport needs a TCP or UDP socket, a test
  server's WebSocket relay carries the same bytes, as the app's own
  end-to-end tests do (`tests/e2e/harness.ts`).
- **Servers**: everything on loopback, from the transports' own modules:
  Tailscale's `testcontrol`, its in-process DERP server with WebSocket
  support and a `tsnet` peer (as `tstest/integration/jswasmtest` does);
  an Xray server made from JSON with the same Xray-core; a `wireguard-go`
  peer with its netstack. Each peer runs a small SSH server (`x/crypto/ssh`)
  that answers `hc connect` with `ran: hc connect` and `bulk N` with N MiB.
- **Sizes**: `GOOS=js GOARCH=wasm go build -trimpath -ldflags='-s -w'`, as
  the app's `build:ssh` does, and `gzip -9`. "Adds to the app's wasm" is a
  copy of `go/wasm` with one more file that keeps the transport reachable,
  minus `go/wasm` built by the same Go. No `wasm-opt` pass.
- **Measured** numbers are from the dev machine (x86-64), not a Chromebook. Startup
  and throughput on the HP Chromebook are likely lower; that is an inference.

To repeat a run, from each module's folder:

```sh
./build.sh <out-dir>                         # sizes
go test ./e2e -v                             # native
CHROME_BIN=<chromium> go test ./e2e -v -wasm=<out-dir>/spike-*.wasm -wasmexec=<out-dir>/wasm_exec.js
```

For Tailscale, add `-idle=60s` to measure the idle cost. For Xray,
`build.sh` first runs `jsport/apply.sh jsport/build` (*Xray*, *What
fails*).

## Tailscale

### Build with the app's Go

At its current commit, `tailscale.com` (main, `5bab2a0052e0`, 2026-12-05,
`v1.107.0-pre`) declares `go 1.27.4`, and so does its latest release,
v1.106.4. With Go 1.26.11 the `go` command refuses it. Lowering the `go`
line in a copy does not help: its gVisor (`2c60c87d5cf0`) needs Go 1.27.3.

The last release whose `go` line Go 1.26.11 meets is **v1.102.4**
(`go 1.26.6`). Its `cmd/tsconnect` build tags still include `tailscale_go`,
which selects code for Tailscale's own Go fork
(`runtime.TailscaleCurrentP`). Without that tag it builds with stock Go
1.26.11. The current commit no longer lists `tailscale_go` and builds with
stock Go 1.27.4.

So the choice is the owner's: move `go/go.mod` to Go 1.27.4 and follow
Tailscale's main line, or stay on Go 1.26 with v1.102.4, which gets no
fixes. Moving is the better default: Tailscale moves its Go version about
every release.

### Size

Built with `cmd/tsconnect`'s own tags (`wasmbuild.Tags()`: it keeps `c2n`,
`dns`, `health`, `ipnbus`, `logtail` and `netstack`, and omits about 80
features, among them `udptransport`, `nattraversal`, `portmapper`, `ssh` and
`taildrop`):

| Build | Go | Raw | gzip -9 |
| :--- | :--- | ---: | ---: |
| `cmd/tsconnect/wasm` at `5bab2a0052e0` | 1.27.4 | 29,799,310 | 6,836,716 |
| `cmd/tsconnect/wasm` at v1.102.4 | 1.26.11 | 29,095,527 | 6,623,924 |
| The spike's wasm: `tsnode` and `go/sshlink` | 1.27.4 | 29,043,227 | 6,656,284 |
| `go/wasm` as is | 1.27.4 | 12,428,338 | 3,268,712 |
| `go/wasm` with `tsnode` | 1.27.4 | 32,224,052 | 7,393,151 |
| **Added** | | **+19,795,714** | **+4,124,439** |

`go/wasm` built with Go 1.26.11 is 11,416,117 bytes (3,007,161 gzip), so
the Go upgrade alone adds about 1 MB raw.

### What it needs from the page

The spike's `tsnode` package (`spike/networks/tailscale/tsnode`) follows
`cmd/tsconnect/wasm`'s `newIPN`: a userspace WireGuard engine, gVisor's
netstack (no TUN), an `ipnlocal` backend. It drops the LocalAPI server and
the log upload to `log.tailscale.com`, which `cmd/tsconnect` turns on.

- **Control**: Noise over a WebSocket to `<control URL>/ts2021`
  (`control/controlclient`, `controlhttp/client_js.go`), and one HTTP GET of
  `/key` through the browser's `fetch`. A WebSocket has no CORS check; the
  `fetch` does. In the test, control was the page's own origin. Whether
  `controlplane.tailscale.com` answers `/key` to an `isolated-app://`
  origin is **not checked** (it needs the real service). If it does not, the
  IWA can make that one request itself, Go's TLS over a Direct Sockets
  connection.
- **DERP**: `wss://` to the DERP servers in the map control sends. In
  `js/wasm`, `derphttp` always uses WebSocket.
- **No UDP**: the wasm build omits UDP to peers, so all peer traffic goes
  through DERP.
- **Login**: with an auth key, `ipnlocal` starts in `NeedsLogin` and the
  key is used by a login, as `tsnet` does it (`StartLoginInteractive`).
  Without a key, control offers a URL to sign in at; the spike stops at
  `NeedsLogin` instead.

### Node state

`ipnlocal` keeps its state through an `ipn.StateStore`: `ReadState` and
`WriteState` of byte values by key. `cmd/tsconnect` passes the page a
`stateStorage` with `getState` and `setState` of hex strings; the spike does
the same, over `localStorage`. After a login the store holds four keys:
`_machinekey` (written before any login), `_profiles`, `_current-profile`
and `profile-<id>` (the node key and prefs). These are secrets of the same
kind as the device key: in the app they belong in its IndexedDB store, not
in the app's home, and they are kept across updates.

### Handing `go/sshlink` a connection

`tsnode.Node.Dial(ctx, "100.x.y.z:22")` calls `tsdial.Dialer.UserDial`,
which goes through netstack and returns a `net.Conn`. `go/sshlink.Open`
takes it as it takes the Direct Sockets connection: no change to
`go/sshlink`. MagicDNS names resolve the same way.

### Run

`spike/networks/tailscale/e2e`, against `testcontrol` (which takes one
made-up auth key), the in-process DERP server over `wss://` with a
self-signed certificate (Chromium started with
`--ignore-certificate-errors`), and a `tsnet` peer with the SSH server on
its port 22:

| Case, in Chromium | Result |
| :--- | :--- |
| Empty storage, no auth key | `NeedsLogin`; only `_machinekey` written |
| Auth key | Running in 165 to 291 ms from the call; TCP to the peer at 205 to 386 ms; SSH login and `hc connect` done at 239 to 467 ms |
| Reload, no auth key, the kept `localStorage` | Running in 62 to 127 ms, the same address (`100.64.0.2`): the same node |
| 16 MiB down through SSH | 5.0 MB/s |
| Idle for 60 s, Running and one SSH connection open | Main thread 0.06% of a core; 0.02 WebSocket frames/s up, 0.15/s down |
| Memory | wasm linear memory 18 to 21.5 MB; Go heap 2 to 2.5 MB; 46 goroutines |
| Instantiate the 29 MB wasm | 93 to 163 ms |

`testcontrol` asks for the auth key on every registration, even from a node
key it knows; Tailscale's coordination server takes a known, unexpired node
key without one. For the reload case the test lifts the requirement, then
checks that the node comes back with its old address. The native case of
the same test passes too.

The idle numbers come from a test server, whose keepalive cadence may
differ from Tailscale's.

### Direct UDP later

For direct paths, `magicsock` would need, in this order:

1. A UDP socket that sends to many endpoints from one port (peers and STUN
   servers): Direct Sockets' `UDPSocket` in bound mode (`localAddress`,
   `localPort`; each message carries its `remoteAddress` and `remotePort`),
   in the IWA only. Connected mode, which WireGuard below uses, talks to one
   endpoint only.
2. A `nettype.PacketListener` over it, given to `magicsock` through
   `wgengine.Config.TestOnlyPacketListener` (named test-only) or a small
   patch.
3. A build without `ts_omit_udptransport` and `ts_omit_nattraversal`.
4. Removing `js` special cases: `magicsock` reports a made-up endpoint
   (`[fe80:123:456:789::1]:12345`) and port 12345 under `GOOS=js`; there are
   about 11 such branches in `magicsock`, `netcheck`, `derphttp` and
   `controlclient`. That is a change upstream would have to take, or a patch
   to carry.

## Xray

### What fails

Xray-core's latest module release, v1.260327.0 (Xray 26.3.27, 2026-03-27),
declares `go 1.26`. Its main branch (`919d0ae8eb54`) needs Go 1.27 and was
not built. For `js/wasm`, two packages fail, and everything that imports
them:

| Package | Error | Why |
| :--- | :--- | :--- |
| `xray-core/transport/internet` | `undefined: unix.Flock`, `syscall.RawSockaddrUnix` | `filelocker_other.go` is built for every system but Windows; the listener pads abstract Unix socket names to `RawSockaddrUnix.Path`'s length |
| `sagernet/sing` v0.5.1 `common/bufio` | `undefined: unix.Iovec`, `unix.SYS_WRITEV`, … | `vectorised_unix.go` (writev, sendmsg) is built for every system but Windows |

`transport/internet` is under every inbound and outbound, so without
patches no part of a VLESS client builds.

`spike/networks/xray/jsport/apply.sh` makes patched copies: the two files
skip `js`, two small files stand in for them there (no file locks; no
writev, which no `js` connection reaches), and the five uses of
`len(syscall.RawSockaddrUnix{}.Path)` become 108, its Linux value. Nothing
changes on other systems. With these, **all of `xray-core/...` builds for
`js/wasm`**. The patches are small enough to offer upstream as build tags.

### Size

| Build | Raw | gzip -9 |
| :--- | ---: | ---: |
| All of Xray (`xray-core/main`) | 62,207,777 | 12,375,808 |
| The spike's wasm: `xclient`, `minivless`, `go/sshlink` | 32,168,892 | 6,905,930 |
| `go/wasm` as is (Go 1.26.11) | 11,416,117 | 3,007,161 |
| `go/wasm` with `xclient` (Xray-core) | 35,500,784 | 7,669,133 |
| `go/wasm` with `minivless` (our own) | 13,778,078 | 3,507,413 |
| Probe: `minivless` alone | 7,694,843 | 2,080,099 |
| Probe: `minivless` over uTLS's Chrome hello | 9,070,107 | 2,454,801 |

So Xray-core's client adds 24.1 MB raw (4.7 MB gzip), and our own VLESS
client 2.4 MB raw (0.5 MB gzip), most of it Go's `crypto/tls` and the
WebSocket package. uTLS adds about 1.4 MB raw (0.37 MB gzip) more.

`xclient` imports only what a VLESS outbound needs, not `infra/conf` (the
JSON loader, which links every protocol). It is started from a `core.Config`
in protobuf, which the test builds from JSON natively; the app would build
that `core.Config` from a `vless://` link.

### A VLESS client of our own

`spike/networks/xray/minivless` is about 140 lines: plain VLESS
(`"encryption": "none"`) is a request header (version 0, the 16-byte user
ID, no addons, the TCP command, the target) before the first bytes, and a
response header (version, addons) before the first bytes back. It has no
crypto of its own: the carrier gives it.

- **Over TLS**: Go's `crypto/tls` over a TCP connection, which the app would
  open with Direct Sockets.
- **Over WebSocket**: the `coder/websocket` package, which in `js/wasm`
  uses the browser's own WebSocket. So it also works in the plain web app,
  with no Direct Sockets: the browser does the TLS of `wss://`.

What it leaves out: the XTLS Vision flow, mux, UDP, and REALITY.

### REALITY and uTLS in wasm

Both run in `js/wasm`. Xray-core's REALITY client is uTLS
(`refraction-networking/utls`, pure Go) and `x/crypto`, and it reached the
SSH server in Chromium, with and without the `xtls-rprx-vision` flow. A
REALITY client of our own would be uTLS plus a port of Xray's
`transport/internet/reality` client (an estimate: a few hundred lines),
about +0.9 MB gzip in all; REALITY's protocol changes with Xray's releases,
so it needs following.

### Run

`spike/networks/xray/e2e`, against an Xray server with four VLESS inbounds
(TCP with TLS and a self-signed certificate, WebSocket, REALITY borrowing
the handshake of a local TLS 1.3 site, and REALITY with Vision) and a
`freedom` outbound to the SSH server. In Chromium, Xray-core's TCP goes
through the WebSocket relay, set as Xray's system dialer
(`internet.UseAlternativeSystemDialer`), as Direct Sockets would be in the
IWA:

| Client, in Chromium | SSH done | 16 MiB down |
| :--- | ---: | ---: |
| Xray-core, TLS, certificate pinned (`pinnedPeerCertSha256`) | 24 to 26 ms | 20.6 to 21.5 MB/s |
| Xray-core, TLS with uTLS's Chrome hello | 16 to 25 ms | 19.8 to 21.4 MB/s |
| Xray-core, WebSocket | 17 to 23 ms | 33.5 to 35.5 MB/s |
| Xray-core, REALITY | 65 to 80 ms | 18.9 to 21.7 MB/s |
| Xray-core, REALITY with Vision | 31 ms | 21.9 MB/s |
| `minivless`, TLS | 55 to 60 ms | 24.0 to 28.9 MB/s |
| `minivless`, the browser's WebSocket | 7 to 10 ms | 31.2 to 34.0 MB/s |

wasm linear memory was 22 MB with every client loaded. Natively all pass
too, and an unknown user ID never reaches the SSH server. Xray-core's
`Dial` returns at once and connects with the first write, so its SSH time
includes the connection.

## WireGuard

### Build and size

`golang.zx2c4.com/wireguard` at its latest commit (`b3bc704ef0ee`,
2026-10-24, `go 1.23.1`): `device`, `conn`, `tun`, `tun/netstack` and `ipc`
all build for `js/wasm` with Go 1.26.11, unchanged. Its gVisor is its own
pin (`20250503`), older than Tailscale's.

| Build | Raw | gzip -9 |
| :--- | ---: | ---: |
| The spike's wasm: `wgnode`, `wsdgram`, `go/sshlink` | 13,389,096 | 3,257,256 |
| `go/wasm` as is | 11,416,117 | 3,007,161 |
| `go/wasm` with `wgnode` | 17,092,708 | 4,102,065 |
| **Added** | **+5,676,591** | **+1,094,904** |

### A UDP socket over Direct Sockets

`wgnode` (`spike/networks/wireguard/wgnode`) gives `wireguard-go` a
`conn.Bind` over one `Datagrams`: a socket connected to the peer's
endpoint, one message per datagram (`ReadPacket`, `WritePacket`, `Close`).
That is Direct Sockets' `UDPSocket` in connected mode
(`new UDPSocket({remoteAddress, remotePort})`, whose streams carry
`{data}` messages), in the IWA only. The app would need:

- A UDP carrier in `src/carrier/`, beside the TCP one: open, a message per
  datagram each way, close.
- A Go side like `jsConn`, but keeping message boundaries.
- A bind that reopens its socket in `Open` (the device rebinds on
  `Down`/`Up`); the spike's does not.

Roaming, a second endpoint and batching are not needed for one peer.

### Run

`spike/networks/wireguard/e2e`, against a `wireguard-go` peer with its own
netstack and the SSH server on its tunnel address (`10.9.0.1:22`):

| Case | Result |
| :--- | :--- |
| Native, real UDP | SSH done in 6 ms; 16 MiB at 96 MB/s |
| Native, datagrams over the WebSocket relay | SSH done in 3 ms; 72 MB/s |
| Chromium, datagrams over the WebSocket relay | Handshake and TCP in 47 ms; SSH done at 93 ms; 4.7 MB/s; wasm memory 14.5 MB |

## How each plugs into the app

Today `app/` opens a TCP carrier (`src/carrier/`) and hands its two
callbacks to Go, which wraps them in `jsConn` (`go/wasm/jsconn.go`) for
`sshlink.Open`. With a built-in transport, the target's `~/.ssh/config`
resolves to a `ProxyCommand` that names it, and Go makes the `net.Conn`
itself:

| Transport | `ProxyCommand` (a proposal) | Go dials with | Needs from the page |
| :--- | :--- | :--- | :--- |
| Tailscale | `tailscale nc %h %p`, the same line that works on a laptop with Tailscale's CLI | `tsnode.Dial` | Nothing new: Go's WebSocket and `fetch` are the browser's |
| Xray | `xray nc <name> %h %p` (the app's own; `<name>` picks a profile in the app's storage) | `minivless` or Xray-core over a TCP carrier Go asks the page for; WebSocket by Go alone | The existing Direct Sockets carrier, opened from Go |
| WireGuard | `wg nc <tunnel> %h %p` (the app's own) | `wgnode.Dial` | A new UDP carrier |

In steps:

1. `app/ssh-config.ts` stops ignoring `ProxyCommand`: it accepts these
   forms only, and anything else stays an error to show, under the one
   deviation PLAN.md describes.
2. `herdrSsh.open` takes a `transport` (kind, name, target) in place of
   `write` and `close`, dials through it, and runs `sshlink.Open` as now.
   The in-app core and the mods see only a machine.
3. The shell gets `tailscale up|status|logout`, `xray` and `wg` (PLAN.md,
   *This computer, terminal only*, 2), which write the secrets to the app's
   storage, never to `~/.ssh/config`.

## Power and memory

- **Idle**: a Tailscale node at Running with an SSH connection open cost
  0.06% of a core on the main thread, against 0.4 to 0.5% for an idle
  terminal ([power.md](power.md)). VLESS sends nothing of its own when idle
  (inference: TCP keepalive only); WireGuard sends a keepalive every 25 s
  when `PersistentKeepalive` is set.
- **Hidden window**: releasing a Tailscale node is `Node.Close`; bringing
  it back from kept state took 62 to 127 ms to Running on loopback, plus
  control's round trips in real use. The app's rule of letting connections
  go when hidden ([power.md](power.md)) fits as is.
- **One thread**: Go's WebAssembly runs every goroutine on the page's one
  thread, beside the SSH layer and the shell. At the bulk rates above the
  thread is busy; at a terminal's 10 KB/s, Tailscale's and WireGuard's
  5 MB/s means about 0.2% of that thread (an inference from the measured
  rate). If both bulk runs were bound by that thread, as they look,
  packet transports (netstack) cost four to seven times more CPU per byte
  than VLESS's stream (an inference).
- **Pure-Go ciphers in wasm** (`spike/networks/xray/bench`, in Chromium on
  the dev machine): AES-128-GCM 61 MB/s (5,200 natively), ChaCha20-Poly1305
  245 MB/s (2,100 natively), X25519 about 1,700 operations/s (11,000
  natively). WireGuard and Tailscale use ChaCha20-Poly1305. Go's own TLS
  prefers ChaCha20 where it has no AES hardware, as in wasm; uTLS's Chrome
  hello offers AES-GCM first, so REALITY may cost more per byte
  (inference).
- **Memory**: wasm linear memory 14.5 MB (WireGuard), 18 to 21.5 MB
  (Tailscale), 22 MB (Xray, all clients); the Go heap stayed under 4 MB.
- **Download**: the app's wasm grows by 4.1 MB gzip (Tailscale), 4.7 MB or
  0.5 MB (Xray-core or our own VLESS) and 1.1 MB (WireGuard). The signed
  bundle holds the raw sizes. A 29 MB wasm instantiated in 93 to 163 ms on
  the dev machine; on a Chromebook expect longer.

## What the owner provides

| Transport | The owner provides |
| :--- | :--- |
| Tailscale | A tag for the app's device and its owner in the tailnet policy; a grant from that tag to the target machines' port 22; an auth key for the tag, pre-approved and not ephemeral (the node's state is kept); optionally `from=` with the device's tailnet address in each machine's `authorized_keys`. A control URL only for a server other than Tailscale's (Headscale). |
| Xray | The server's address and port, the user ID, the transport (TCP, or WebSocket with its path and host), the security (TLS with its server name and either a public CA or a pinned certificate SHA-256; or REALITY with its public key, short ID, server name and fingerprint) and the flow (none or `xtls-rprx-vision`). A `vless://` link carries all of these. |
| WireGuard | The tunnel address, the peer's public key, its endpoint, `AllowedIPs`, a keepalive and optionally a preshared key; the app's private key (the app can make it and show the public key for the peer's config). A wg-quick file carries all of these. |

## Suggested first steps

1. **Tailscale**: the owner chooses the Go version (Go 1.27.4 for
   Tailscale's main line, recommended, or v1.102.4 on Go 1.26). Then move
   `tsnode` into `go/`, keep its state in the app's IndexedDB store, add the
   `transport` option to `herdrSsh.open` and `ProxyCommand tailscale nc %h
   %p` to `app/ssh-config.ts`, and test once against the real control
   server with the owner's tag and auth key: that is the first check of the
   `/key` request's CORS.
2. **Xray**: `minivless` over the browser's WebSocket first (it works in the
   plain web app too, for 0.5 MB gzip), then over TLS on Direct Sockets.
   REALITY after that, either with Xray-core and the four patches (offered
   upstream first) or with a REALITY client of our own on uTLS.
3. **WireGuard**: the UDP carrier (`UDPSocket` in connected mode) and its Go
   side; `wgnode` works as it is.

## Built and run, and inferred

Built and run: every size in the tables; every Chromium and native case,
including the Tailscale login, its kept state across a reload and its idle
cost; the four Xray-core security modes and our two VLESS carriers; the
WireGuard tunnel; the cipher numbers.

Not run: anything against a real tailnet, VPN server or Tailscale's
control server (and so the `/key` CORS question); anything in an installed
IWA with Direct Sockets (TCP and UDP went through WebSocket relays);
anything on a Chromebook; Xray-core's main branch; `wasm-opt`. Inferred:
the idle cost of VLESS and WireGuard, the per-terminal CPU, REALITY's
cipher choice, and the size of a REALITY client of our own.

## Where the experiments are

| Folder | What |
| :--- | :--- |
| `spike/networks/tailscale` (removed; in git at 0ffeafa) | Go 1.27.4 module on `tailscale.com` `5bab2a0052e0`: `tsnode`, the page side (`wasm`), the e2e tests, `build.sh`, and `tags` (prints `cmd/tsconnect`'s tags) |
| `spike/networks/tailscale-go126` (removed; in git at 0ffeafa) | Go 1.26.11 module on v1.102.4: builds `cmd/tsconnect/wasm` without `tailscale_go` |
| `spike/networks/xray` | `xclient` (Xray-core), `minivless`, `bench`, the page side, the e2e tests, size probes, `build.sh`, and `jsport/` (the `js` patches; `jsport/build/` is made by `apply.sh` and not committed) |
| `spike/networks/wireguard` | `wgnode`, `wsdgram` (the stand-in for Direct Sockets UDP), the page side, the e2e tests, `build.sh` |

## After the spike

Tailscale went in on 2026-12-06 (docs/herdr-parity.md, *Tailscale*), with
Tailscale v1.106.4 on Go 1.27.4. Two things the spike's page did not show,
since it was served over plain HTTP outside the IWA's policy:

- Over TLS, the WebAssembly build's Noise WebSocket goes to the control
  host on port 443 whatever the URL's port (`controlhttp/client_js.go`), and
  netcheck's DERP probe likewise (`https://<host>/derp/probe`). Tailscale's
  own servers are on 443; a self-hosted server elsewhere would need it too.
  `tests/e2e/tailnet.ts` runs its coordination server over plain HTTP on
  loopback, and allows that origin in the page's policy for that test only.
- Calling `LocalBackend.Shutdown` from a JavaScript callback deadlocks the
  page: it waits on goroutines that need the event loop. The app releases
  the node from a goroutine.


WireGuard went in on 2026-12-07 (docs/herdr-parity.md, *WireGuard*), with
`wireguard-go` at b3bc704ef0ee, as `go/wgquick`. As with Tailscale, no
`ProxyCommand`: the app routes by each tunnel's `AllowedIPs`, as wg-quick
does on a laptop, in place of the `wg nc` proposed above. What changed
from the spike's `wgnode`:

- The bind has a socket per peer's endpoint, each connected (Direct
  Sockets' `UDPSocket` with `remoteAddress` and `remotePort`), opened on
  the first datagram to it, so it opens again after the device's `Down`
  and `Up` (the window hidden for long, then shown).
- With Tailscale in the same build, Go's module selection takes
  Tailscale's gVisor (20261117) over wireguard-go's own (20250503);
  wireguard-go's netstack builds and passes its tests with it.
- The test build's relay carries datagrams too (`&udp=1`), so
  `tests/e2e/wireguard.ts` runs in Chromium with no Direct Sockets.
