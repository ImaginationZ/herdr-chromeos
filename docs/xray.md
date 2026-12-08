# Xray

The network component `xray` (Go build tag `herdr_xray`) is upstream
Xray-core, v26.11.9, built into the app's `herdr-ssh.wasm`. It is in the
owner's variant and in builds made with `--with=xray`; no public variant has
it, and the base and Tailscale builds link none of it
(`scripts/variants.mjs`, `scripts/upstream-check.mjs`). PLAN.md has the
decision, *After M5: networks and personal mods*, step 2.

Xray runs one config, an ordinary Xray JSON config, as `xray run -c` would
on a laptop. Its outbounds reach the internet through the app's Direct
Sockets, and its inbounds are proxies on `127.0.0.1`, used in two ways:

- **By the app's SSH**: a `Host` in `~/.ssh/config` whose `ProxyCommand` is
  `nc` to one of those proxies reaches its machine through Xray.
- **By ChromeOS** as its system proxy: each inbound also listens on a real
  port of `127.0.0.1` while the app's window is open.

## Commands

This computer's shell has `xray`:

| Command | What it does |
| --- | --- |
| `xray up [-c FILE]` | Starts Xray from FILE (default `~/.config/xray/config.json`) and prints its inbounds. The app starts it again from the same file each time the app starts, until `xray down`. |
| `xray down` | Stops it; it no longer starts with the app. |
| `xray status` | Whether it runs, since when, from which file, and its inbounds. Exits 3 when it does not run. |
| `xray log [-n N] [-f]` | Its last N log lines (default 50); `-f` follows until Ctrl-C. |
| `xray test -c FILE` | Checks a config without starting it. |
| `xray run -c FILE` | Runs Xray in this terminal until Ctrl-C, its log shown; not kept. |
| `xray version` | Xray's version lines, as `xray version` prints them. |

The app's Settings > Network has an Xray group over the same service
(docs/herdr-parity.md, *Settings > Network*): whether it runs and from which
file, each inbound with what ChromeOS's proxy setting takes for it, Start
(`xray up`) and Stop (`xray down`), the last log lines with user IDs and
emails hidden, and Import config.json, which writes a picked file to
`~/.config/xray/config.json` after `xray test`'s check and a confirm.

The config is a file of the app's home, so `edit ~/.config/xray/config.json`
writes it and an export carries it (docs/ssh-home.md). What `xray up` keeps
is only the file's path, in IndexedDB (store `keys`, key `xray`). The user
ID and keys stay in the file, as on a laptop.

## Inbounds

The app listens on loopback only:

- An inbound with `"listen": "127.0.0.1"` listens there.
- An inbound with no `listen`, or with `0.0.0.0`, `::`, `::1` or
  `localhost`, listens on `127.0.0.1` instead, with a warning.
- Any other address is an error: `xray up` and `xray test` refuse the
  config.
- A port range listens in the app only, with a warning: ChromeOS gets no
  port for it.

`xray status` shows each inbound and whether ChromeOS can reach it:

```
INBOUND   PROTOCOL   LISTENS ON        FOR CHROMEOS
socks     socks      127.0.0.1:10808   listening
http      http       127.0.0.1:10809   listening
```

`no: <reason>` in the last column means the port is taken on ChromeOS, or
the app does not run as an installed Isolated Web App (a plain web app has
no `TCPServerSocket`). The app's own SSH reaches the inbound either way.

## The app's SSH through Xray

`~/.ssh/config` takes one `ProxyCommand` form, `nc` to a SOCKS5 or HTTP
CONNECT proxy on loopback, as OpenBSD's `nc` takes it:

```
Host work
  HostName 10.0.0.5
  User me
  ProxyCommand nc -X 5 -x 127.0.0.1:10808 %h %p
```

`-X connect` names an HTTP CONNECT proxy. `-x` takes `127.0.0.1` or
`localhost`, with a port or without (1080 for SOCKS5, 3128 for HTTP). The
app runs no program: its SSH dials that proxy itself, inside the app, so
the target's name is resolved at Xray's far end, as `nc -X 5` does.
`ProxyCommand none` and `ProxyCommand tailscale nc %h %p` are read as no
`ProxyCommand`. Any other `ProxyCommand` is an error that names the form
above
(docs/herdr-parity.md, *Xray*). With Xray down, a connection fails with
`ssh: connect to host … through ProxyCommand's socks5 proxy at
127.0.0.1:10808: …`.

`hc machine add work`, Add machine's host list and `ssh work` all go
through the same `Host`.

## ChromeOS's proxy

To send ChromeOS's own traffic (Chrome's tabs, and the Android apps that
follow the system proxy) through the app's Xray:

1. Run `xray up` with a config that has a SOCKS or HTTP inbound on
   `127.0.0.1`, and check that `xray status` shows it `listening`.
1. Open ChromeOS's **Settings > Network**, then the network you use (Wi-Fi or
   Ethernet), then **Proxy**.
1. Set **Connection type** to **Manual proxy configuration**.
1. Enter the inbound: for an HTTP inbound, `127.0.0.1` and its port under
   **HTTP proxy**, with **Use the same proxy for all protocols** on; for a
   SOCKS inbound, `127.0.0.1` and its port under **SOCKS host** (Xray's
   SOCKS inbound takes SOCKS 4, 4a and 5).
1. Click **Save**.

The setting is per network: set it again on another Wi-Fi network.

ChromeOS's proxy works **only while the app's window is open**: the ports
are the window's `TCPServerSocket`s, so closing the window, or the app
ending, closes them, and ChromeOS's traffic then fails until the window is
open again. Turn the setting off (**Direct Internet connection**) when the
app is not running. A hidden window keeps them: when the window has been
hidden for a while, the app lets go of its machines' connections (and its
tailnet device), but never of Xray, its listeners or its connections
(docs/power.md). A reload or an update starts Xray again from the kept
file, with the same ports, a moment after the window opens.

The Linux development environment has its own network and its own
`127.0.0.1`; it does not see these ports.

## What it leaves out

- **UDP**: Xray's outbounds reach the internet over TCP only, through
  Direct Sockets' `TCPSocket`. UDP to the server (QUIC, KCP, Hysteria,
  WireGuard outbounds, and SOCKS UDP ASSOCIATE through the inbound) fails
  with `this app has no UDP for Xray yet`. Direct Sockets' `UDPSocket`
  could carry it later.
- **Geo files**: `geoip:` and `geosite:` routing rules need `geoip.dat` and
  `geosite.dat`, which Xray reads from its own folder; the app has none, so
  a config with them fails to start. Use domain and IP rules written out.
- **Files by path**: a TLS certificate or key given by `certificateFile` or
  `keyFile` is read from the system, not the app's home, so it fails; give
  it inline (`certificate`, `key`) or, for a client, pin the server with
  `pinnedPeerCertSha256`.
- **The system's features**: TUN, transparent proxy (`followRedirect`),
  and `sockopt` marks and interface binding have no system to act on in
  the app. Inbounds listen on loopback only (*Inbounds*).

## How it fits together

- `third_party/xray-core` (git-ignored) is upstream Xray-core at commit
  676eaf66f8f0 with this repository's two patches
  (`patches/xray-core/`), each needed only for `js/wasm`: no file locks,
  and the Unix socket path length as a constant in place of `syscall`'s
  type. `scripts/patched-modules.mjs` makes it from the module that `go.sum`
  vouches for, and every build and test path runs it first; it skips the
  work when a stamp of the version and the patches' hashes matches.
  `scripts/upstream-check.mjs` checks the copy file by file against
  upstream plus the patches.
- `go/xray` runs Xray-core: its system dialer is the app's carrier
  (`internet.UseAlternativeSystemDialer`), so Xray's outbound TCP is a
  Direct Sockets `TCPSocket`, never the browser's `fetch` or WebSocket. Its
  inbounds listen on Go's in-process network; the page accepts each
  ChromeOS connection on a `TCPServerSocket` on the same port and joins it
  to the inbound (`go/wasm/xray.go`, `src/carrier/direct-sockets.ts`
  `listenLoopback`).
- `go/proxydial` is the SOCKS5 and HTTP CONNECT client of the `ProxyCommand`
  form, in every build; without Xray, nothing listens on its loopback.
- The manifest already has the Direct Sockets permissions (`direct-sockets`,
  `direct-sockets-private`, `loopback-network`, `local-network`); the IWA's
  policy needs no change, as Direct Sockets is not under `connect-src`.
  An Xray server on a private or loopback address needs Chrome's local
  network access, the same permission the app's SSH to such a machine
  needs (the test grants it).
- `tests/e2e/xray.ts` checks it in Chromium, as an installed dev-mode IWA,
  against `go/cmd/testxray` (VLESS over REALITY in front of the test's
  sshd): `xray up`, a client outside the app through both inbounds, `hc
  machine add` through the `ProxyCommand`, the window hidden and released,
  a reload, and `xray down`.
