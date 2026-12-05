# Spike: herdr-core and OpenSSH in Wasmer

This spike answers the questions in PLAN.md, *Spike: herdr-core and OpenSSH
in Wasmer*, hands-on, plus three the owner added the same day: what Wasmer
costs while idle (question 4), whether Go programs run on WASIX (question
5), and which claims of [study-wasm-shells.md](study-wasm-shells.md) hold.

Run on 2026-12-05 in `devbox`. Trial software ran only in rootless Podman
containers or as page code in Playwright's Chromium (fleet `AGENTS.md`,
rule 11). Nothing was installed on the host, and the repository's code is
unchanged. Scratch work, scripts and logs are in
`/tmp/claude-1000/s/811080922867/scratchpad/wasmer/`. That folder does not
survive a reboot.

## Answers

| Question | Answer | Evidence |
| :--- | :--- | :--- |
| 1. A WASIX ssh client reaches an sshd with no relay | **Yes** for TCP, through the SDK's own socket bridge, with no SDK file changed. **No UDP.** | WASIX OpenSSH in Chromium ran `hc connect` on testsshd and read hc's `hello` (hc 0.1.23). It used no WISP and no relay of Wasmer's (*Network*). |
| 2a. bash runs interactively with a tty | **Yes** | `bash -i` on the SDK's terminal: prompt, `tty` is `/dev/tty`, `[ -t 0 ]` holds, and resizing sets `COLUMNS` and `LINES`. |
| 2b. A program opens a pty pair for a child shell | **No** | `posix_openpt`, `grantpt`, `unlockpt`, `ptsname`, `openpty` and `forkpty` are not in WASIX libc (link errors). `/dev/ptmx` does not exist. `setsid` and the `TIOCGWINSZ` ioctl fail with `EINVAL`. |
| 2c. A program spawns child WASIX processes | **Yes** for spawn; **no** for a plain `fork()` from Rust | `std::process::Command` spawned bash, `ls` and itself, and bash ran subshells, a background job and command substitution. The probe's `fork()` silently ended the process, in the CLI and in Chromium. |
| 2d. herdr-core builds for WASIX | **No** | Four crates fail (*herdr-core*). Behind them, hc's terminal layer needs `openpty`, `fork`, `setsid` and `TIOCSCTTY`, which WASIX lacks (2b). |
| 3. The home mirrored to IndexedDB, surviving a reload with nothing half written | **Yes**, through the SDK's experimental host mount | A JS directory of about 115 lines answered the mount and committed each closed file in one IndexedDB transaction. hc-like state and `~/.ssh` survived a reload. A reload in the middle of a write kept the last whole version of the file. |
| 4. Idle power | **Close to nothing** | An idle SDK, an idle bash or an idle ssh session costs 0.07 to 0.17% of one core for all of Chromium, against 1.4% for the app's test build at its idle shell (*Power*). |
| 5. Go on WASIX | **Yes**, TCP; **no UDP** in the browser | `wasix-org/go` 1.25.5 (`GOOS=wasip1`) built a TCP client that read testsshd's banner under the Wasmer CLI and in Chromium. In Chromium, a UDP dial and Go's own DNS over UDP returned `Not supported`. |

The hard blocker is 2b: WASIX has no pseudo-terminals, so herdr-core cannot
run its terminals there without new runtime support. Questions 1, 3 and 4
hold. Per PLAN.md ("Only if 1 and 2 hold"), the path as planned, with
upstream hc in the page, does not hold today. OpenSSH in the page, with a
real `~/.ssh` and an idle cost near zero, does.

## Method

- **Images**: Debian 13 by digest
  (`docker.io/library/debian@sha256:8aa5a7bf…44a0`) with `curl`,
  `nodejs`, `npm`, `git`, `python3` and `xz-utils` pinned by version, for
  downloads and the Wasmer CLI. For Rust and Go, the official
  `rust:1.91-slim-trixie` image by digest
  (`sha256:eebf495b…fd04`) with `clang-19`, `lld-19`, `cmake` and `make`
  pinned by version.
- **Downloads**, each in a separate step with the network, into a mounted
  folder, each checked against its vendor's SHA-256:
  - Wasmer CLI 7.5.0 (2026-10-01; 7.6.0 was a day old).
  - `@wasmer/sdk` 0.19.1 (npm integrity) and its source
    (`wasmerio/wasmer-sdk`, tag `wasmer-sdk-js-v0.19.1`, `0ba1ead`).
  - WASIX packages from Wasmer's CDN, whose file names are their SHA-256:
    `wasmer/bash` 1.0.25, `wasmer/coreutils` 1.0.27, `icedcoffee/openssh`
    9.9.2 and `icedcoffee/dropbear` 2025.89.3.
  - The WASIX Rust toolchain `wasix-org/rust` v2026-09-18.1+rust-1.97,
    `cargo-wasix` 0.1.28, the `wasix-libc` sysroot v2026-10-02.1 and
    `wasix-org/go` go1.25.5-6-wasix.
  - herdr-core's crates (`cargo fetch --locked`).
- **Runs**: with `--network=none` and `--pid=host`. The host's files were
  mounted read-only, except one output folder; no keys or credentials.
  testsshd ran beside the client inside the container on loopback, with
  devbox's hc mounted read-only.
- **Browser**: Playwright 1.65.1's Chromium on the host loaded a scratch
  page and the SDK from a local server (Bun), with COOP `same-origin` and
  COEP `require-corp`. Every request to another origin was refused, so
  nothing reached Wasmer's registry. The server's WebSocket relay to
  127.0.0.1 is the same stand-in for Direct Sockets as
  `tests/e2e/harness.ts`. testsshd ran on the host, as in this project's
  end-to-end tests.
- **Cleanup**: the spike's images (`localhost/wasmer-spike-tools:1`,
  `localhost/wasmer-spike-rust:1`, its intermediate layer and
  `docker.io/library/rust:1.91-slim-trixie`) were removed with
  `podman rmi`, then `podman image prune -f`. No containers remain; each
  ran with `--rm`. The Debian image was already on devbox and stays. So do
  the other images there (`herdr-chromeos-reference`, `herdr-ref`,
  `herdr-ref-stage1`).

## Network

**The hook.** `@wasmer/sdk` 0.19.1 sends every WASIX socket call from its
workers to one JavaScript object on the page's main thread, by bridge id:
`__wasmerHandleNetworkRpc`, then `bridge[method](...args)`
(`dist/wisp-network.js`). The methods are `resolve`, `connectTcp`,
`socketRead`, `socketWrite`, `socketFlush`, `socketClose`,
`socketReadable`, `socketWritable`, `socketSetNoDelay`,
`socketSetKeepAlive`, `socketRefresh` and `setWakeCallback`. They are all
synchronous except `resolve` and `connectTcp`. `listenTcp` and its
companions exist for Node only. The method set has no UDP at all, in any
mode.

The browser's only bridge is `WispNetworkBridge`, created for
`network: { mode: "wisp" }`. Its class is exported and its methods are
ordinary prototype methods. So the page replaces them before the first
sandbox starts, and no SDK file changes. The spike's `host-sockets.js`
(about 120 lines) does that. It backs each socket with an object of Direct
Sockets' `TCPSocket` shape: `new TCPSocket(host, port, { noDelay })`, then
`opened` gives `{ readable, writable }`. It is the same call that
`src/carrier/direct-sockets.ts` makes. In the IWA, `globalThis.TCPSocket`
stands in that place; here, a stand-in over the WebSocket relay does.

- **DNS**: `resolve(host)` must return addresses. Direct Sockets resolves
  names itself, so the bridge hands the guest a stand-in address from
  `100.64.0.0/10` and maps it back to the name in `connectTcp`, as Wasmer's
  WISP bridge does. `connectTcp` must answer with the address the guest
  asked for: the guest parses `peer` as a socket address, and a host name
  there fails with `I/O error`.
- **Loopback**: `127.0.0.1`, `::1` and `localhost` never reach the bridge.
  They are the SDK's virtual localhost between sandboxes, and a missing
  listener fails as `Connection refused`. So the app's own machines go by
  name or by a non-loopback address.
- **Result**: in Chromium, OpenSSH 9.9p2 connected, checked the host key,
  authenticated with an ordinary Ed25519 key file, ran `hc connect` and
  read hc's `hello`. That took 0.73 s from a fresh page, including loading
  the 23 MB package. One socket went through the hook; the WISP library
  was replaced by a stub that throws if anything constructs it, and
  nothing did.
- **Wasmer CLI**: the same package, under Wasmer 7.5.0 with `--net`, also
  reached testsshd. It needed an `/etc/passwd` entry ("No user exists for
  uid 0" without one). In the SDK, `files` accepts only paths under
  `/workspace`, so `/etc/passwd` came from a package made with
  `packages.create`, which needs at least one command: a module of 36
  bytes that does nothing.
- **Direct Sockets in the IWA**: not run here; a full IWA install is not
  possible in devbox. What the stand-in shows is that the bridge needs only
  `TCPSocket`'s promise and streams, which Direct Sockets provides. The
  bridge runs on the main thread, where the app's carrier already opens
  `TCPSocket`.
- **UDP**: Wasmer's bridge has no UDP methods. In Chromium, a WASIX UDP
  socket's `connect` returns `Not supported`. Direct Sockets' `UDPSocket`
  could back it only if Wasmer adds UDP to the bridge (a change in its Rust
  binding, not something the page can add).
- **Cross-origin isolation**: required. Without COOP and COEP the SDK has
  no `SharedArrayBuffer`. The IWA is cross-origin isolated already.

### Under the IWA's policy

With `IWA_CSP` from `scripts/csp-check.mjs` and `app/trusted-types.js`
loaded first, the SDK failed in its worker:

```text
EvalError: Evaluating a string as JavaScript violates the following Content
Security Policy directive because 'unsafe-eval' is not an allowed source of
script: script-src 'self' 'wasm-unsafe-eval'
    at new Function (<anonymous>)
    at __wbg_new_with_args_200d82645b6544eb (pkg/wasmer_sdk_js.js:2041)
```

The only function the SDK builds is a fixed one:
`new Function("f", "return f(Array.prototype.slice.call(arguments, 1))")`.
Replacing that one line in `pkg/wasmer_sdk_js.js` with the same function
written out was enough: ssh, bash and the Go client then ran with no CSP
violation and no Trusted Types refusal. The other two risks in the study
did not occur. The `eval` in the Node-API snippet runs only for Node-API
packages. The `blob:` worker is a fallback for browsers without
`Atomics.waitAsync`, which Chromium has. The SDK's workers load from the
page's own origin, which `app/trusted-types.js` already allows.

In a build, a bundler resolves the SDK's one bare import
(`@mercuryworkshop/wisp-js/client`). The app can map it to a stub, since
its sockets do not use WISP. The spike's CSP page did that by rewriting the
import, because the IWA's policy forbids an inline import map.

## pty and processes

A probe in Rust, built with the WASIX toolchain, reported this, the same in
the Wasmer CLI and in Chromium:

| Call | Result |
| :--- | :--- |
| `isatty(0)`, `isatty(1)` | 1, 1 on a terminal |
| `ioctl(0, TIOCGWINSZ)` | -1, `EINVAL` (WASIX has `tty_get` instead) |
| `open("/dev/ptmx")`, `/dev/pts/0` | -1, `EINVAL` (in Chromium, `/dev` lists `null`, `shm`, `stderr`, `stdin`, `stdout`, `tty`, `urandom`, `zero`) |
| `posix_openpt`, `grantpt`, `unlockpt`, `ptsname`, `openpty` | Not in WASIX libc: undefined symbols at link time, in the toolchain's own libc and in the v2026-10-02.1 sysroot |
| `setsid()` | -1, `EINVAL` |
| `fork()` | Missing from the toolchain's libc; `_fork_internal(1)` from the newer sysroot links, but the process then ends silently, with no output from parent or child |
| `std::thread::spawn` | Works |
| `std::process::Command` (`bash`, `/bin/bash`, `ls`, itself) | Works in Chromium; in the CLI, only commands of packages given with `--use` |

bash 1.0.25, with coreutils 1.0.27, ran `bash -i` on the SDK's
process-tree terminal (`spawn({ terminal: { columns, rows } })`). The first
prompt came 0.33 to 0.6 s after the page started. Subshells, `$(…)`, a
background job with `wait`, pipelines and `resizeTerminal` all worked.
The SDK attaches one terminal to a whole process tree, so a child shell
shares its parent's terminal. A program cannot give each child a terminal
of its own.

### herdr-core

herdr-core `0b968a2f4218` (hc 0.1.23), copied out of the read-only clone,
built with WASIX's `rustc` 1.97 and Cargo 1.91 for `wasm32-wasmer-wasi`:
`cargo build --offline --locked --release --keep-going -p herdr-core`. C
code built with `clang-19` against the WASIX sysroot. 292 crates
compiled, among them `aws-lc-sys`, `aws-lc-rs`, `ring`, `rustls`,
`socket2`, `mio`, `libc` and `noq-udp`. These failed:

| Crate | Error |
| :--- | :--- |
| `tokio` 1.54.1 | `Only features sync,macros,io-util,rt,time are supported on wasm.` hc asks for `net`, `process`, `signal` and `rt-multi-thread`. WASIX has its own tokio fork (`1.47.0+wasix.1`), older than hc's lock. |
| `getrandom` 0.4.3 | `Unknown version of WASI (only previews 1, 2 and 3 are supported)` |
| `netdev` 0.47.0 (from iroh's `netwatch`) | 41 errors: `IFF_UP`, `IFF_LOOPBACK` and other interface flags are not defined for this target |
| `ghostty-vt` (hc's own crate) | Its build script needs Zig 0.16 and the Ghostty submodule (`vendor/ghostty` at `1e5cdb8`), which the read-only clone does not have checked out. libghostty-vt would then have to build for WASIX too. |

herdr-core's own code never compiled, because everything above it
depends on tokio. Even with forks of these crates, its terminal layer
calls what 2b found missing: `openpty`
(`crates/herdr-core/src/platform/unix.rs:856`), `fork` (`:589`), `setsid`
and `TIOCSCTTY` (`:879`). iroh's relay and QUIC also need UDP, which the
browser bridge lacks.

## The home

The SDK's sandbox file system is in memory: `files` and the `fs` methods
reach only `/workspace`, and nothing tells the page when the guest writes.
So a copy on each write needs the experimental host mount. The Rust
binding has `mountHost(path, mountId, readOnly)` and
`storageHost(mountId)`, which the TypeScript API does not expose. The guest's
worker posts each file system call (`stat`, `readDir`, `open`, `read`,
`write`, `setLen`, `flush`, `close`, `mkdir`, `remove`, `rename`, `sync`,
`setTimes`, `fileStat`, `setFileTimes`;
`js/bindgen/src/host_filesystem.rs`) and blocks in `Atomics.wait` until the
page answers. The answer may come later, so the page can wait for
IndexedDB first.

The spike exposed it with two lines in `dist/index.js` (`hostMounts` in
`sandboxes.create`). It caught the requests by wrapping `Worker` before
the SDK started. `home-fs.js` answered them from memory, mirrored to
IndexedDB:

- Each entry is one IndexedDB record (path to kind, bytes and time).
- `close`, `flush`, `sync`, `mkdir`, `remove`, `rename` and `setLen` commit
  every changed entry in one transaction. The guest's call returns only
  when the transaction completes, so a closed file is stored.
- A file still open for writing waits for its own close and is left out
  of other files' commits. The stored copy of a file is always as of a
  close.

Results in Chromium, with a page reload between steps:

| Step | Result |
| :--- | :--- |
| Write `~/.ssh/config`, a 300 KB file, and `state.json` written through a temporary file and `mv` | 15 commits, 240 calls, 0.39 s |
| Reload, then `md5sum -c` | All three match; `ls -la` shows the tree |
| Write a file in the background in a loop (2 MB per pass), and reload mid-write | — |
| After the reload | The loop's file has 2,000,000 bytes, a whole earlier pass. A file moved into place with `mv` before the reload is whole and matches its checksum. |

The first version committed every changed file on any `close`. It stored
the loop's file at 0 bytes, truncated but not yet rewritten. Leaving open
files out fixed that.

Limits:

- Every file shows as `rwxrwxrwx`, owned by "somebody": the protocol has
  no modes. OpenSSH accepted its key from `/workspace`, which shows the
  same modes; a key in the mounted home was not tried. Coreutils 1.0.27
  has no `chmod`.
- The whole home is in memory as well as in IndexedDB. That suits
  `~/.ssh` and hc's state, not a large home.
- `remove` with `recursive` is unsupported by the binding (`rm -r`
  removes entries one by one).
- The mount is experimental ("used by the iOS prototype"), may change
  between releases, and is not in the TypeScript API.

## Power

Measured as `tests/e2e/power.ts` measures: Playwright's Chromium without a
GPU, a visible 1280x800 page, 5 s to settle, then 30 s. CPU and context
switches come from `/proc` for each renderer thread (main thread, the
SDK's workers, and the renderer's other threads); "All Chromium" adds the
browser and GPU processes. Context switches stand for wakeups. The main
thread's task time from CDP is the figure `power.ts` reports. Script:
`scripts/drive-power.mjs` in the scratch folder.

| Case | Ready after | Main thread CPU | Workers CPU | Main thread wakeups | Worker wakeups | All Chromium CPU | Renderer memory (RSS) | SSH traffic |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| (a) The app's test build, one machine (testsshd), one idle space shell | 16 s (Add machine and a space) | 0.7% (CDP 0.61%) | — | 16/s | — | 1.4% | 182 MB | 0.17 KB/s down, 0.04 KB/s up |
| (d) SDK loaded, nothing run | 0.12 s (SDK init 38 ms) | 0.03% | none (no workers) | 0.5/s | — | 0.07% | 118 MB | — |
| (d) SDK after one command finished | 0.63 s | 0.03% | 0.03% (2 workers) | 0.7/s | 0.7/s | 0.13% | 197 MB | — |
| Idle `bash -i` at its prompt | 0.6 s to the prompt | 0.03% | 0% (1 worker) | 0.7/s | 0/s | 0.07% | 184 MB | — |
| (b) WASIX ssh, idle `hc connect` session to testsshd | 0.83 s to hc's `hello` | 0.03% | 0.03% (2 workers) | 1.6/s | 1.2/s | 0.17% | 209 MB | 0 |
| (b) The same, with `server.status` every 3 s, as the in-app core asks | 0.68 s | 0.2% | 0.2% | 6.7/s | 7.8/s | 0.63% | 209 MB | 0.1 KB/s down, 0.03 KB/s up |
| (c) hc in WASIX, idle with one machine | Not run: herdr-core does not build (2d) | | | | | | | |

The page of case (a) is the app's whole window, and cases (b) and (d)
are a bare page. So compare what Wasmer adds, not the totals. The hc
session without polls carried no bytes in 30 s: hc in plain mode sends
nothing unasked, and the ssh keepalive was set to 30 s.

- **Idle threads cost nothing measurable.** A guest blocked in
  `Atomics.wait`, such as bash waiting for input, used no CPU and woke 0
  times a second. Workers left over from a finished command woke under
  once a second.
- **Nothing polls.** The SDK's only timers are for `ports.wait` and
  `ports.onListen` (25 to 50 ms, only while waiting for a guest listener)
  and for timeouts. The wakeups in the table follow traffic: the 3 s
  status poll raised them.
- **Memory** is the largest cost: 118 MB for a renderer with the SDK
  alone, rising to about 200 MB with a sandbox and its workers. That is
  about as much as the whole app window (182 MB). `sandbox.close()` and
  `wasmer.close()` stop the workers, so the runtime can be loaded on
  demand (not measured here).
- Hidden-window figures were not measured; `power.ts` notes that headless
  Chromium does not throttle a hidden page the way ChromeOS does.

### One-time costs

| Item | Size | gzip -9 |
| :--- | :--- | :--- |
| `@wasmer/sdk` 0.19.1 runtime (`wasmer_sdk_js_bg.wasm`) | 4.8 MB | 1.8 MB |
| `@wasmer/sdk` JavaScript (with the Node-API snippet's acorn, 233 KB) | 0.52 MB | 0.11 MB |
| `icedcoffee/openssh` 9.9.2 package (ssh, scp, sftp, ssh-keygen, ssh-keyscan) | 23 MB | 7.9 MB |
| Its `ssh` module alone | 3.8 MB | 1.2 MB |
| `icedcoffee/dropbear` 2025.89.3 package; `dbclient` alone | 5.7 MB; 1.3 MB | 2.3 MB; 0.5 MB |
| `wasmer/bash` 1.0.25 (module) | 1.9 MB | 0.67 MB |
| `wasmer/coreutils` 1.0.27 | 12.7 MB | 3.8 MB |
| The Go TCP client (`GOOS=wasip1`, wasix-org/go) | 3.5 MB | 1.0 MB |
| herdr-core for WASIX | Not built | |

From a fresh page, the SDK initialized in 34 to 65 ms. Chromium compiles
WebAssembly lazily, so each module's compile time falls on its first use.
bash reached its prompt in 0.33 to 0.6 s; ssh reached hc's `hello` in 0.68
to 0.83 s, including loading the 23 MB package from localhost and the key
exchange. Setup cost 0.7 to 1.1 s of CPU across Chromium. The test build
of case (a) used 1.35 s of CPU to open, add the machine and open a space.

## Go on WASIX

- **What exists**: `wasix-org/go`, a fork of Go on its `wasix` branch,
  released as go1.25.5-6-wasix (2025-12-17). It has no new `GOOS`. It keeps
  `GOOS=wasip1 GOARCH=wasm` and replaces `syscall`'s WASI layer with
  WASIX imports (`wasix_32v1`): `sock_open`, `sock_connect`,
  `sock_bind`, `sock_listen`, `sock_accept_v2`, `sock_send_to`,
  `sock_recv_from`, multicast, `fd_pipe`, `dup2` and `proc_spawn2`. The
  study cites a newer branch, `wasix-cgo-1.27.0` (2026-10-29), with no
  release. The repository has four stars; treat it as experimental.
  Go's WebAssembly runtime runs goroutines on one thread (inference: it is
  Go's `wasip1` runtime).
- **Tried**: a 25-line client (a goroutine, `net.DialTimeout`, read a
  line) built in 3.5 MB. Under the Wasmer CLI it read testsshd's
  `SSH-2.0-Go` banner. In Chromium, through the host socket hook, it read
  the banner from an address (`10.0.2.2`, mapped by the stand-in). By name,
  it failed: Go's own resolver sends DNS over UDP to `[::1]:53`, and UDP is
  `Not supported`. A WASIX build of Go would need `netgo` with the hosts
  file, or a resolver over TCP.
- **For Xray, wireguard-go and Tailscale**: WASIX has no TUN device, so
  they could run only in their userspace modes: `tailscaled
  --tun=userspace-networking` with its SOCKS5 proxy, wireguard-go with its
  netstack, and Xray's SOCKS inbound. WireGuard and Tailscale's direct
  paths need UDP, which Wasmer's browser bridge does not carry. Tailscale
  could fall back to DERP over TCP. None of the three was built. The app's
  own Go WebAssembly (`GOOS=js`, PLAN.md, *networks*) has Direct Sockets'
  UDP within reach, and Wasmer does not.

## The study's claims

From [study-wasm-shells.md](study-wasm-shells.md), *Wasmer*:

| Claim | Hands-on |
| :--- | :--- |
| Browser egress is TCP and DNS over WISP only, no UDP | **Partly refuted.** TCP and DNS go wherever the page's bridge sends them: the spike sent them through a Direct Sockets-shaped socket with no WISP. **No UDP: verified.** |
| A Direct Sockets bridge needs a patched SDK | **Refuted** for sockets: replacing `WispNetworkBridge`'s methods at run time needs no SDK file changes. It does rely on an exported class that is not in the documented API. |
| No `/dev/ptmx`; one TTY per process tree | **Verified.** Also, `openpty`, `posix_openpt`, `grantpt` and `ptsname` are not in WASIX libc at v2026-10-02.1; the study's inference that musl's `openpty.c` is there did not hold. |
| Processes and `fork` | Spawn **verified**. A plain `fork()` from Rust did not work (the process ended silently). bash's own subshells work. |
| `mountHost` and `storageHost` are experimental and not in the TS API; the guest's worker blocks on `Atomics.wait` | **Verified**, and the mount worked for the home with a two-line patch and a `Worker` wrapper. |
| `new Function`, `eval` and a `blob:` worker break under the IWA's `script-src` | **`new Function`: verified**, and fixed by writing its one fixed function out (one line of `pkg/wasmer_sdk_js.js`). `eval` and the `blob:` worker: not reached in these runs. |
| Runtime 4.8 MB wasm and about 0.4 MB JS | **Verified**: 4.8 MB and 0.52 MB (0.11 MB gzipped). |
| Dropbear on the registry, no OpenSSH | **Refuted**: `icedcoffee/openssh` 9.9.2 (OpenSSH 9.9p2, a third party's build, published 2026-11-04) exists and works. Its build script is not published with it; a real implementation would build OpenSSH itself. |
| Go through the experimental `wasix-org/go` | **Verified**: TCP works; UDP does not in the browser. |
| No idle loop; blocked guests sleep in `Atomics.wait` | **Verified** by measurement (*Power*). |
| `cargo wasix build` with patched crates such as tokio | Toolchain **verified** (`wasm32-wasmer-wasi`); herdr-core's lock needs newer crates than the WASIX forks (*herdr-core*). |

## What a real implementation would need

For OpenSSH and a shell in the page, without hc:

1. **Sockets**: the bridge of `host-sockets.js` in TypeScript over the
   app's carriers (`src/carrier/`): Direct Sockets in the IWA, the
   WebSocket relay in the plain web app. Ask Wasmer upstream for a
   supported `network: { mode: "host", bridge }` in the browser, since
   the spike depends on an undocumented class. For UDP (WireGuard,
   Tailscale's direct paths), Wasmer would need UDP methods in its bridge.
2. **The IWA's policy**: one patched line in `pkg/wasmer_sdk_js.js` (or an
   upstream fix replacing `js_sys::Function::new_with_args`), and the WISP
   import mapped to a stub when bundling. Run `scripts/csp-check.mjs` on
   the real build.
3. **The home**: a supported host mount (upstream) or the spike's patch,
   with `home-fs.js` in TypeScript in the app's IndexedDB database. The app
   then writes `~/.ssh/config` and `known_hosts` as files OpenSSH reads.
4. **OpenSSH**: built by this project from openssh-portable with
   `wasixcc`, pinned and reproducible, instead of a third party's package.
   Only `ssh` (3.8 MB) and perhaps `ssh-keygen` are needed. Without
   `chmod`, OpenSSH's permission checks on key files must be confirmed for
   such a build. With an ordinary key file, the device key would no longer
   be a non-extractable WebCrypto key (DESIGN.md, *Credentials*; the
   owner, 2026-12-05: acceptable).
5. **Memory**: load the runtime when the terminal opens and close it
   afterwards. Its 120 to 210 MB is the main cost, more than its CPU.

For hc itself (question 2), all of the above, and:

6. **Pseudo-terminals in WASIX**: `/dev/ptmx` and `openpty` in Wasmer's
   runtime and wasix-libc, plus `setsid` and controlling terminals. That
   is new runtime work at Wasmer, not a port. Alternatively, a WASIX
   build of hc with a terminal layer of its own over the SDK's
   process-tree terminal, which would be a fork of hc.
7. **hc's dependencies**: tokio with `net`, `process` and `signal` on
   WASIX, at hc's version; `getrandom` 0.4; `netdev` (or iroh without
   `netwatch`); libghostty-vt built with Zig for WASIX; and UDP for iroh.

## Still unknown

- Direct Sockets in the installed IWA (not possible in devbox): the bridge
  shape matches, but the run used the stand-in.
- Whether `fork()` works in a WASIX binary built with asyncify or
  WebAssembly exceptions, which Wasmer's documentation mentions for
  `setjmp`.
- Hidden-window costs and the battery figures on the Dragonfly.
- How `sandbox.close()` and `wasmer.close()` return memory.
