# Spike: the in-app Linux

This spike answers the three questions in PLAN.md, *In-app Linux*: bash,
coreutils and OpenSSH on `@wasmer/sdk` beside the app's Go WebAssembly,
with the network components kept on the Go side.

Run on 2026-12-11 in the dev machine, in the app's own test build (0.8.3, all
components) in Playwright's Chromium, under the IWA's policy (`IWA_CSP`,
Trusted Types). Downloads and builds ran in rootless Podman (notes
`AGENTS.md`, rule 11); nothing was installed on the host, and the
repository's code is unchanged. The spike's code is in
`spike/in-app-linux/`; its downloads, the copied build and the helper's
build output are gitignored there.

## Answers

| Question | Answer | Evidence |
| :--- | :--- | :--- |
| 1. WASIX OpenSSH, its TCP through the Go side, reaches a peer over the tailnet and runs a command | **Yes** | `ssh -n tester@tailpeer 'echo over-wasix-$((6*7)); uname -n'` in bash printed `over-wasix-42` and exited 0, 0.31 s for the whole command. `tailpeer` exists only on the test tailnet; its connection went through the app's carrier opener (`openCarrier` in `app/boot.ts`), which handed it to the tailnet device. |
| 2. Helpers: `tailscale status` and `hc machine ls` typed in bash run the Go side's commands, with the terminal's size and Ctrl+C | **Yes** | Both printed the Go side's output unchanged (`tailscale status` in 0.11 s), also in a pipe (`tailscale status \| wc -l`) and in `$(tailscale ip -4)`. Go's `ssh` through a helper saw `100x30`, then `90x20` after the terminal was resized. Ctrl+C ended `tailscale ping -c 30` in 0.1 to 0.2 s (status 130), and bash went on. |
| 3. On demand: after the last terminal, the workers and the memory are back to before | **Yes, in a dedicated worker. No, in the page or in a frame.** | With the SDK in a worker that the page terminates on close: renderer memory 297 MB before, 298 to 312 MB after each of 8 start-and-close cycles, no worker left. In the page: 295 MB, then 435, 476, 501, 518, 560 MB over 5 cycles. In a same-origin frame removed on close: 298, then 440 to 705 MB. |

All three hold, so per PLAN.md the in-app Linux can now be planned in full,
for the owner to agree. One design change follows from question 3: the
in-app Linux runs in a dedicated worker, not in the page.

## Method

- **The app**: `node scripts/build-iwa.mjs --test`, copied to
  `spike/in-app-linux/www/`. Another session rebuilt `dist/iwa` as the
  owner's variant during the spike, so the spike serves its own copy
  through `harness.gen.ts`, which is `tests/e2e/harness.ts` with its
  folder changed. The copy's `boot.js` has one line added: it sets
  `globalThis.herdrSpike` to the app's shell host and its carrier opener.
- **The network**: `go/cmd/testtailnet` (a coordination server, DERP and a
  peer), its peer's port 22 forwarded to `testsshd -sh`. The app's own
  device joined it with `tailscale up --login-server=…` in This computer's
  terminal, as in `tests/e2e/tailnet.ts`.
- **Downloads**, in Debian 13 (`trixie-slim`) under Podman, each checked
  against its vendor's SHA-256: `@wasmer/sdk` 0.19.1 (npm integrity),
  `wasmer/bash` 1.0.25 (`059606d1…`), `wasmer/coreutils` 1.0.27
  (`35028c4e…`) and `icedcoffee/openssh` 9.9.2 (`53e35590…`), the same
  versions as spike-wasmer.md. For the WASIX calls' signatures, the crates
  `wasmer-wasix` and `wasmer-wasix-types` 0.706.0 (crates.io checksums).
- **The helper**: `spike/in-app-linux/helper/`, about 220 lines of Rust
  for stock Rust's `wasm32-wasip1` target, with no crates and the four
  WASIX calls it needs (`sock_open`, `sock_connect`, `tty_get`, `tty_set`)
  declared by hand. Built in `rust:1.91-slim-trixie` by digest
  (`sha256:eebf495b…fd04`): 68 KB, 28 KB gzipped.
- **The runs**: `bun spike/in-app-linux/drive.ts` (all three questions)
  and `memory.ts` (question 3 alone, no tailnet). Memory is the resident
  memory of the page's renderer process, read from `/proc`, after forced
  garbage collection and Chrome's critical memory-pressure signal, three
  times 1.5 to 2 s. The last run's figures are in
  `spike/in-app-linux/results/run.json`.

## Network

The SDK's browser socket bridge (`WispNetworkBridge`) gets its methods
replaced, as in spike-wasmer.md, and every connection goes to the app's
carrier opener, the same function the app's SSH uses: the tailnet device
for tailnet names and addresses, then WireGuard's routes, `nc` proxies, and
Direct Sockets (the test relay in a test build). So the in-app Linux reaches
whatever the app's SSH reaches, with no new routing.

- **Names**: OpenSSH resolves first. The bridge answers each name with a
  stand-in address from `198.18.0.0/15` and maps it back to the name when
  the connection opens, so MagicDNS names reach the tailnet device as names.
  spike-wasmer.md used `100.64.0.0/10`, which is the tailnet's own range: a
  tailnet address typed by hand could have collided with a stand-in.
- **OpenSSH's package**: `icedcoffee/openssh` mounts its own `/bin`
  (`ssh.wasm`, `scp.wasm` and others), and the SDK lets a package's
  directory replace another's: with it in the sandbox, bash found no
  command at all, `ls` included. The spike takes the `ssh` module out of
  the package (bytes 2292703 to 6050474, SHA-256 `5d76c068…`) and puts it
  in a package of its own (`packages.create`), with the helpers and
  `/etc/passwd`. bash then finds `ssh` beside coreutils. A real build makes
  `ssh` itself (spike-wasmer.md, *What a real implementation would need*).
- **Keys and host keys**: an ordinary key file in `/workspace/.ssh`, and
  `StrictHostKeyChecking accept-new` in `~/.ssh/config`. OpenSSH added
  `tailpeer` to its `known_hosts` and authenticated.
- **`ssh` without `-n`**: after the command there ended, ssh waited for
  one key before it exited. This comes from `testsshd`, not from WASIX: it
  hands the channel to `exec.Cmd` as the command's stdin, and `Run` waits
  until that copy ends, so its commands end only at their stdin's end. Go's
  `ssh` waited the same way. An ordinary `sshd` does not do this.

## Helpers

The SDK runs only WASIX programs: a page cannot add a command written in
JavaScript. So each helper is a WASIX program (one program under many
names), and the page answers it:

1. The helper connects to `192.0.2.1:1` (a documentation address no
   network uses). The bridge never sends that connection out: the page
   answers it.
2. Its first frame carries its name, its arguments, the terminal's size
   (`tty_get`) and whether stdin and stdout are terminals. The page then
   runs the Go side's command of that name with `herdrSsh.shell`, as one of
   This computer's terminals would, and the shell host of `app/boot.ts`.
3. The helper sets the terminal raw (`tty_set`: no echo, no line
   buffering) while the Go side has it, and passes every byte typed;
   Ctrl+C reaches the Go side as a byte, and its terminal stops the command
   as it does now. The SDK sent no signal to the helper.
4. The Go side's output comes back as frames, then its exit status. The
   helper writes the output to its stdout, so pipes and `$(…)` work, and
   exits with the status.

Found on the way:

- **Type-ahead**: the helper reads its input as soon as it comes, so a line
  typed while `tailscale ip -4` ran went to the Go side and was lost to
  bash. A real implementation needs the Go side to say when it reads input,
  and the helper to read only then.
- **The terminal's size is read, not signalled**: WASIX has no `SIGWINCH`
  for the helper, so it checks `tty_get` every 250 ms while it runs. That
  wakes the worker 4 times a second, only while a helper runs.
- **Exit statuses from 79 up arrive as 79**: `bash -c "exit 130"; echo $?`
  prints 79, as do 127 (command not found) and 255; 0 to 78 come through.
  So a helper's 130 after Ctrl+C shows as 79. That is Wasmer's process
  layer; a real implementation would ask upstream.
- **The end of input**: This computer's shell has no call for the end of a
  command's input (Ctrl+D from a pipe), so `echo x | wg set …` cannot work
  through a helper yet.
- **A reader that goes away**: a helper whose stdout closes (`| head`) now
  ends with 141, as a shell's `SIGPIPE`; the first version printed `Broken
  pipe`.
- **coreutils has no `grep`, `sed` or `awk`**; those are other packages.

## On demand

The SDK's runtime is one WebAssembly instance for the whole client, and its
workers share that instance's memory. A WebAssembly memory grows and never
shrinks. In the page, the runtime's memory was 68 MB after the first cycle
and 97 MB after the fifth, and the renderer's memory grew with it.
`sandbox.close()` and `wasmer.close()` stop the workers (none were left),
but give no memory back. The SDK alone, created and closed with no sandbox,
left nothing (294, then 304 MB over 5 cycles).

A same-origin frame removed on close was worse (298, then 440 to 705 MB),
so something kept the removed frame's realm alive; not looked into further.

In a **dedicated worker** (`linux-worker.js`), the SDK, its WebAssembly
memory and its own workers belong to the worker's isolate, and
`worker.terminate()` frees them. The page keeps the app's side
(`worker-host.js`): the carriers and This computer's commands, by messages,
so no object of the worker is held by the page. This needed one more patch
of the SDK: its check for a window before WISP networking, which the
in-app Linux does not use.

| Case | Renderer memory (MB) |
| :--- | :--- |
| The app's window, signed in to the tailnet, before the in-app Linux | 333 to 334 |
| bash at its prompt, in a worker | 502 (in the page: 444) |
| After close and collection, in a worker | 337 |
| 8 more cycles in a worker (memory.ts, no tailnet; 297 before) | 309, 311, 311, 298, 310, 298, 310, 312 |
| 5 cycles in the page (295 before) | 435, 476, 501, 518, 560 |

In the full run, the third extra cycle read 458 MB with one worker still
listed, and the runs with 8 cycles never did; it was most likely read before
that worker had ended.

## Costs

| Item | Size | gzip -9 |
| :--- | :--- | :--- |
| `@wasmer/sdk` 0.19.1 runtime and JavaScript (spike-wasmer.md) | 5.3 MB | 1.9 MB |
| `wasmer/bash` 1.0.25 | 1.9 MB | 0.67 MB |
| `wasmer/coreutils` 1.0.27 | 12.7 MB | 3.8 MB |
| OpenSSH's `ssh` module (with debug sections) | 3.8 MB | 1.2 MB |
| herdr-helper | 68 KB | 28 KB |

From the start call to bash's first prompt: 1.8 to 2.2 s, loading the
packages from the test server and compiling them; the SDK itself was ready
in 31 to 62 ms. A helper's command took 1 to 6 ms in the page on top of the
Go side's own time.

## What a real implementation would need

Beyond spike-wasmer.md's list (an OpenSSH build of our own, the IWA's
`new Function` patch, the home in IndexedDB through the host mount):

1. **A dedicated worker** for the SDK, terminated when the last in-app
   Linux terminal ends; the page keeps the carriers and the Go side.
2. **The helper** as a pinned, reproducible build, and in the Go side a
   signal for when a command reads input (type-ahead) and a call for the
   end of input.
3. **The packages' file systems**: no package of ours may mount a
   directory another package has (`/bin`, `/etc`); one package of our own
   holds `ssh`, the helpers and `/etc` files.
4. **Upstream at Wasmer**: exit statuses above 78; a supported socket
   bridge in the browser; ideally a resize signal for WASIX programs.
5. **The in-app core's terminals** on the in-app Linux: not tried. The
   spike drove bash from the page, not from one of This computer's
   terminal views.

## Still unknown

- Direct Sockets in the installed IWA (the spike used the test relay, as
  spike-wasmer.md did); the carriers are the app's own, so this is the
  same question as for the app's SSH.
- The idle CPU of a worker with bash at its prompt, and the hidden-window
  and battery figures on the HP Chromebook.
- Why a removed frame kept its memory.
