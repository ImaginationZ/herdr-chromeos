# Spike: hc itself in WebAssembly

The owner's question (2026-12-05): instead of porting herdr-core to
TypeScript by hand ([in-app-core.md](in-app-core.md)), could the app run a
trimmed hc (herdr-core) compiled to WebAssembly? The plan: a wasm platform
layer beside herdr-core's `platform/unix.rs` and `windows*.rs`, the pty
handed to the page (the app's shell for This computer; machines over the
app's SSH), and iroh, Home and self-update turned off. The cost to measure:
how big the patch over upstream is, and how badly it conflicts when replayed
over upstream's history (v0.1.20, v0.1.23, then `master`).

Run on 2026-12-05 on the dev machine, time-boxed. The deliverable is this report
and the scripts and patches in `spike/hc-wasm/`.

## Answer

**No-go for now. Keep the TypeScript port.** The patch itself is small and
merges almost cleanly, but most of its cost comes from what textual
conflicts miss, and the runtime it needs in the page does not exist yet:

- **Patch size.** At v0.1.23: 10 files, +842 −18. All but 62 lines are one
  new file, `platform/wasm.rs` (798 lines). The 9 upstream files touched
  change in 15 hunks. At `master`: 18 files, +1,116 −24, because Home
  (iroh) arrived and had to be replaced by a stand-in.
- **Conflicts.** Each replay step left only 1 or 2 regions that git could
  not merge. But the builds after each merge failed with 4, 22 and 169
  errors. The work is semantic: upstream adds platform functions and
  unconditional native dependencies, and the wasm layer must follow.
- **What is not there.** The patch compiles; nothing ran. hc on
  `wasm32-wasip1-threads` needs a browser host for WASI and wasi-threads
  (a Worker per thread, blocking calls with `Atomics.wait`), a pty and
  socket bridge (`hc_host`, 13 imports), and libghostty-vt built for wasm
  with Zig. None of these exist for the app today, and the first is the
  largest piece.
- **Against the port.** The port is 4,278 lines of TypeScript
  (66 KB minified), matches hc on every call through a machine in the
  oracle test, and can be released when the window is hidden. hc in wasm
  would be about 2.6 MB of wasm before a host, keep its own timers
  running, and gain fidelity only for This computer's terminals, which run
  only the shell.

*What would change the answer* lists what would make it a go.

## Measured numbers

| | v0.1.20 | v0.1.23 | `master` (`f3add5c`) |
| :--- | :--- | :--- | :--- |
| Files changed by the patch | 10 | 10 | 18 |
| Lines | +806 −16 | +842 −18 | +1,116 −24 |
| New files | `platform/wasm.rs` (764) | `platform/wasm.rs` (798) | `platform/wasm.rs` (810), `home_wasm.rs` (164), `crates/iroh-wasm` (30), `crates/qrcode-wasm` (38) |
| Upstream files edited, hunks | 9, 14 | 9, 15 | 11, 20 (+10 lines in `Cargo.lock`) |
| Dependencies off on wasm | tokio's `net`, `process`, `signal` | tokio's `net`, `process`, `signal` | the same, `rt-multi-thread`, and 15 crates: `aws-lc-rs`, `http-body-util`, `hyper`, `hyper-util`, `iroh`, `iroh-relay`, `noq`, `n0-future`, `netwatch`, `qrcode`, `rcgen`, `rustls`, `socket2`, `time`, `tokio-rustls` |
| Modules replaced by a stand-in | none | none | `home` (17 files, 8,083 lines) |
| Builds for `wasm32-wasip1` | yes | yes | yes |
| Native build still checks (`x86_64-linux`) | yes | yes | not checked: `time` 0.3.55 needs Rust 1.88, this host has 1.85 |

`.wasm` sizes, the whole `herdr-core` binary (its CLI included), release
profile (fat LTO), then `wasm-opt -Oz --strip-debug`. libghostty-vt is not
in them: its 39 to 41 functions are left as imports (*Method*).

| Build | v0.1.23 | `master` |
| :--- | :--- | :--- |
| `opt-level = 3` (upstream's profile), after `-Oz` | 4,024,521 bytes (1.09 MB gzip) | 7,232,035 bytes (1.21 MB gzip) |
| `opt-level = "z"`, after `-Oz` | 3,033,245 bytes (808 KB gzip) | 6,206,938 bytes (921 KB gzip) |
| of which code | 1,800,657 bytes | 1,870,542 bytes |
| of which `THIRD-PARTY-NOTICES`, embedded by `cli.rs` | 1,026,166 bytes | 4,140,408 bytes (iroh's dependencies) |

With the notices out (the app ships notices as a separate file, as for
`herdr-syntax.wasm`), hc is about 2.0 MB at both versions. libghostty-vt
adds about 0.6 MB: Doriterm's `ghostty-vt.wasm` is 599,128 and 668,141
bytes, built from the same Zig terminal core with a different C API. So
about 2.6 MB in all, before the JavaScript host. For scale, the app ships
`herdr-ssh.wasm` (11.4 MB) and `herdr-syntax.wasm` (1.5 MB); the in-app
core is 66,003 bytes minified (22,459 gzip).

## Upstream layout at v0.1.23

herdr-core is one workspace with two crates: `herdr-core` (28,631 lines
of Rust under `src/`, tests included; 39,805 at `master`) and
`ghostty-vt`, a binding to libghostty-vt that `build.rs` builds from the
`vendor/ghostty` submodule with Zig 0.16. One binary is the CLI, the core
(`hc server`) and the holder (`hc hold`). There are no Cargo features.

| Concern | Where | In wasm |
| :--- | :--- | :--- |
| Processes and ptys | Only in the holder: `platform/unix.rs` (`openpty`, `setsid`, `TIOCSCTTY`, process groups), `windows.rs` (ConPTY, job objects). The core talks to holders over a socket in `holder_proto.rs` (frames `SPAWN`, `INPUT`, `RESIZE`, `SIGNAL`, `OUTPUT`, `EXITED`). | The page's terminals: `spawn_pty` and `Pty` over `hc_host` |
| Programs without a pty | `exec.rs` (`machine.exec`), `machines.rs` (each line is an `ssh … hc connect` child), via `tokio::process` | A `process` module in `wasm.rs` with the same surface, over `hc_host` |
| Sockets | Unix sockets for the core's clients and the holders (`platform::Stream`, `Listener`, `AsyncListener`) | Host streams; two threads copy each into tokio |
| Files | `std::fs` throughout: identity, state, documents, snapshots, locks | WASI preview 1, which the page would back with the app's home |
| Threads and async | tokio's current-thread runtime in `server.rs`, plus 31 `std::thread` spawns and 6 `spawn_blocking` (holder readers and writers, persistence, sweeps) | Kept: the target is `wasm32-wasip1-threads` |
| Screens | `ghostty-vt`: one emulator per local terminal (`runtime.rs`, `viewers.rs`, `attach.rs`, `kept.rs`) | libghostty-vt built for `wasm32-wasi` (not built here) |
| iroh, Home | Not used by code at v0.1.23. At `master`, `home/` and 16 more dependencies, used from `server.rs`, `runtime.rs`, `remote.rs`, `machines.rs`, `api.rs`, `cli.rs` and `notes.rs` | Off: a stand-in module and two stand-in crates |
| Self-update, restart, resume | `releases.rs`, `cli/update.rs`, `restart.rs`, `resume.rs`, `sweep.rs` | Compiled, failing at run time (`Unsupported`), as `std::process` does on WASI |

**Target.** `wasm32-unknown-unknown` has no files, clocks or threads in
`std`; every one of them would become a patch. WASI preview 1 gives `std`
its files, clocks, environment and randomness, and `wasm32-wasip1-threads`
keeps hc's threads. tokio supports `rt`, `sync`, `macros`, `io-util` and
`time` there, which is all the core needs once the platform layer gives
the rest. `wasm32-wasip2` brings nothing hc uses and has no threads. The
host here has no `wasm32-wasip1-threads` standard library, so the builds
used `wasm32-wasip1`, whose `cfg` is the same: the patch is the same for
both.

## The patch

`spike/hc-wasm/hc-wasm-v0.1.23.patch` is the patch on v0.1.23;
`hc-wasm-v0.1.20.patch` and `hc-wasm-master-f3add5c.patch` are the same
patch resolved for those bases.

- **`platform/wasm.rs`** gives everything `platform/unix.rs` and
  `unix_resume.rs` give (51 and 9 public items at v0.1.23), so the rest of
  hc is unchanged. Most of it is the bridge to the page, imported from
  module `hc_host`: `read`, `write`, `dup`, `shutdown`, `close`, `listen`,
  `accept`, `connect`, `spawn` (a JSON spec: argv, env, cwd, and a size
  for a pty or pipes otherwise), `resize`, `signal`, `foreground`, `wait`,
  `random` and `hostname`. Calls that wait block their thread; the page
  would answer them with `Atomics.wait` in a Worker. A Rust trait would
  only wrap these imports, so the imports are the interface. About 250
  of its 798 lines mirror `tokio::process`.
- **Upstream files**, 15 hunks: tokio's `net`, `process` and `signal`
  only off wasm (`Cargo.toml`); `zig_target` maps `wasm32-wasi*`
  (`ghostty-vt/build.rs`); `mod wasm` and `pub use tokio::process`
  elsewhere, and two `cfg(windows)` arms widened to `not(unix)`
  (`platform/mod.rs`); `tokio::process::` becomes
  `crate::platform::process::` (`exec.rs`, `machines.rs`); three Windows
  stand-ins widened to `not(unix)` (`sweep.rs`); `sha256` widened to
  `not(windows)` (`releases.rs`); `about` and `process_cwd` answer `None`
  (`foreground.rs`); `serde(skip)` on an `OsString` field (`restart.rs`).
- **At `master`**, in addition: the 15 network crates move to
  `cfg(not(target_family = "wasm"))`; `lib.rs` loads `home_wasm.rs` in
  place of `home/` and aliases two stand-in crates as `iroh` and `qrcode`
  (Cargo refuses one dependency name with different sources per target);
  `server.rs` leaves out `serve_home_peer`; three more platform items in
  `wasm.rs` (`open_secret_temp`, `process_exe`,
  `default_install_candidates`) and one more `cfg` arm in
  `platform/mod.rs`.

**Not in the patch, and needed before anything runs:**

1. **The holder.** The core starts each holder as a detached `hc hold`
   process (`runtime.rs`, `start_holder`), which the page cannot do. Either
   the page speaks `holder_proto.rs` itself, so the pty layer the page
   implements is the holder protocol and `spawn_pty` goes unused, or
   `start_holder` runs `holder::run` on a thread under `cfg(wasm)` (about
   6 more lines).
2. **Lines to machines.** hc reaches a machine by running `ssh` with its
   own options and `sh -c '… herdr-core connect'`. The page would have to
   recognize that argv in `spawn` and open its own SSH exec channel. The
   in-app core's `openLink(machine)` is that seam already.
3. **Startup.** `cli::main` with `server`, with `HOME` and `XDG_*` set,
   and the state folder preopened over the app's home.
4. **The host.** A WASI preview 1 implementation (28 imports used) with
   wasi-threads, its file system over the app's home, and the 13 `hc_host`
   imports over the app's terminals and SSH layer. The earlier spike found
   `@wasmer/sdk` blocked by the IWA's policy (`unsafe-eval`;
   [spike-wasmer.md](spike-wasmer.md), *Under the IWA's policy*). The
   copying threads in `wasm.rs` (two per stream) would mean several
   Workers per machine; a host with non-blocking streams and a waker would
   avoid that, at the price of more patch.
5. **libghostty-vt for `wasm32-wasi`.** Ghostty's `build.zig` at the pin
   (`1e5cdb8`) builds the static library for every target, wasm included,
   so this probably works. Zig is not on this host, so it was not tried.

## Replay

`spike/hc-wasm/replay.sh` applies each resolved patch to the next base with
`git apply --3way` and counts what is left in conflict. The build errors
after each merge come from `spike/hc-wasm/build.sh`.

| Step | Upstream commits | Regions in conflict | Build errors after the merge | Manual work |
| :--- | :--- | :--- | :--- | :--- |
| v0.1.23 patch → v0.1.20 | 85 back | 1 (`platform/mod.rs`) | 4 | The region; 2 signatures (`spawn_detached`, `Pty::hang_up`); drop the resume functions (34 lines) |
| v0.1.20 → v0.1.23 | 85 | 1 (`platform/mod.rs`) | 22 | The region; 9 resume functions back; 2 signatures; 2 `cfg` arms in `capturing_login` and `dump_login_environment`, about 6 hunks and 45 lines |
| v0.1.23 → `master` | 10 | 2 (`Cargo.toml`, `machines.rs`) | 169 (166 in `home/` and from iroh) | The 2 regions; move 15 crates; the Home stand-in (164 lines) and 2 stand-in crates (68); `lib.rs`, `server.rs`, `platform/mod.rs`; 3 platform items; about 10 hunks and 250 lines |

What churns into the patch:

- **The platform surface.** `platform/unix.rs` had 47 public items at
  v0.1.20, 51 at v0.1.23 and 56 at `master`, plus 9 in `unix_resume.rs`
  since v0.1.23. Each new or changed one breaks `wasm.rs` without a
  conflict. `platform/mod.rs` changed in 6 of the 85 commits to v0.1.23.
- **New native dependencies.** Home (`0b968a2`, one commit) made 16
  dependencies unconditional and wove `crate::home` and `iroh` types into
  `server.rs`, `runtime.rs`, `remote.rs`, `machines.rs`, `api.rs`, `cli.rs`
  and `notes.rs`. Any such feature lands in the core's files, not beside
  them.
- **The core's own files.** `machines.rs` (`Dialed` became boxed streams
  for Home) caused the one real conflict in shared code. `api`, `runtime`,
  `remote` and `server`, where most of the month's commits were, did not
  conflict: the patch does not touch them. That is the gain of a platform
  layer.

`spike/hc-wasm/churn.sh` lists the commits and lines per file;
`surface.sh` counts the platform items, threads and timers.

## Against the TypeScript port

| | TypeScript port (`src/core`) | hc in wasm |
| :--- | :--- | :--- |
| Size of the work | 4,278 lines of TypeScript, 1,810 lines of tests; written 2026-12-04 and 05 in 5 commits | A patch of 0.9 to 1.1 thousand lines, plus the host (not written; likely over a thousand lines of JavaScript) |
| Per upstream release | Read the diff of the 15 ported Rust files and port what applies. v0.1.20 to v0.1.23: 42 commits, 1,055 lines changed in them. v0.1.23 to `master`: 6 commits, 2,636 lines, nearly all Home, which the port leaves out. Then the oracle test against that hc. | Rebase, rebuild, fix what breaks. Here: 1 to 2 regions per step, but 22 and 169 build errors. A feature like Home costs the stand-ins. Then a test run in the browser host, which does not exist yet. |
| Fidelity | Every call through a machine equal to hc as a hub (oracle test); listed differences by design ([in-app-core.md](in-app-core.md), *Differences found by the oracle test*). This computer's terminals: no screen emulation, replay instead of a snapshot, no pid. | hc's own code for routing, wire, events and API, so equal by construction, plus real screens and `terminal.read` for This computer's terminals. Processes, foreground, resume and sweep still have nothing to act on in the page. |
| Bundle | 66 KB minified, 22 KB gzip | About 2.6 MB of wasm with libghostty-vt (about 0.9 MB gzip), plus the host |
| Power ([power.md](power.md)) | No timers of its own beyond hc's supervisor poll (3 s per machine) and heartbeat; `release()` and `resume()` let go of every line while the window is hidden (0.6% of a core after release) | hc's timers keep running: the foreground poll every 500 ms (`HC_FOREGROUND_MS`), the supervisor's 3 s poll per machine, the 15 s heartbeat, saves. In a Worker they are not throttled with the page. hc has no release: dropping its lines makes it redial with backoff (250 ms to 30 s), so release needs a patch or ending the Worker (and This computer's terminals). Not measured: nothing ran. |

## What would change the answer

- **Upstream takes the seams.** A `home` Cargo feature (iroh and its 15
  crates optional) and a WebAssembly platform beside `unix.rs` and
  `windows.rs` upstream would bring the patch near zero, and churn to
  upstream's own CI. This is the one change that removes the main cost;
  it is the owner's to propose (DESIGN.md, *Following upstream*).
- **A WASI-threads host that fits the IWA**: maintained, with no
  `unsafe-eval`, file system and threads in Workers, and idle cost near
  zero. Without it the patch cannot run at all.
- **This computer needs hc's full behavior**: agents, status reports,
  notes and templates on the Chromebook itself, or exact screens for its
  terminals. Today it runs terminals only, in the shell
  ([herdr-parity.md](herdr-parity.md), *This computer*); the port does
  what that needs.
- **The ported files churn much more** than v0.1.20 to v0.1.23's 1,055
  lines per release, in parts the port keeps.

## Method

- **Upstream**: `github.com/herdrdev/herdr-core`, cloned to the session's
  scratch folder, with the `vendor/ghostty` submodule at `1e5cdb8`. Tags
  v0.1.20 and v0.1.23; `master` at `f3add5c` (2026-12-06 03:00 +0300).
  134 commits since 2026-11-05.
- **Builds**: on the host, with its Rust 1.85.1 and Cargo, as builds, not
  installs. herdr-core needs Rust 1.88 or later for let chains (its CI uses
  1.95), so `RUSTC_BOOTSTRAP=1` enabled them as a feature
  (`-Zcrate-attr=feature(let_chains)`), and `--ignore-rust-version`
  covered `master`'s lock file. With Rust 1.95 neither is needed.
- **libghostty-vt**: Zig 0.16 is not on the host. `fake-zig.sh` stands in
  for it and writes an empty archive, so libghostty-vt's functions are left
  as wasm imports: 39 at v0.1.23, 41 at `master`.
- **Sizes**: `build.sh` with `CARGO_PROFILE_RELEASE_OPT_LEVEL` 3 and `z`,
  then binaryen's `wasm-opt` 120. Section sizes read with a short Node.js
  script.
- **Containers**: a runtime and a newer toolchain were to run in rootless
  Podman, image pinned by digest, `--network=none`. On the dev machine, a
  container needs `--pid=host` (crun cannot mount `/proc` otherwise; the
  earlier spike ran that way), and that option was refused this session.
  So no container ran and no wasm runtime was tried. The image pulled for
  it, `docker.io/library/rust:1.95-slim-trixie`
  (`sha256:28846ec5…9456`), was removed with `podman rmi`, then
  `podman image prune -f`. No containers remain. The other images on
  the dev machine were there before and stay.
- **Not done**: no run in any runtime or in Chromium; no libghostty-vt
  build; no browser host; no holder or line glue; no power figures; native
  `master` build not checked (toolchain); no build of a core-only entry
  point, which would leave out the CLI and some of the 2 MB.
