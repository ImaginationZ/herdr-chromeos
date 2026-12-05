# Study: a base for This computer's shell

This study compares runtimes that could give This computer a small
Linux-like environment in the page: a shell, `ssh` that honors
`~/.ssh/config`, basic file tools and an editor, possibly herdr-core (hc)
itself, and later Tailscale, WireGuard and Xray. It asks whether Wasmer,
which the spike in PLAN.md (*Spike: herdr-core and OpenSSH in Wasmer*)
tests hands-on, is the best base, and what that spike must settle.

Read on 2026-12-05 from source repositories, package registries and vendor
documentation; nothing was downloaded to run, installed or built. Each
claim is either **verified** (read in the cited source, at the cited
commit or version) or marked **inference** (reasoned from what was read,
not observed).

> **Checked by hand:** [spike-wasmer.md](spike-wasmer.md) corrects three
> claims below. A third-party OpenSSH 9.9p2 package (`icedcoffee/openssh`)
> exists on the Wasmer registry and works. Sockets can be backed by our own
> carriers without editing the SDK's files. The current wasix-libc has no
> `openpty`. It also confirms no UDP, no `/dev/ptmx`, no idle loop and the
> `new Function` conflict with the IWA policy, which a one-line change fixes.

## What the app needs

From PLAN.md, DESIGN.md and [power.md](power.md):

- **Licence**: distributable in a signed AGPL-3.0 bundle. A runtime that
  must be loaded from a vendor's servers cannot run in the IWA at all: its
  policy is `script-src 'self' 'wasm-unsafe-eval'`, where `'self'` is the
  signed bundle, and it excludes `blob:` URLs and inline script
  ([IWA explainer](https://github.com/WICG/isolated-web-apps/blob/main/README.md)).
- **Offline**: no vendor service at run time.
- **Host sockets**: TCP (and UDP for WireGuard and Tailscale's direct
  paths) supplied by the page, so Chrome's Direct Sockets back them in the
  IWA and the WebSocket carrier in the plain web app.
- **pty and processes**: enough for an interactive shell and `ssh`; for hc,
  pseudo-terminals and child processes of its own.
- **Persistence**: the app's home, in IndexedDB today.
- **Folder mount**: a folder the person picks with `showDirectoryPicker()`
  (for example ChromeOS's My files or Google Drive), kept as a
  `FileSystemDirectoryHandle` in IndexedDB, mounted at `/mnt/<name>`.
- **Idle power**: the terminal is used rarely, and the app exists to avoid
  the Linux VM's ~1.6 W idle cost. Nothing may poll while idle, and a
  runtime that starts on demand and unloads is better.

The IWA is cross-origin isolated by design (COOP `same-origin`, COEP
`require-corp`; IWA explainer), so `SharedArrayBuffer` and threads are
available there. The plain web app gets them only if its server sends
those headers.

### A note on folder mounts

These facts apply to every candidate:

- A picked folder is reachable only through asynchronous calls
  (`getFileHandle`, `getFile`, `createWritable`). The synchronous
  `FileSystemSyncAccessHandle` exists only for files in the origin private
  file system (OPFS), and only in workers. So a runtime whose guest makes
  blocking file system calls needs a bridge: the guest's worker blocks on
  `Atomics.wait` while another thread does the asynchronous work and
  wakes it (**verified** for OPFS-only sync handles: MDN; the bridge is how
  Wasmer's host file system already works, below).
- `FileSystemObserver` reports changes to observed files and folders,
  including picked ones, on desktop Chrome from 133
  ([Chrome 133 release notes](https://developer.chrome.com/release-notes/133),
  [MDN](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemObserver)).
  Whether ChromeOS reports changes in Google Drive's folder is unknown:
  check on the HP Chromebook.
- Keeping the permission across sessions without a prompt is Chrome's
  persistent-permission behavior for the File System Access API; how it
  applies to an IWA is unverified here.

## Comparison

### Fit

| Candidate | Licence | Offline in the page | Host sockets (TCP, UDP, DNS) | pty and processes | Persistence | Folder mount (FSA) | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Go shell (mvdan.cc/sh in the app's Go) | BSD-3 | Yes | Yes: the app's own carriers (Direct Sockets, WebSocket) | No processes; commands are Go functions; one TTY per terminal from the app | The app's home (IndexedDB) | Yes, the app's own code; async is natural in Go | Base now |
| Wasmer (`@wasmer/sdk`, WASIX) | Modified MIT (credit "Wasmer" above 1 M users) | Yes, if packages are bundled as bytes | TCP and DNS over Wisp (WebSocket) only; no Direct Sockets; no UDP egress | Processes, fork, threads; one TTY per process tree; no pseudo-terminals | Package cache in browser storage; `/workspace` in memory unless an experimental host mount | Experimental `mountHost` with a sync Atomics bridge, not in the TS API | Best real-userland option; gaps below |
| WASI 0.2 in the browser (jco, `preview2-shim`) | Apache-2.0 | Yes | Off by default; host can supply sockets in JS | No processes, no pty | OPFS adapter (load, then explicit flush) | Pluggable file system adapter; takes a directory handle | Single tools only |
| v86 | BSD-2 | Yes | TCP in a JS stack with an `on_tcp_connection` hook; DNS; no general UDP | Full Linux (32-bit x86): ptys, processes | Disk images, state snapshots, a custom 9p handler | Yes via `handle9p` (async message-based) | Fallback for a full Linux |
| container2wasm | Apache-2.0 (+ emulator licences) | Yes | Fetch-only HTTP(S) in a Go stack, or a host relay over WebSocket | Full Linux under Bochs, TinyEMU or QEMU | Image embedded; in-memory | WASI preopens (browser_wasi_shim) | Too heavy |
| Linux kernel in WebAssembly (linux-wasm, tombl/linux) | GPL-2.0-only (kernel) | Yes | None yet (virtio-net on a to-do list) | Linux ptys and processes (nommu, BusyBox) | Initramfs; tombl has a virtio block device | Planned (virtio-fs over the File System API) | Watch |
| Emscripten (BusyBox, shells) | MIT/UIUC | Yes | WebSocket emulation; Direct Sockets in a third-party patch | No fork or exec; no pty | IDBFS; WasmFS OPFS backend | Custom FS backends possible | Not a shell base |
| Wanix | MIT | Yes | None found in its documentation | WASI, Go (`gojs`) and JS tasks; Linux via v86 | OPFS | OPFS binds; picked folders not documented | Watch |
| Runno, wasm-webterm, Browsix | MIT, Apache-2.0, MIT | Yes | None | One program at a time (Browsix: old processes) | In memory | No | Not suitable |
| CheerpX and WebVM | Proprietary (CheerpX); WebVM page Apache-2.0 | **No**: runtime from Leaning Technologies' CDN; self-hosting needs a commercial licence | Has a `DirectSocketsNetwork` (1.5.1) and Tailscale | Full Linux (x86) | IndexedDB overlay | No FSA device in its types | Excluded |
| BrowserPod | Proprietary community licence | **No**: "Load it from us"; bundling needs an enterprise licence | `fetch()` only, or its Edge service | Linux-like, bash, Node, Rust | Not checked | Not checked | Excluded |
| WebContainers | Proprietary runtime (the `@webcontainer/api` wrapper is MIT) | **No**: boots an iframe from `https://stackblitz.com` | None (HTTP only, inference) | Node.js processes, jsh; no native binaries | In memory | Copy in with `mount()` only | Excluded |

### Costs and software

| Candidate | Needs | Size and startup | Idle CPU | Prebuilt software | Go and Rust programs |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Go shell | Nothing new | Adds to the existing 6.9 MB Go module; no boot | None: Go's js/wasm scheduler returns to the event loop when goroutines block (inference) | What the app writes: `ssh`, `hc`, `cat`, `ls`, an editor | Go: linked in. Rust: no |
| Wasmer | `SharedArrayBuffer` (cross-origin isolation); Web Workers | Runtime 4.8 MB `.wasm` + about 0.4 MB JS (0.19.1); then each package; a worker per thread (pool of 2 by default) | No idle loop found in the SDK; blocked guests wait on `Atomics.wait`; workers stop on `close()` (to measure) | `wasmer/bash`, coreutils, `curl/curl`, `wasmer/neatvi`, Python, PHP, clang; `icedcoffee/dropbear` (`dbclient`); no OpenSSH found | Rust: `cargo wasix`, tokio from the WASIX registry. Go: an experimental fork (`wasix-org/go`) |
| WASI 0.2 (jco) | Nothing special | Per component; no boot | None (inference) | No shell or coreutils as components found | Rust: `wasm32-wasip2`. Go: `wasip1` plus an adapter; no sockets (inference) |
| v86 | Optional `SharedArrayBuffer`; generates WebAssembly at run time (allowed by `'wasm-unsafe-eval'`) | Emulator a few MB plus a Linux image (tens of MB; both inference); seconds to boot, faster from a saved state | In `HLT` it sleeps until the guest's next timer, then runs timers and interrupts; costs follow the guest kernel's tick and services | Any 32-bit x86 Linux userland: Alpine or Debian i386 with bash, OpenSSH, coreutils | Go: `GOARCH=386`. Rust: `i686-unknown-linux-musl` |
| container2wasm | WASI shim or Emscripten; xterm-pty | Container image plus emulator (tens to hundreds of MB, inference) | Bochs interprets x86_64 without a JIT; expected high, not measured | Any container image | Native Linux builds of the image's architecture |
| Linux in Wasm | Workers, `SharedArrayBuffer` (inference) | Kernel plus initramfs, a few MB (inference) | Unknown: depends on the runtime's idle path | BusyBox only | Need a `wasm32-linux` target that does not exist upstream |
| Emscripten | Pthreads need `SharedArrayBuffer` | Per program | None when idle (inference) | Per-program ports | Rust: `wasm32-unknown-emscripten`; Go: no |
| CheerpX, BrowserPod, WebContainers | `SharedArrayBuffer`; vendor servers | Not relevant | Not relevant | Large | Not relevant |

## Candidates

### Go shell (mvdan.cc/sh and Go commands)

The near-term plan (PLAN.md, *After M5: This computer, terminal only*):
a shell in the same Go WebAssembly as the SSH layer, with only the
commands the Herdr app's connections need.

- **Verified**: `mvdan/sh` is BSD-3-Clause, release v3.15.0 on
  2026-12-01, actively maintained by one main author. Its `interp` package
  runs commands through exec handlers that the embedder supplies, so each
  command can be a Go function (the default handler uses `os/exec`, which
  js/wasm lacks).
- Sockets, persistence and folder mounts are the app's own code, over the
  carriers it already has. A folder mount is an `io/fs`-style layer over
  `FileSystemDirectoryHandle`; Go's goroutines block while a promise
  settles, so asynchronous access needs no Atomics bridge (inference).
- No processes or ptys: hc cannot run, so the in-app core keeps running
  This computer's terminals. Tailscale (`cmd/tsconnect`), WireGuard
  (`wireguard-go` with netstack) and Xray are Go and fit in the same
  module (PLAN.md, *networks*).
- Idle: nothing runs while the shell waits for input (inference); the
  existing idle rows in power.md apply.

### Wasmer (`@wasmer/sdk`, WASIX)

WASIX extends WASI preview 1 with processes (`fork`, `exec`,
`posix_spawn`), threads, sockets and a TTY. `@wasmer/sdk` runs it in the
browser on Web Workers. Read at `wasmerio/wasmer-sdk` main `ddbd6cd`
(npm `@wasmer/sdk` 0.19.1, 2026-10-07) and `wasmerio/wasmer` main
`5684dea` (v7.6.0, 2026-12-04).

- **Licence (verified)**: `js/LICENSE` is MIT with one addition: a product
  with more than 1 million monthly active users or USD 1 million monthly
  revenue must show "Wasmer" in its interface. Compatible with AGPL-3.0
  distribution (inference; not legal advice). The runtime crates are MIT;
  wasix-libc is Apache-2.0/MIT.
- **Activity (verified)**: Wasmer, Inc.; the SDK repository had commits on
  2026-12-05 and seven JS releases in 2026-09 and 2026-10. The JS API was
  reshaped in 0.14 to 0.19 (sandboxes, packages), so expect churn.
- **Offline (verified)**: `packages.load()` accepts "a registry package,
  WEBC bytes, or raw WASI/WASIX bytes" (`js/src/index.ts`), so bundled
  packages need no registry. Registry names (`wasmer/bash`) fetch from
  Wasmer's registry and cache in browser storage.
- **Sockets (verified)**: browser modes are `disabled`, `http` (virtual
  localhost between sandboxes, no egress) and `wisp`: TCP and DNS
  multiplexed over one WebSocket to a Wisp server, with DNS over HTTPS
  (default `https://cloudflare-dns.com/dns-query`,
  `js/src/wisp-network.ts`). The README: "Browsers cannot open external
  TCP sockets directly." There is no Direct Sockets mode and no UDP
  egress; bound-socket egress is unsupported. The bridge is a JS class
  answering a small method set (`resolve`, `connectTcp`, `socketRead`,
  `socketWrite`, `socketClose`, …; `js/src/node-network.ts`), so a Direct
  Sockets bridge is about one file of TypeScript, but needs a patched SDK
  (inference).
- **pty and processes (verified)**: one terminal is attached to a whole
  process tree (`spawn({ terminal: { columns, rows } })`,
  `resizeTerminal`); WASIX has `tty_get` and `tty_set`. Neither the Wasmer
  tree nor issues contain `ptmx` or `openpty`: musl's `openpty.c` is in
  wasix-libc, but the runtime gives it no `/dev/ptmx` to open. So bash runs
  interactively, but a program that makes its own pseudo-terminals, as hc
  does for each terminal, has none (inference from the absence; the spike
  confirms).
- **Persistence and mounts (verified)**: `/workspace` is the sandbox's
  data, in memory by default. The Rust binding has experimental
  `mountHost(path, mountId, readOnly)` and `storageHost(mountId)`
  (`js/bindgen/src/lib.rs`): the guest's worker calls
  `__wasmerHostFileSystem`, which posts a request and blocks on
  `Atomics.wait` until the host answers (`js/src/host-filesystem.ts`,
  "used by the iOS prototype"). That is the shape a picked folder needs
  (the host answers with asynchronous FSA calls), but it is not in the
  public TypeScript API at this commit.
- **Requirements (verified)**: a cross-origin-isolated page (COOP
  `same-origin`, COEP `require-corp`).
- **IWA policy risk (verified code, inference on effect)**: the generated
  bindings contain `new Function(...)` (`pkg/wasmer_sdk_js.js`, a
  `js_sys::Function::new_with_args` import), an `eval` in the Node API
  layer (`wasmer-napi` snippet), and a `blob:` worker for an
  `Atomics.waitAsync` fallback. The IWA's `script-src` forbids all three.
  If they run only for Node-API packages and old browsers, the shell is
  unaffected; the spike must check in the IWA build.
- **Size and startup (verified)**: `wasmer_sdk_js_bg.wasm` is 4.8 MB, the
  JS about 0.4 MB; packages come on top. Each worker carries a whole
  runtime; the pool defaults to 2.
- **Idle (inference)**: no polling loop found in the SDK, other than
  short timers while waiting for a port. Blocked guests sleep in
  `Atomics.wait`. `sandbox.close()` and `wasmer.close()` stop the
  workers, so the runtime can be loaded on demand and released.
- **Software (verified)**: wasmer.sh's default package is `wasmer/bash`,
  with `wasmer/neatvi`, `curl/curl` and others. A community Dropbear
  client is on the registry (`icedcoffee/dropbear`: `dbclient` and `scp`,
  Dropbear key format, `known_hosts` mounted). No OpenSSH package found.
- **Go and Rust (verified)**: `cargo wasix build` targets
  `wasm32-wasmer-wasi`; crates such as tokio resolve to patched versions
  through the WASIX registry (`tokio v1.47.0+wasix.1`, with
  `features = ["full"]`;
  [wasix.org Axum tutorial](https://wasix.org/docs/language-guide/rust/tutorials/wasix-axum)).
  Go: `wasix-org/go` branch `wasix-cgo-1.27.0` (`d20fafc`, 2026-10-29) adds
  a `wasm32` WASIX target and a WASIX `syscall` package; four stars, no
  release.

### WASI 0.2 and the component model in the browser

`jco transpile` turns a component into JS and core WebAssembly;
`@bytecodealliance/preview2-shim` (0.32.0) supplies WASI 0.2 in the
browser. Read at `bytecodealliance/jco` main `f90bac8` (jco 1.43.0,
2026-11-30), Bytecode Alliance, Apache-2.0.

- **Sockets (verified)**: `packages/preview2-shim/src/browser/sockets.ts`
  answers every TCP, UDP and name-lookup call with `not-supported`. The
  example `examples/components/browser-p2-shims` shows in-memory TCP and
  UDP sockets the page supplies, so a Direct Sockets implementation is
  possible.
- **File system (verified)**: a pluggable `BrowserFilesystemAdapter`; the
  OPFS adapter loads a `FileSystemDirectoryHandle` into memory, keeps
  guest operations synchronous, and writes back on `flush`. A picked
  folder is the same handle type (inference).
- **Processes and pty**: WASI 0.2 has neither (inference from the WASI
  interfaces: `wasi:cli` gives standard streams and terminal flags only).
  No bash or coreutils component was found. Good for running one tool,
  not for a shell.

### StackBlitz WebContainers

- **Verified**: `@webcontainer/api` 1.6.4 (2026-11-25) is an MIT wrapper
  that boots an iframe from `DEFAULT_EDITOR_ORIGIN = 'https://stackblitz.com'`
  (`dist/internal/constants.js`); the runtime itself is StackBlitz's.
  "Licensing is required for production usage of the API in a commercial,
  for-profit setting"; self-hosting is an Enterprise feature
  ([webcontainers.io/enterprise](https://webcontainers.io/enterprise)).
  Files are in memory and enter through `mount()`.
- **Inference**: it runs Node.js and WebAssembly, not native binaries or
  raw sockets. Excluded: service-bound, and the IWA cannot load it.

### Leaning Technologies CheerpX and WebVM

- **Verified**: `cheerpx` 1.5.1 (`leaningtech/cheerpx-meta` `2e11632`,
  2026-12-04) loads `https://cxrtnc.leaningtech.com/1.5.1/cx.esm.js` at run
  time (`src/index.js`). The community licence allows individuals and FOSS
  projects to use it from that domain; "If you wish to self-host CheerpX,
  you will need a Commercial License"
  ([licensing](https://cheerpx.io/docs/licensing)). The licence forbids
  modification and redistribution without consent (`LICENSE.txt`, 2.1(d),
  (e), (i)).
- **Notable**: 1.5.1 exports a `DirectSocketsNetwork` next to
  `TailscaleNetwork`, so it is the only candidate with Direct Sockets
  upstream. Devices: `IDBDevice`, `OverlayDevice`, `WebDevice`,
  `HttpBytesDevice`; no File System Access device in `cheerpx.d.ts`.
  Requires cross-origin isolation (its FAQ).
- WebVM (`leaningtech/webvm` `84b963b`, Apache-2.0) is a page around
  CheerpX and inherits its terms.
- Excluded: not bundleable in a signed IWA, and an x86 JIT costs more
  power than native WebAssembly for the same work (inference).

### BrowserPod

Leaning Technologies' Linux-like microVM in WebAssembly (bash, Node.js,
Rust tools). **Verified** (`leaningtech/browserpod-meta`, `LICENSE.txt`,
version 1.0, 2026-11-13): free for any use with credit, but "Load the
runtime and its disk images from our servers. Do not copy, host, mirror or
bundle them." Networking is `fetch()` or its Edge service. Excluded for the
same reason as CheerpX.

### v86

An x86 emulator with a JIT to WebAssembly. Read at `copy/v86` master
`3d290f2` (2026-11-27); npm `v86` 0.5.494; BSD-2-Clause; one main author
with regular commits.

- **Limits (verified, README)**: no multicore, no 64-bit extensions;
  "64-bit kernels are not supported." So the guest is i386 Linux.
- **Sockets (verified)**: `src/browser/fake_network.js` is a TCP/IP stack
  in JS with an `on_tcp_connection` hook (used by the Wisp adapter), DHCP,
  NTP and DNS (static or DNS over HTTPS). An adapter that hands each TCP
  connection to Direct Sockets is a small addition (inference). General
  UDP is not handled.
- **File system (verified)**: `options.filesystem.handle9p` lets the host
  answer the guest's 9p requests, which suits an asynchronous
  `FileSystemDirectoryHandle` (inference).
- **Idle (verified code)**: `main_loop` in `src/rust/cpu/cpu.rs` returns
  while the guest is halted, with the time to the next hardware timer, and
  `src/main.js` sleeps that long (`setTimeout` or
  `scheduler.postTask`). Idle cost then follows the guest kernel: each
  timer tick and each guest service's wakeup runs emulated. **Inference**:
  with a tickless kernel and few services it may be small, but every
  active moment costs many times native code. No published power
  measurement found; measure before choosing it.
- **Software**: any i386 distribution: bash, OpenSSH, coreutils. hc would
  need an `i686-unknown-linux-musl` build, the Go tools `GOARCH=386`.
  This is the one candidate where unmodified OpenSSH and hc with real ptys
  are expected to work (inference).

### container2wasm

Converts a container image to WebAssembly with an emulator inside: Bochs
(x86_64), TinyEMU (riscv64) or QEMU (Emscripten, TCG JIT). Read at
`container2wasm/container2wasm` v0.8.5 (2026-11-04), Apache-2.0, one main
author (ktock).

- **Networking (verified, README)**: in the browser, either a Go network
  stack (`c2w-net-proxy`, gvisor-tap-vsock) that forwards HTTP and HTTPS
  through `fetch()`, or all packets over WebSocket to `c2w-net` on a host.
  A Direct Sockets back end for the Go stack is possible (inference).
- **Costs (inference)**: the image and emulator are large, Bochs has no
  JIT, and a full emulated machine runs underneath. Too heavy for a
  rarely used terminal.

### Linux kernel compiled to WebAssembly

- **linux-wasm** (`joelseverin/linux-wasm` `3103d5c`, 2026-05-14,
  GPL-2.0-only), **verified** from its README: Linux 7.0 for
  `wasm32_nommu` and `wasm64_nommu`, musl and BusyBox, an initramfs that
  "sets up a pty for you" and a JS runtime that "spawns web workers".
  Programs must be built `-fPIC`/`-shared` for nommu; ELF support, MMU,
  virtio and networking are future work.
- **tombl/linux** (`d1911fd`, 2026-10-25): kernel threads on workers,
  multicore, a virtio block device, `binfmt_wasm`; signals, virtio-net and
  "virtio-fs backed by the File System API" are listed as eventual.
- **Inference**: native WebAssembly Linux is the right shape for real
  ptys and processes at native speed, but there is no network, no OpenSSH,
  and no Rust or Go target for its userland. GPL-2.0-only is incompatible
  with AGPL-3.0 for one combined work; shipping the kernel as a separate
  program in the bundle is aggregation. Watch, do not build on.

### Emscripten-built BusyBox and shells

Emscripten 7.0.1 (2026-11-21), MIT/UIUC. **Verified**: sockets are
emulated over WebSocket by default
([networking docs](https://emscripten.org/docs/porting/networking.html));
a third-party patch, [socket.iwa](https://github.com/maceip/socket.iwa),
adds a `-sDIRECT_SOCKETS` flag mapping sockets to Direct Sockets TCP and
UDP, not merged upstream. **Inference**: Emscripten has no `fork` or `exec`
and no pty, so a shell can run only built-in commands; file systems
(IDBFS, WasmFS with OPFS) and custom back ends exist.

### Wanix

`tractordev/wanix` (`dd17950`, 2026-10-26, MIT; v0.4-preview 2026-07-17):
a Plan 9-style namespace in the browser that runs WASI, Go (`gojs`) and JS
tasks and boots x86 Linux in v86, with OPFS persistence, "No backend
required" (**verified**, README). No network layer is documented. Close in
spirit to the Go shell; worth reading for its file namespace design.

### Runno, wasm-webterm, Browsix

- **Runno** (`@runno/wasi` 0.10.3, 2026-10-31, MIT): runs one WASI
  preview 1 binary in a terminal; `SharedArrayBuffer` implements standard
  input. No sockets or processes (**verified**, README).
- **wasm-webterm** (cryptool-org, v0.0.14, 2026-03-05, Apache-2.0):
  depends on `@wasmer/wasi` 0.12, the pre-SDK Wasmer packages
  (**verified**, `package.json`). One program at a time.
- **Browsix** (`plasma-umass/browsix`, last push 2022-03-27): a research
  POSIX layer; unmaintained.

## Recommendation

**Keep the Go shell as This computer's base, and treat Wasmer as the
best candidate for an optional real userland, not as a replacement for
the in-app core.** v86 is the fallback if a full Linux with unmodified
OpenSSH and hc is ever required.

Reasons:

1. **Licence and offline**: the Go shell, Wasmer, jco, v86 and
   container2wasm are all distributable and run offline. CheerpX,
   BrowserPod and WebContainers are excluded: their runtimes must come
   from the vendor's servers, which the IWA's policy forbids anyway.
2. **Power**: the Go shell adds nothing that runs. Wasmer is native
   WebAssembly, sleeps in `Atomics.wait`, and its workers stop on
   `close()`, so it can be started on demand. Emulators (v86, CheerpX,
   container2wasm) run a guest kernel whose timers keep waking the
   emulator, and every active moment is emulated.
3. **Sockets**: only the Go shell uses Direct Sockets today. Wasmer needs
   a bridge of its own in place of Wisp (small, but a patch on a fast
   moving SDK) and has no UDP egress; Tailscale and WireGuard therefore
   stay in the app's Go either way.
4. **hc**: Wasmer has a TTY per process tree but no pseudo-terminals, so
   hc's terminals are unlikely to run there; the in-app core stays. Among
   the candidates, only a full Linux (v86, a Wasm kernel later) gives hc
   its ptys.
5. **OpenSSH**: no WASIX OpenSSH package exists; a community Dropbear
   client does, with its own key format. Honoring `~/.ssh/config` in full
   needs an OpenSSH port, which is the spike's work.

## Open questions for the Wasmer spike

1. **Direct Sockets**: does the sandbox builder accept any object with the
   bridge's methods (`resolve`, `connectTcp`, `socket*`) in place of
   `WispNetworkBridge`, or must the SDK be patched? Where does DNS come
   from (DNS over HTTPS, or Direct Sockets UDP to a resolver)?
2. **The IWA's policy**: does creating a sandbox and running bash reach the
   `new Function`, `eval` or `blob:` worker paths, and does anything
   violate Trusted Types? Run it in the IWA build, not only in a dev
   server.
3. **ptys**: confirm that `openpty` fails under WASIX. What does
   `cargo wasix build` of herdr-core at its pin fail on (pty crate,
   signals, Unix domain sockets, `nix`)?
4. **OpenSSH**: does the OpenSSH client build for WASIX, and do
   `ProxyCommand`, `ControlMaster` and `known_hosts` work (they `fork`)?
   Compare with `icedcoffee/dropbear`.
5. **Home and mounts**: is `storageHost` or `mountHost` usable from
   TypeScript (it is in the binding, not in `index.ts`), and does it back
   the home better than copying to IndexedDB on each write? How slow is a
   picked folder through the Atomics bridge (each call is a worker round
   trip and an asynchronous FSA call)?
6. **Idle power**: measure as `bun tests/e2e/power.ts` does: an idle bash
   prompt, then after `sandbox.close()` and `wasmer.close()`; compare with
   the rows in power.md. Count wakeups in the workers, not only the main
   thread.
7. **Size and memory**: the cold start time and memory of the runtime
   (4.8 MB) plus bash and coreutils, and the memory per worker.
8. **Go**: is `wasix-org/go` usable for `go/sshlink` and Tailscale, or do
   Go programs stay in js/wasm with a bridge to the WASIX sandbox?
9. **The plain web app**: it needs COOP and COEP headers for
   `SharedArrayBuffer`, and its sockets would go over the app's WebSocket
   relay as Wisp. Is that worth supporting, or is the real userland
   IWA-only?

## Sources

Repositories (commit or release read, 2026-12-05):

- [wasmerio/wasmer-sdk](https://github.com/wasmerio/wasmer-sdk) `ddbd6cd`:
  `js/README.md`, `js/src/index.ts`, `js/src/wisp-network.ts`,
  `js/src/node-network.ts`, `js/src/host-filesystem.ts`,
  `js/bindgen/src/lib.rs`, `js/bindgen/src/browser_tcp.rs`,
  `js/bindgen/Cargo.toml`, `js/CHANGELOG.md`, `js/LICENSE`,
  `wasmer-sh/src/main.ts`; npm `@wasmer/sdk` 0.19.1 files.
- [wasmerio/wasmer](https://github.com/wasmerio/wasmer) `5684dea`:
  `lib/wasix/src/os/tty/`, `lib/wasix/src/syscalls/wasix/tty_*.rs`.
- [wasix-org/wasix-libc](https://github.com/wasix-org/wasix-libc) main;
  [wasix-org/go](https://github.com/wasix-org/go) `d20fafc`.
- [wasmer.io/icedcoffee/dropbear](https://wasmer.io/icedcoffee/dropbear);
  [wasix.org Rust installation](https://wasix.org/docs/language-guide/rust/installation).
- [bytecodealliance/jco](https://github.com/bytecodealliance/jco) `f90bac8`:
  `packages/preview2-shim/src/browser/sockets.ts`,
  `opfs-filesystem.ts`, `examples/components/browser-p2-shims/README.md`.
- [copy/v86](https://github.com/copy/v86) `3d290f2`: `README.md`,
  `src/main.js`, `src/rust/cpu/cpu.rs`, `src/browser/starter.js`,
  `src/browser/fake_network.js`.
- [container2wasm/container2wasm](https://github.com/container2wasm/container2wasm)
  v0.8.5: `README.md`.
- [joelseverin/linux-wasm](https://github.com/joelseverin/linux-wasm)
  `3103d5c`; [tombl/linux](https://github.com/tombl/linux) `d1911fd`.
- [leaningtech/cheerpx-meta](https://github.com/leaningtech/cheerpx-meta)
  `2e11632`: `LICENSE.txt`, `src/index.js`, `src/cheerpx.d.ts`,
  `ChangeLog`; [leaningtech/webvm](https://github.com/leaningtech/webvm)
  `84b963b`; [leaningtech/browserpod-meta](https://github.com/leaningtech/browserpod-meta):
  `LICENSE.txt`, `README.md`.
- [@webcontainer/api 1.6.4](https://unpkg.com/@webcontainer/api@1.6.4/dist/internal/constants.js).
- [tractordev/wanix](https://github.com/tractordev/wanix) `dd17950`;
  [taybenlor/runno](https://github.com/taybenlor/runno);
  [cryptool-org/wasm-webterm](https://github.com/cryptool-org/wasm-webterm);
  [plasma-umass/browsix](https://github.com/plasma-umass/browsix);
  [bjorn3/browser_wasi_shim](https://github.com/bjorn3/browser_wasi_shim)
  (`src/fs_opfs.ts`); [mvdan/sh](https://github.com/mvdan/sh) v3.15.0.

Documentation:

- [Isolated Web Apps explainer](https://github.com/WICG/isolated-web-apps/blob/main/README.md);
  [Direct Sockets](https://developer.chrome.com/docs/iwa/direct-sockets).
- [CheerpX licensing](https://cheerpx.io/docs/licensing),
  [CheerpX FAQ](https://cheerpx.io/docs/faq).
- [WebContainers enterprise](https://webcontainers.io/enterprise),
  [browser support](https://webcontainers.io/guides/browser-support),
  [file system](https://webcontainers.io/guides/working-with-the-file-system).
- [Emscripten networking](https://emscripten.org/docs/porting/networking.html).
- [FileSystemObserver (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemObserver),
  [Chrome 133 release notes](https://developer.chrome.com/release-notes/133).
