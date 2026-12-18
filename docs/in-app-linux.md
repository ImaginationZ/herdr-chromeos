# The in-app Linux: full plan

This is the full plan for the in-app Linux that PLAN.md, *In-app Linux*,
asks for once its spike holds. The spike held on 2026-12-11
([spike-in-app-linux.md](spike-in-app-linux.md)). The owner agreed to it
on 2026-12-15, with the recommended answer to each choice (marked **The
owner**). It is built (*Steps*, done 2026-12-17) and not yet released.

The in-app Linux: bash, coreutils, OpenSSH, grep, less, nano and git as
Wasmer's WASIX packages on `@wasmer/sdk`, in a dedicated worker, started
when one of This computer's terminals starts and ended after the last one
ends. The network components,
the in-app core and the app's own SSH stay where they are, on the Go side
and in the page.

## The programs

The owner, 2026-12-13: a small set of programs, each behaving as the
upstream program does on Linux; that is why the in-app Linux runs upstream
builds instead of the Go shell's own commands. The set:

- `bash`
- `ssh`, `scp`, `ssh-keygen` and `ssh-copy-id` (OpenSSH)
- `ls`, `cat`, `cp`, `mv`, `rm` and `mkdir` (coreutils)
- `grep`, `less`, `nano` and `git`

Plus the helpers of the build's network components and `hc` (*Helpers*),
which run the Go side's commands and behave as they do now. Where WASIX
keeps a program from behaving as on Linux, the difference is listed
(*Logins and SSH*, *Helpers*) or found in step 1.

**The owner, 2026-12-13**: the programs are Wasmer's registry packages as
they are, with no builds of our own and no patched SDK; the in-app Linux is
not for serious work. Their differences from Linux are accepted and listed
in [in-app-linux-step1.md](in-app-linux-step1.md); the runtime's are fixed
in Wasmer's WASIX rewrite, which the app takes when it reaches
`@wasmer/sdk`.

## What changes for the person

- A new terminal on This computer runs bash at
  `/home/herdr-chromeos`, the app's home, with its completion, history,
  pipes and scripts, and the programs above.
- `ssh`, `scp` and `ssh-keygen` are OpenSSH's, so the options in
  `~/.ssh/config` apply to a connection typed by hand; but `ProxyJump` and
  `ProxyCommand`: Wasmer's `ssh` cannot start a child process (*Step 4's
  findings*).
- `hc`, `tailscale`, `wg`, `wg-quick`, `xray` and `nc` print and ask what
  they print and ask today: they are helpers that run the Go side's
  commands. A build has the helpers of its own network components only.
- The first terminal takes about 2 s to its prompt (the spike: 1.8 to
  2.2 s); later terminals start at once while the in-app Linux runs.
- While it runs, the window holds about 170 MB more (the spike: 334 MB,
  then 502 MB at bash's prompt). After the last terminal ends, that memory
  is freed.
- Machines, their lines, Add machine, Settings and the mods work as now,
  whether or not the in-app Linux runs.

## Where it runs

- **A dedicated worker** (`app/linux/worker.ts`) holds the SDK, its
  runtime and its own workers. The page terminates it after the last
  in-app Linux terminal ends: that is the only way its WebAssembly memory
  comes back (spike, *On demand*).
- **The page** (`app/linux/host.ts`) keeps everything the worker reaches:
  the carriers (`openCarrier`), the Go side's commands for the helpers, and
  the app's home. It talks to the worker by messages only, so the page
  holds no object of the worker's realm.
- **Closing**: the worker is closed 30 s after the last terminal ends, so
  closing a terminal and opening another costs no second start.
  **The owner** (2026-12-15): 30 s.
- **The hidden window**: a guest blocked on input sleeps in `Atomics.wait`
  and costs nothing measurable (spike-wasmer.md, *Power*: 0.07% of a core
  for an idle bash). The in-app Linux keeps running while the window is
  hidden, as This computer's terminals do now; a program printing while
  hidden costs as any terminal's output does (docs/power.md).
- **If it cannot start** (a package fails to load or compile, or the
  browser lacks something), the terminal says why in one line and runs the
  Go shell instead, so This computer always has a terminal.

## The in-app core's terminals

The in-app core's `spawn` (docs/in-app-core.md, *This computer's
terminals*) gets a second program source:

- `terminal.run` with no argv runs `bash -l`; with an argv, that program in
  the in-app Linux (`bash -lc` for a `line`). The environment hc sets
  (`TERM`, `COLORTERM`, `HC_TERMINAL_ID`) is passed on.
- `input`, `resize` and `kill` go to the worker by messages. The size goes
  to the SDK's terminal; helpers read it (see *Helpers*).
- The core's screen, viewers, history and pruning stay as they are: they
  never cared what program a terminal runs.
- A program that cannot start is `spawn_failed`, with hc's message, as now.

**The Go shell** (`go/shell`) stays, in three roles:

1. Behind the helpers: `hc`, `tailscale`, `wg`, `wg-quick`, `xray` and `nc`
   in bash run its commands.
2. A mod's `exec` without `on` (deviation 2) runs there as now: it answers
   at once and does not start the in-app Linux for a mod's background call.
3. The terminal program when the in-app Linux cannot start.

Its own `ssh`, `cat`, `ls` and editor are then reached only in that last
case. **The owner** (2026-12-15): the Go shell keeps these roles; mods'
`exec` does not run in bash, which would start the in-app Linux (2 s,
170 MB) whenever a mod runs a command on this computer.

## The home

The in-app Linux's home is the app's home, `/home/herdr-chromeos`, the same
path `home()` gives mods, so a path is the same in bash, in Files and in a
mod.

- **The mount** (`app/linux/home-fs.ts`): the SDK's host mount
  (`patches/wasmer-sdk/0004` exposes the binding's `mountHost`) over the
  app's IndexedDB store `home` (`app/store.ts`). The runtime's worker sends
  each file call to the in-app Linux's worker, which passes it to the
  page, where `HostFs` answers it from the store. A file open for writing
  is held in memory and stored whole on close or flush, in one
  transaction, so a reload or a crash keeps the last whole version.
- **One home, several writers**: the page answers every call from the
  store with nothing cached, so Settings, the app's SSH writing
  `known_hosts`, the Go shell and bash see each other's writes at once,
  with no `BroadcastChannel`. Each replaces a file whole, so the last
  write wins, as two programs writing one file do on a laptop.
- **Bytes and times**: each file is stored as `{ data, mtime }`, its data
  text where the bytes are UTF-8 (what the app's own writers write) and
  bytes otherwise; a file stored before as a plain string reads as text
  with no time. herdr-app's `readTextFile` keeps its 1 MiB limit; other
  files are limited by the app's storage quota. Export and import carry
  bytes as they are.
- **Modes**: none. The binding carries no modes or owners, so every file
  reads as `rwxrwxrwx` and coreutils has no `chmod` (Wasmer's limit,
  in-app-linux-step1.md). OpenSSH accepts the device key from the home as
  it is (step 3's test).
- **The device key** is already an ordinary key file,
  `~/.ssh/id_ed25519`, so OpenSSH uses it with no change. The older
  WebCrypto key cannot leave WebCrypto: OpenSSH cannot use it; the app's
  SSH still offers it until it is forgotten.
- **Outside the home**: `/tmp` is a second mount the page answers from
  memory, so every terminal shares it; it is gone when the in-app Linux
  closes. Anything else a program writes outside the two mounts only it
  and its children see (step 2's findings). `/bin`, `/usr` and `/etc`
  come from the packages. ChromeOS's folders at `/mnt` stay dropped (deviation 9, the owner,
  2026-12-07).
- **Export and import** (deviation 16) already carry the whole home, so
  bash's files go with it.

## Logins and SSH

- **The app's lines** to each machine stay on the app's SSH
  (`go/sshlink`), with or without the in-app Linux (the owner,
  2026-12-11).
- **`hc machine add` and `hc machine login`** typed in bash are the `hc`
  helper: the Go side asks for the host key, a password or a code in the
  same terminal, as now (deviations 3 and 5), and the in-app core keeps
  that login for the machine's lines. The spike passed a host-key answer
  through a helper this way.
- **`ssh` typed in bash** is OpenSSH: its own `known_hosts` handling and
  its own connection, not shared with the app's lines. Its password and
  code prompts read `/dev/tty`, which WASIX has as an empty file: they
  get no answer, and the login fails (`Permission denied`). It logs in
  with the device key; `hc machine login` takes a password or a code for
  the app's lines. Both read and write the same `~/.ssh/config`,
  `~/.ssh/known_hosts` and device key. A pin line stays a comment to
  OpenSSH (glossary, *Pin*).
- **The machine's terminal**: WASIX's `tcgetattr` reports a terminal
  with no special characters (`intr`, `eof`, …) and no input or output
  processing, and OpenSSH gives the machine's terminal those modes, where
  Ctrl+C and Ctrl+D then do nothing (Step 5's findings). So
  `/etc/bash.bashrc` has an `ssh` function: where ssh asks for a terminal,
  the machine's shell first runs `stty sane` (a login runs `stty sane;
  exec $SHELL -l` there, so the machine prints no message of the day).
  Left as it is: no terminal, and a host whose `ssh_config` has its own
  `RemoteCommand` or `RequestTTY no`. `command ssh` runs OpenSSH alone.
- **`ssh-copy-id`** is upstream's shell script, which runs in bash over
  OpenSSH; the Go shell's own goes with its `ssh`.
- **What OpenSSH cannot do here**: listen. WASIX in the browser has no
  listening sockets through the bridge, so `-L`, `-R` with a local
  listener, `-D` and `ControlMaster` sockets fail with OpenSSH's own
  message. No UDP either, which `ssh` does not use.

## Network

As in the spike: the SDK's socket bridge goes to the page's `openCarrier`,
so a connection from the in-app Linux goes the way the app's SSH goes (the
tailnet device, WireGuard's routes, `nc` proxies, Direct Sockets).

- Names resolve to stand-ins in `198.18.0.0/15`, mapped back to the name
  when the connection opens, so MagicDNS names reach the tailnet device as
  names.
- `192.0.2.1:1` is the helpers' address; the page answers it and never
  sends it out.
- The bridge is an undocumented class of the SDK; the app pins the SDK and
  the patch fails the build if the class changes.

## Helpers

One WASIX program under each helper's name (`linux/helper/`, about 290
lines of Rust, no crates), built by `linux/helper/build.sh` in rootless
Podman: stock Rust's `wasm32-wasip1` in the official Rust image by digest.
Two builds give the same bytes; `linux/packages.txt` pins its SHA-256 and
the build checks it, as it checks the downloads.

- **The names** are the Go side's `herdrSsh.helpers` (`shell.Helpers`):
  `hc`, `nc` and the build's components' commands, so the Tailscale
  variant has `tailscale` and the base variant has neither it nor `wg`.
  The page gives them to the worker at start, so the in-app Linux's files
  are the same in every variant.
- **The page answers** the helper's connection to `192.0.2.1:1`
  (`app/linux/helpers.ts`) and runs the Go side's command with
  `herdrSsh.shell`, giving which of stdin, stdout and stderr are the
  terminal and the helper's working folder.
- **Streams as on Linux**: stdout and stderr come back apart; a stream that
  is not the terminal gets no `\r`; a piped stdin ends with the helper's
  end of input (`wg genkey | wg pubkey`). The Go side's echo and questions
  go to the terminal, not to a redirected stdout.
- **The terminal's input**: at a terminal, the helper sets it raw once at
  start, reads it the whole time, and sets it back at the end; the Go side
  echoes and edits the line. What its command did not read goes back to
  bash's terminal when it ends (the worker's program named by
  `HERDR_TTY`), so type-ahead still reaches bash. A piped stdin is read
  only when the Go side says its command waits for input (`wants`), so a
  script's stdin is left to the commands that read it.
- **Ctrl+C**: while the Go side reads, it reaches the Go side as a byte, as
  now; otherwise the terminal sends the helper `SIGINT`, the helper ends,
  and the page stops the command (51 ms in the test).
- **`nc`** is a command of the Go side's (`go/shell/nc.go`): OpenBSD
  netcat's client in the one form the app writes for a proxy (`nc -X
  5|connect -x 127.0.0.1:PORT host port`), and `nc host port` through the
  app's carrier.

Known limits that stay until Wasmer changes:

- Exit statuses from 79 up arrive in bash as 79: `ssh`'s 255 among them,
  and a helper ended by Ctrl+C, which would show 130 on Linux.
- WASIX sends no `SIGWINCH`, so a helper reads the size every 250 ms while
  it runs; nothing polls while no helper runs.

## Packages and the download

Every package is fetched by the build, checked by SHA-256, and put in the
Web Bundle: no download when a terminal starts, and the app works offline.
The worker fetches nothing but the app's own files; the SDK's lookup of
bash's dependency in Wasmer's registry is answered from the pinned package
(*Step 5's findings*).

Sizes as the build writes them (scripts/build-linux.mjs), gzipped, then
as unpacked in the worker:

| Package | Source | In the bundle | Unpacked |
| :--- | :--- | :--- | :--- |
| `@wasmer/sdk` 0.19.1, with the app's CSP patches | npm, by integrity | 1.9 MB | 4.8 MB |
| `bash` | `wasmer/bash` 1.0.25 | 0.7 MB | 1.9 MB |
| `ls`, `cat`, `cp`, `mv`, `rm`, `mkdir` | `wasmer/coreutils` 1.0.27 (uutils, one program for all of them) | 3.9 MB | 12.7 MB |
| `ssh`, `scp`, `ssh-keygen` | `icedcoffee/openssh` 9.9.2, only these three | 2.6 MB | 7.4 MB |
| `ssh-copy-id` | openssh-portable's shell script, pinned by SHA-256 | (in `files.json.gz`) | 14 KB |
| `grep`, `sed`, `less`, `nano` | `wasmer/grep` 3.12.0, `wasmer/sed` 4.9.0 (ssh-copy-id and git's scripts need it), `wasmer/less` 685.0.1, `wasmer/nano` 8.7.1 | 0.7 MB | 1.9 MB |
| `git` | `kilyanni/git` 2.52.0, only the files it needs, its CA bundle | 6.1 MB | 18 MB |
| The helpers | `linux/helper/`, built here, pinned by SHA-256 | 29 KB | 68 KB |

Registry packages are pinned by the webc's SHA-256 (`linux/packages.txt`).

- **OpenSSH's package** mounts its own `/bin`, which hides bash's (spike,
  *Network*), so the build takes `ssh`, `scp` and `ssh-keygen` out of it
  into the app's own package with the helpers, `ssh-copy-id` and
  `/etc/passwd`; no package of ours mounts a folder another package has.
  The same goes for git's files.
- **The size**: a Web Bundle does not compress, so the build gzips every
  WebAssembly file and webc, as it does the Go side's, and the worker
  unpacks them with `DecompressionStream`: 16.2 MB more in each variant
  (44 MB unpacked), against 9.8 MB for the whole base variant at 0.8.3
  (the Tailscale variant: 14.3 MB). coreutils and git are most of it.
- **git** is the largest unknown: it starts other programs (`ssh` for
  `git@…` remotes, `less` as its pager, its own `git-remote-https` with
  TLS for `https://` remotes), so it depends on WASIX processes working as
  the spike saw them, and on TLS inside the in-app Linux over the app's
  carriers.
- **The owner** (2026-12-15): the in-app Linux is in every variant, so
  This computer is the same everywhere, despite the 16 MB.

## The IWA's policy

The IWA's CSP (`scripts/csp-check.mjs`, `IWA_CSP`) stays as it is:

- The SDK's one `new Function` is rewritten by a patch at build time, as in
  the spike; the WISP import goes to a stub; the SDK's window check accepts
  a worker. The patches are in `patches/wasmer-sdk/`, applied to a copy as
  the herdr-app patches are, and one that no longer applies fails the
  build.
- The worker loads `trusted-types.js` first, as the page does.
- `'wasm-unsafe-eval'` is already allowed. SharedArrayBuffer needs cross-
  origin isolation, which an IWA always has; the plain web app outside the
  IWA gets the in-app Linux only where `crossOriginIsolated` is true, and
  the Go shell otherwise.
- `scripts/csp-check.mjs` runs the test build with an in-app Linux
  terminal open, and the e2e tests run under the same policy; those that
  need an installed app install a signed Web Bundle of the test build.

## Steps

Each step ends with its tests passing on the dev machine; nothing is installed on
the Chromebook before the whole is done, as with every version.

1. **Packages** (done 2026-12-13,
   [in-app-linux-step1.md](in-app-linux-step1.md)): every program from
   Wasmer's registry, pinned; compared with Debian 13; the differences
   accepted by the owner.
2. **The worker and the SDK in the app** (done 2026-12-15):
   `app/linux/` (worker, host, bridge), `patches/wasmer-sdk/`,
   `scripts/build-linux.mjs` (with `scripts/webc.mjs`, which reads
   Wasmer's package format), `tests/e2e/linux.ts`; *Step 2's findings*
   below.
3. **The home** (done 2026-12-15): `app/linux/home-fs.ts`, bytes and
   times in the store, `/tmp` shared, `tests/e2e/linux-home.ts`; *Step 3's
   findings* below.
4. **Helpers** (done 2026-12-16): `linux/helper/` and its pinned build,
   `app/linux/helpers.ts`, the Go side's `wants`, piped stdin with its
   end, stderr and the terminal apart, `nc`, the names per variant;
   `tests/e2e/linux-helpers.ts`; *Step 4's findings* below.
5. **This computer's terminals on bash** (done 2026-12-16):
   `app/linux/spawn.ts` (bash for This computer, the Go shell when the
   in-app Linux cannot start), `linux/etc/` (`/etc/profile` and
   `/etc/bash.bashrc`: the folder to start in, the prompt, OSC 7,
   `clear`), the terminal fixes in the worker; every e2e test now types
   into bash; *Step 5's findings* below.
6. **Docs and checks** (done 2026-12-17): herdr-parity.md's deviations 2,
   3, 5 and 9, the glossary (*Shell*, *In-app Linux*), docs/power.md's
   figures with bash idle and hidden (`tests/e2e/power.ts --here`: about
   0.4% of the main thread and 1.2 to 1.8% of a core in all), DESIGN.md's
   *The Herdr app's interface*.

**Upstream at Wasmer**: exit statuses above 78 and stdio read as a
terminal are already reported (issues #7172 and #7164) and fixed in
Wasmer's WASIX rewrite. Asked only after the owner agrees to each: a
supported socket bridge in the browser, the host mount in the TypeScript
API, and `SIGWINCH` for WASIX programs. Each one that lands removes a patch
or a limit above.

### Step 2's findings

`tests/e2e/linux.ts` passes in the test build under the IWA's policy, with
no violation or error: every program runs; git commits; OpenSSH reaches
testsshd through the app's carrier opener, which is asked for the name,
and writes its host key under the name; bash on a terminal takes input,
reads the terminal's width and passes its exit status; the worker is
gone 30 s after its last program and starts again. The worker's start
takes about 2.0 s (`csp-check.mjs` also passes). Found on the way:

- **Each program the page starts has a file system of its own**, but
  `/workspace` and mounts: what bash writes in `/tmp`, its children see,
  another terminal's bash does not. The home must therefore be a mount
  (step 3), and `/tmp` needs one too if terminals are to share it.
- **127.0.0.1 and `localhost` stay inside the in-app Linux**: the SDK
  answers loopback itself and OpenSSH resolves `localhost` to `::1`
  without asking the bridge. On a laptop they are the machine; here
  they are not the app's own loopback (where Xray's inbounds listen for
  ChromeOS), nor ChromeOS's.
- **A program's name can be ambiguous to the SDK**: bash's package also
  has `mkdir` and other commands, and the SDK refuses a name two packages
  have. So a program other than bash starts through `bash -c 'exec "$@"'`,
  which finds it on `PATH` as Linux does.
- **git's pager with no terminal**: git sees a terminal where there is
  none (the runtime's stdio bug) and waits in `less`; the test uses
  `git --no-pager`. In a terminal this is right.
- **sed** joined the packages: `ssh-copy-id` and git's scripts call it, and
  coreutils (uutils) has none.

### Step 3's findings

`tests/e2e/linux-home.ts` passes: bash reads the device key the app wrote;
the app reads what bash wrote; folders, `mv` into place, `rm -r` and an
empty folder behave as on Linux; 300 KB of random bytes keep their
checksum across a reload; a reload during a loop that rewrites a 2 MB file
leaves a whole earlier version; `/tmp` is shared by two programs; OpenSSH
logs in to testsshd with `~/.ssh/id_ed25519` from the mount, reading as
`rwxrwxrwx`, and writes `~/.ssh/known_hosts` there. Found on the way:

- **Modes cannot be kept**: the plan had the store keep a mode per file,
  but the binding's calls carry none, so nothing could set or read one.
- **No `BroadcastChannel`**: the page answers the mount, so nothing holds
  a copy that could go stale.
- **`ls` prints columns into a pipe** (the runtime's stdio bug); the test
  uses `ls -1`.

### Step 4's findings

`tests/e2e/linux-helpers.ts` passes: every helper of the build is a
command; `hc` prints and exits as the Go shell's; `wg genkey | wg pubkey`
ends its input and writes no `\r` into a pipe; stderr comes apart; a
relative path is the helper's folder; `nc` passes bytes both ways; `wg
pubkey > file` at a terminal echoes the typed key there and writes only
the public key; a line typed while `hc machine add` logs in runs in bash
afterwards; Ctrl+C ends a helper. Found on the way:

- **Wasmer's `ssh` cannot fork**: its `scp` is built with asyncify, its
  `ssh` is not, and the SDK needs asyncify to fork. So `ProxyCommand` and
  `ProxyJump` (a child `ssh -W`) end `ssh` with status 45 (WASI's
  `ENOEXEC`) before the child starts. The app's own SSH, for the
  machines' lines, takes the app's ProxyCommand as before. The test checks
  the 45, so it notices when Wasmer's package changes.
- **A program's working folder cannot be in the home when it starts**: the
  SDK checks it before the page answers the mount. Every program starts
  at `/` and bash goes to the folder first (`app/linux/worker.ts`).
- **wasi-libc's working folder is always `/`**: the helper asks WASIX
  (`getcwd`) for bash's.
- **The runtime's stdio bug, again**: the SDK's own pipes (a program with
  no terminal) claim to be terminals, so stderr sent there gets a
  terminal's `\r`; inside bash's pipes and in a real terminal the
  streams are right.
- **Two terminal behaviours of WASIX**, with or without helpers, for step 5:
  a line typed between a program's end and bash's next prompt is lost,
  and Ctrl+D at a terminal does not end `cat`'s input.

### Step 5's findings

Every e2e test passes with This computer's terminals on bash, the
installed-app tests (`xray.ts`, `tailnet6.ts`) included, and `bun test`,
the Go tests and `csp-check.mjs` pass. bash shows its prompt about 2.2 s
after the app opens in the installed app. Found on the way:

- **The registry, at every start**: bash's package names
  `wasmer/coreutils` as a dependency, and the SDK looks it up in Wasmer's
  registry even with the same package loaded. The IWA's policy allows
  `https:`, so since step 2 every start of the in-app Linux downloaded
  coreutils (12.7 MB) from Wasmer's CDN. The build now puts the
  registry's answer for the pinned package in `linux.json`
  (`scripts/webc.mjs` reads the manifest's CBOR), the worker answers both
  requests from it, and it refuses every other fetch outside the app. The
  start fell from about 2.0 s to 0.8 s.
- **Chrome's install from a URL** (a dev-mode proxy, which the e2e tests
  used) starts no worker after the first, so the SDK's own workers never
  ran and bash never started. The same build signed into a Web Bundle
  and installed from the file, as ChromeOS installs a release, works; the
  tests now install it that way, signed with a key made for each run.
- **No `\r` before `\n`**: WASIX's terminal does not add it, so the
  worker does, as a Linux terminal's `onlcr` would.
- **A resize while bash starts ends it** with status 27 (WASI's `EINTR`):
  `SIGWINCH`'s default is to end the program. The worker holds a resize
  until bash's first prompt (its OSC 7) or 2 s after its first output,
  then gives only the last size; a login shell starts with no `exec`,
  which a resize would also end.
- **Changing the terminal's mode with a line half read reorders the
  bytes** ("yes" arrived as "eys"). So a helper sets the terminal raw once
  for its whole run and gives back what was not read (*Helpers*), instead
  of switching it each time the Go side reads.
- **No ncurses**: `clear` is a function in `/etc/bash.bashrc`, and so is
  Ctrl+L (`bind -x`), which readline does with the terminal's description.
- **OpenSSH's terminal modes** (found on the HP Chromebook after 0.9.0):
  wasix-libc's `tcgetattr` fills only `c_lflag` (`ISIG`, `IEXTEN`, and
  `ECHO`, `ICANON` from the WASIX terminal) and leaves `c_cc`, `c_iflag`
  and `c_oflag` zero. OpenSSH sends those modes with its PTY request, so on
  the machine `intr` and `eof` were undefined: Ctrl+C reached a program as
  a byte, Ctrl+D did not end the login, Enter arrived as `^M`. The `ssh`
  function in `/etc/bash.bashrc` has the machine's shell run `stty sane`
  first. `tests/e2e/linux-ssh.ts` checks it against testsshd's `-pty`,
  which runs `sh` on a real PTY with the client's modes, as sshd does.
  Also found: OpenSSH's password prompt reads `/dev/tty`, an empty file in
  WASIX, so password logins fail (*Logins and SSH*).
- **OpenSSH and the WebCrypto key**: a test that ran `ssh-copy-id` with
  the older key (`iwa.ts`, step 12) now runs it in the Go shell, since
  OpenSSH cannot use that key and `127.0.0.1` is the in-app Linux's own.

## Still unknown

- Direct Sockets in the installed IWA for the in-app Linux on a
  Chromebook: the same carriers as the app's SSH, so the same answer, but
  not yet seen there.
- git's remotes over `ssh` and `https` (git starts `ssh` itself; git is
  built with asyncify): not tried yet.
- The idle and hidden-window cost on the HP Chromebook with bash at its
  prompt: measured on the dev machine only (docs/power.md); on the
  Chromebook it is an owner check (docs/power.md, *Owner checks*, 3).
