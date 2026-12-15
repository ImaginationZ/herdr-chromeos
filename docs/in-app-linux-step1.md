# The in-app Linux, step 1: packages

Step 1 of [in-app-linux.md](in-app-linux.md): for each agreed program,
where its WASIX build comes from, its size, and how it behaves next to the
same program on Linux. Done 2026-12-13 in the dev machine; everything was
downloaded in rootless Podman.

**The owner's decision, 2026-12-13**: every program comes from Wasmer's
registry as it is; no builds of our own and no patched SDK. The in-app
Linux is not for serious work, and Wasmer is fixing the runtime's bugs in
its WASIX rewrite (*Upstream*). The differences below are accepted.

## The packages

Pinned by the webc's SHA-256 in `linux/packages.txt`;
`scripts/build-linux.mjs` downloads and checks them.

| Programs | Registry package | Size of the webc | What it is |
| :--- | :--- | :--- | :--- |
| `bash` | `wasmer/bash` 1.0.25 | 1.9 MB | wasix-org's fork of bash 5.1, last changed 2023 |
| `ls`, `cat`, `cp`, `mv`, `rm`, `mkdir` | `wasmer/coreutils` 1.0.27 | 12.7 MB (all of coreutils) | uutils coreutils 0.13 (Rust), not GNU |
| `grep` | `wasmer/grep` 3.12.0 | 0.36 MB | GNU grep 3.12 without PCRE |
| `less` | `wasmer/less` 685.0.1 | 0.47 MB | less 685 |
| `nano` | `wasmer/nano` 8.7.1 | 0.78 MB | nano 8.7.1 built `--enable-tiny` |
| `git` | `kilyanni/git` 2.52.0 (third party) | 89 MB (about 15 MB needed) | git 2.52 with curl and OpenSSL, built with Nix |
| `ssh`, `scp`, `ssh-keygen` | `icedcoffee/openssh` 9.9.2 (third party) | 23 MB (`ssh` 3.8 MB, `scp` 1.1 MB, `ssh-keygen` 2.5 MB) | OpenSSH 9.9p2 client, also `sftp` and `ssh-keyscan` |

`ssh-copy-id` is a shell script in openssh-portable, not in the package;
it is added as a file, unchanged.

Taking only the files the programs need, gzipped (step 2): 16.2 MB with
the SDK (44 MB unpacked), against 9.8 MB for the whole base variant at
0.8.3.

## How programs were compared

`linux/compare/run.ts` runs one case file (`linux/compare/basic.sh`) in
two places and diffs the outputs (`linux/out/compare/basic.diff`):

- **Linux**: Debian 13 (trixie) in Podman: bash 5.2, GNU coreutils 9.7,
  grep 3.11, less 668, nano 8.4 and git 2.47.
- **The in-app Linux**: the spike's page (the app's 0.8.3 test build under
  the IWA's policy, `@wasmer/sdk` 0.19.1), bash with no terminal.

Each case prints its output with stderr folded in, then its exit status.
The same cases ran in the Wasmer CLI 7.6 (released 2026-12-04), and a
small C program (`linux/probe/probe.c`) tested the runtime directly; both
stay for checking a new SDK.

## Accepted differences

### The runtime (Wasmer), for every program

1. **Exit statuses above 78 arrive as 79**: a child's 100, 127, 130 or 255
   reads as 79 in `$?`. `proc_join` passes the status through the `Errno`
   type (`JoinStatusUnion.exit_normal`), which has no value above 78.
   Wasmer issue #7172.
2. **stdin, stdout and stderr can look like a terminal when they are a
   pipe or a file**: `ls | cat` prints columns, `git diff > file` writes
   colour codes, `less` on a pipe waits for a key. `fdstat` reports fds 0
   to 2 as character devices whatever they point to. Wasmer issue #7164.
   SDK 0.19.0 fixed the case of a child bash starts on a pipe
   (issue #6425), and the comparison only saw the case that is left: the
   SDK itself capturing the output. How much shows in a real terminal is
   checked in step 5.
3. **No file modes in the SDK's file system**: every file is `rwxrwxrwx`,
   and `mkdir -m 700` has no effect. The home mount (modes in the store)
   covers the home; `/tmp` stays without modes.

### The packages

- **bash**: `PIPESTATUS` empty, `set -o pipefail` ignored, an argument
  with a newline cut at the newline when bash starts a program (so
  `bash -c` with a multi-line script fails), `BASH_VERSINFO` reads `dist`.
- **coreutils (uutils)**: messages differ from GNU's (`mkdir: d: File
  exists` against `mkdir: cannot create directory ‘d’: File exists`);
  `cp -r` prints "operation not supported" for each folder (it cannot copy
  modes) though it copies; no `chmod`.
- **grep**: no `-P`.
- **nano**: the tiny build: no syntax colours, fewer features.
- **git**: local work matches Linux (init, add, commit, branch, merge,
  tag, stash, blame, grep and a local clone gave the same commit hashes);
  its only differences came from the runtime's item 2 (colours).
- **OpenSSH**: 9.9p2, not the current 10.6. Its package mounts its own
  `/bin`, which hides bash's, so the build takes the programs out of it
  into the app's own package (as the spike did).

## Upstream

Wasmer releases its runtime about monthly (7.5 on 2026-10-01, 7.6 on
2026-12-04) and `@wasmer/sdk` less often (0.19.1 on 2026-10-07). Both
runtime bugs were reported on 2026-11-12. The fixes contributed for them
(pull requests #6974 and #7201) were closed by Wasmer on 2026-11-26 and
2026-11-27: WASIX is being rewritten in `wasmerio/wasmer-next`, private for
now and "public soon", where both are fixed with tests. The app takes the
rewrite when it reaches `@wasmer/sdk`; its API may change, which touches
`app/linux/` only.

## Left for later steps

- git remotes over `ssh` and `https`, and OpenSSH's `ProxyCommand`,
  `ProxyJump`, key-file mode checks and `known_hosts` writes (step 5, with
  the app's carriers).
- `nano` and `less` on a terminal, which the comparison does not cover
  (step 5).
