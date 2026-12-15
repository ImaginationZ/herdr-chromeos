# Survey: terminals and Linux in a web page

How far others have got with a local terminal or a Linux user space inside
a web page, with ChromeOS in view, as context for the in-app Linux
([in-app-linux.md](in-app-linux.md)). It complements
[study-wasm-shells.md](study-wasm-shells.md) (2026-12-05), which compared
runtimes; this one looks at products and projects and what they ship.

Read on 2026-12-13 from vendor pages, READMEs and changelogs; nothing was
installed or run. **Verified** means read in the cited source; the nassh
changelog and unkernel's README were checked a second time by hand.
**Inference** means reasoned from what was read.

## In short

- **Google ships OpenSSH on WASI with Direct Sockets.** Chrome's Secure
  Shell (nassh, libapps) runs OpenSSH on its own JavaScript WASI layer
  (`wassh`). WebAssembly is the only path since NaCl was dropped (0.70,
  2025-11-03); Direct Sockets became the default in stable in 0.78
  (2026-06-04); 0.82 (2026-10-12) has OpenSSH 10.6. Its sockets answer
  names with stand-in addresses and map them back at connect, as the
  spike's bridge does. It runs `ssh` alone, with no shell around it
  (inference). Verified.
- **A real Linux kernel in WebAssembly is usable now.** `pithings/unkernel`
  runs Linux 7.3 as WebAssembly, with Alpine (`apk`) or Debian 13 (`apt`),
  a pty per session, an ext4 overlay in OPFS or IndexedDB, Wisp or the
  host's sockets for the network, and Tailscale through a JavaScript client
  over DERP only. User programs are aarch64 binaries on an emulator inside
  the kernel. About 10 MB to a desktop; GPL-2.0-or-later, its SDK MIT. Idle
  CPU and CSP are not addressed. Verified.
- **The native port** (Joel Severin's linux-wasm, and the `linux-wasm/linux`
  organization at 7.3.4) has BusyBox, ptys and job control, but no ELF, no
  MMU and no working network. Verified.
- **Commercial products matured but stay tied to their vendor.** BrowserPod
  4.0 (2026-11-16) has OpenSSH in its base image but loads only from
  Leaning's CDN, with raw TCP through its own proxy; WebVM (CheerpX) added a
  BrowserPod network beside Tailscale; 0cloud (2026-11-22) runs arm64
  Debian 13 over a metered relay. None can run offline from a signed
  bundle. Verified.
- **GNU userland in an agent product.** SLICC 7's own process kernel
  (`slicc-kernel`) runs Emscripten bash 5.3 and coreutils 9.12 with fork and
  pipes on OPFS; its `homescoop` recipes (Apache-2.0, active) publish about
  200 packages to npm, `wasix-openssh` 10.6p1 among them. The repository
  `ai-ecoverse/slicc` was archived on 2026-12-08 because SLICC 6 was split
  into SLICC 7's repositories, not because the work stopped. Its binaries
  do not fit the app: bash and coreutils are Emscripten builds for
  slicc-kernel, which runs each process's glue through `new Function` in
  `blob:` workers, and its WASIX builds import slicc-kernel's own calls.
  Verified (*Secure Shell and homescoop, read closer*).
- **Wasmer is unchanged**: SDK 0.19.1 (2026-10-07), WISP only, no Direct
  Sockets mode; wasmer.sh asks for a WISP endpoint. Verified.
- **Direct Sockets IWAs for SSH are demos**: a JavaScript SSH written from
  scratch, a Go `x/crypto/ssh` build whose IWA path is untested, and
  ChromeLabs' telnet client. Verified.
- **Tailscale in the browser is relay-bound everywhere else**: tsconnect,
  Tailscale's SSH Console, `wasm-tailscale` (about 30 MB) and a pure
  JavaScript node all use DERP or WebSockets. Nobody else claims UDP over
  Direct Sockets for direct paths, which the app has had since 0.8.1
  (inference from what was found).
- **IWAs and Direct Sockets are still ChromeOS, mostly managed devices**;
  unmanaged and other platforms are "planned" (Chrome's docs, 2026-02-06).
  `direct-sockets-private` is being split into `local-network` and
  `loopback-network`; the app's manifest already names all of them
  (`scripts/build-iwa.mjs`). Verified.

## Projects

| Project | Approach | Works | Does not | Last seen | For an IWA on ChromeOS |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Secure Shell (nassh, `wassh`) | OpenSSH on its own WASI layer, hterm | OpenSSH 10.6; Direct Sockets, relays | `ssh` alone, no shell (inference) | 0.82, 2026-10-12 | Open source to learn from; an extension, not an IWA |
| unkernel | Linux 7.3 as WebAssembly, aarch64 emulator for programs | `apk`, `apt`, ptys, Wisp, Tailscale over DERP, OPFS | No IPv6; programs emulated; idle cost unknown | 2026 | Could be bundled (GPL and MIT); needs a Direct Sockets back end and a CSP check |
| linux-wasm | Native `arch/wasm` kernel | BusyBox, ptys, job control | No ELF, MMU or network | 2026 | Watch |
| SLICC 7, homescoop | Own WebAssembly process kernel, Emscripten and WASIX packages | bash 5.3, coreutils 9.12, OpenSSH 10.6, pipes, OPFS | `new Function` and `blob:` workers; binaries tied to its kernel; no `ProxyCommand` | Active (SLICC 6 archived 2026-12-08) | Recipes and patches to learn from (Apache-2.0); binaries no |
| Wasmer SDK, wasmer.sh | WASIX in workers | bash, coreutils, OpenSSH, Dropbear | No Direct Sockets, UDP or pty pairs | 0.19.1, 2026-10-07 | The app's base, with its patches |
| BrowserPod 4.0 | Linux-like kernel, programs rebuilt as WebAssembly | bash, Node, git, OpenSSH | Loads from the vendor's CDN only | 2026-11-16 | No |
| WebVM, CheerpX | x86 JIT | Debian, Tailscale or BrowserPod network | CDN, proprietary | 2026-12 | No |
| 0cloud | arm64 emulator, Debian 13 | `apt`, ssh-agent, sync | Metered relay, proprietary | 2026-11-22 | No |
| v86 | x86 emulator | Alpine, Arch, Debian i386, virtio-net | 32-bit only | Active | Fallback |
| container2wasm | Emulator with an image | Any image | Heavy | 2026 | Poor |
| WebContainers | Node in the browser | Node, npm | Vendor frame, no raw sockets | Active | No |
| JupyterLite terminal (cockle) | TypeScript shell, WebAssembly commands | Redirection, `&&`, awk, find | Not bash, no ssh | 1.8, 2026-11 | No |
| Wanix | Plan 9 namespaces, WASI, v86 | OPFS, no back end | No network | 0.4.0-rc2, 2026-07 | Watch |
| Direct Sockets SSH IWAs | JavaScript or Go SSH over `TCPSocket` | Connect from an IWA | Demos, unaudited | 2026 | No |
| tsconnect, wasm-tailscale | Tailscale as Go WebAssembly or JavaScript | tailnet, SSH, dial | DERP or WebSockets only | 2026-10 | The app already does more |

## Against study-wasm-shells.md

1. It missed nassh's OpenSSH on WASI, the closest prior work.
2. It missed unkernel, which makes "a Linux kernel in WebAssembly" a real
   option rather than one to watch.
3. homescoop's `wasix-openssh` 10.6p1 and nassh's OpenSSH 10.6p2 are newer
   than `icedcoffee/openssh` 9.9p2, which the spike used.
4. Wasmer, BrowserPod's CDN rule and v86 are as it said.

## Where the in-app Linux stands

- **Not done elsewhere**: no public project combines a WASIX userland
  (bash, coreutils, OpenSSH) with Direct Sockets, Tailscale and WireGuard
  over Direct Sockets UDP, and an IWA that runs offline under a strict
  CSP. nassh has OpenSSH and Direct Sockets but no shell; unkernel and
  SLICC have a userland but use Wisp or proxies; CheerpX has Direct
  Sockets but needs its CDN.
- **Behind**: unkernel already has a package manager and real ptys; the
  in-app Linux has neither, and its WASIX has no pty pairs.
- **To use in step 1** ([in-app-linux.md](in-app-linux.md), *Steps*):
  1. nassh's OpenSSH patches for WASI (`ssh_client`) and its socket and
     signal handling, before writing our own build.
  2. homescoop's `wasix-openssh` recipe: its patches for `posix_spawn`,
     `IP_TOS` and `known_hosts` backups, and its tests. Its bash and
     coreutils are Emscripten builds and do not apply.
- **A plan B to measure, not to switch to**: unkernel, for a full
  distribution with `apk`. It would need a Direct Sockets back end, a CSP
  check, and its idle cost measured on the HP Chromebook, since its programs
  run on an emulator.

## Secure Shell and homescoop, read closer

Read on 2026-12-13 from libapps at `0edc041`, the Secure Shell 0.82 plugin
archive, and homescoop at `659320a`. Verified unless marked.

**Secure Shell (libapps).** All of it is BSD-3-Clause.

- `wassh` implements WASI preview1 plus its own `wassh` imports: sockets
  with listen and UDP over Direct Sockets, the stand-in addresses, window
  size, `readpassphrase` and signals delivered in `poll_oneoff`. It is not
  WASIX, so Wasmer's bash and coreutils do not load on it.
- No processes: `fork()` is `-1`; `pipe`, `exec*`, `system` and `waitpid`
  are `ENOSYS`; `openpty` is `ENOENT`. libapps has no shell. So it cannot
  run bash, and basing the whole in-app Linux on it would mean writing a
  process layer, which is what Wasmer already has.
- It runs one program per worker over SharedArrayBuffer and Atomics, with
  no `new Function`. hterm creates a Trusted Types policy named `default`,
  which would weaken the app's policy.
- `ssh_client` builds OpenSSH 10.6p2 with wasi-sdk 33, reproducibly, with a
  single patch (no `mmap`) and configure settings. It builds `ssh` (2.1 MB
  after `wasm-opt`), `scp`, `sftp` and `ssh-keygen`; it links OpenSSL
  1.1.1w, a line past its end of life. Without fork, `ProxyCommand`,
  `ControlMaster` and `-f` cannot work (inference).

**homescoop.** Active, recipes pinned by SHA-256 and built reproducibly.

- `wasix-openssh` 10.6.0-14: openssh-10.6p1 with OpenSSL 3.5, four patches
  (no `getrrsetbyname`; `scp` and `sftp` through `posix_spawnp`; `IP_TOS`
  quiet; `ssh-keygen -R` copies instead of `link()`). It builds `ssh`,
  `ssh-keygen`, `scp`, `sftp` and `ssh-add`.
- Works there: `ssh -t` with Ctrl+C and window size, `accept-new`, key-file
  mode checks. Fails there: `ProxyCommand`, `ProxyJump` and `SSH_ASKPASS`
  ("fork failed: Function not implemented").

**What follows for the in-app Linux.** Wasmer stays the base: it has the
processes neither of the others offer the app. For step 1's own OpenSSH:
nassh's configure settings and homescoop's patches are the starting point,
OpenSSL 3 rather than 1.1, and `ProxyCommand` is the open question: it
needs `fork` (Wasmer has one) or a `posix_spawn` of `sh -c`.

## Sources

- nassh ChangeLog: https://chromium.googlesource.com/apps/libapps/+/HEAD/nassh/docs/ChangeLog.md
- wassh: https://chromium.googlesource.com/apps/libapps/+/refs/heads/main/wassh/README.md and `wassh/docs/sockets.md`
- ssh_client: https://chromium.googlesource.com/apps/libapps/+/HEAD/ssh_client/README.md
- Direct Sockets: https://developer.chrome.com/docs/iwa/direct-sockets
- IWAs: https://developer.chrome.com/docs/iwa/introduction, https://chromeos.dev/en/web/isolated-web-apps
- unkernel: https://github.com/pithings/unkernel
- linux-wasm: https://github.com/joelseverin/linux-wasm, https://github.com/linux-wasm/linux
- BrowserPod 4.0: https://browserpod.io/blog/browserpod-40/
- 0cloud: https://0cloud.dev/posts/0cloud-and-browserpod-4
- WebVM: https://github.com/leaningtech/webvm
- SLICC and homescoop: https://github.com/ai-ecoverse/slicc, https://github.com/ai-ecoverse/homescoop, https://github.com/ai-ecoverse/slicc-kernel
- Secure Shell plugin: https://storage.googleapis.com/chromeos-localmirror/secureshell/releases/0.82.tar.xz
- wasm-tailscale: https://github.com/ai-ecoverse/wasm-tailscale
- Tailscale SSH Console: https://tailscale.com/docs/features/tailscale-ssh/tailscale-ssh-console
- Wasmer SDK: https://github.com/wasmerio/wasmer-sdk/releases, https://www.wasmer.sh/
- Direct Sockets SSH demos: https://github.com/rodolfovillaruz/browser-ssh-client, https://github.com/o16s/browser-ssh, https://github.com/GoogleChromeLabs/telnet-client
- v86: https://github.com/copy/v86
- container2wasm: https://github.com/container2wasm/container2wasm/releases
- JupyterLite terminal: https://github.com/jupyterlite/terminal
- Wanix: https://github.com/tractordev/wanix
- Wisp: https://github.com/MercuryWorkshop/wisp-protocol
