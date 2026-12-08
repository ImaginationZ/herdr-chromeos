# The app's SSH and its home

The app's SSH behaves as OpenSSH, over files in the app's own home
(DESIGN.md, *Credentials*, decided by the owner on 2026-12-04; PLAN.md, M5,
step 7). This page says what the home holds, how a target is resolved, how
host keys are checked, what an update does to saved data, and where the app
differs from OpenSSH.

## The home

The app's home is `/home/herdr-chromeos`: files kept in IndexedDB (database
`herdr-chromeos`, version 3, store `home`, one entry per absolute path;
`app/home.ts`, `app/store.ts`). It holds:

| File | What it is |
| --- | --- |
| `~/.ssh/config` | Stored. Read as ssh reads it (*Resolving a target*). Add machine writes a `Host` for each typed target. |
| `~/.ssh/known_hosts` | Stored. OpenSSH's format (*Host keys*). |
| `~/.ssh/id_ed25519` | Stored: the device key, an unencrypted OpenSSH private key, made on first use as `ssh-keygen -t ed25519 -N ''` makes one (`app/device-key.ts`). The app's SSH reads it at each connection. The shell may replace or remove it, as on a laptop; a start with none makes a new one. |
| `~/.ssh/id_ed25519.pub` | Stored: the device key's `authorized_keys` line, written with it. |
| `~/.ssh/id_ed25519_webcrypto` | Only where 0.6.0 or before made the device key: a handle for that older WebCrypto key, which no page can read. Four comment lines with its fingerprint, no byte of the key. The app's SSH offers that key after `~/.ssh/id_ed25519`, so machines that know only it still let the app in; once `ssh-copy-id` has added the new line to each, `rm ~/.ssh/id_ed25519_webcrypto` forgets it. No export carries it. |
| `~/.ssh/id_ed25519_webcrypto.pub` | With the handle: the older key's `authorized_keys` line. |

Other files under `~/.ssh` (an `Include`'s, for example) are stored like
`config`, and so is any file the shell writes elsewhere in the home. An
empty folder the shell makes (`mkdir`) is kept as a `dir/` marker, which
goes once a file is written in it.

Two interfaces reach the home:

- **`homeReader(home)`** gives `home` (the path) and `readTextFile(path)`,
  which resolves a file's text or `null`, as herdr-app's `readTextFile`
  does. The `herdr.d.ts` layer gives mods this, for `home()` and
  `readTextFile`; it cannot write (docs/herdr-parity.md, deviation 9).
- **`AppHome`** also writes, for the app's SSH, Settings and the shell.
  `writeTextFile(path, text, expected)` is herdr-app's compare-and-swap:
  `expected` is the text the caller read, or `null` to create the file, and
  a mismatch rejects with herdr-app's message. `update(path, change)`
  retries a lost race. Through these, only files under `~/.ssh` take a
  write. The shell's commands (`edit`, `cp`, `mv`, `rm`, `mkdir`) write
  through `shellWrite` and `mkdir`, anywhere in the home. Neither writes
  the device key's two files; each file is at most 1 MiB.

Settings edits `~/.ssh/config` through `AppHome.writeTextFile` (patch
0007).

## The shell

Each of This computer's terminals runs the app's shell (`go/shell/`, on
`mvdan.cc/sh` and `golang.org/x/term`, in the same wasm as the SSH layer),
in the app's home. `help` lists its commands:

- `ssh [user@]host[:port]` or an alias, with a pty, resolved and checked as
  below.
- `hc machine add|login|ls|rm|rename|update`, `hc label` and `hc ls`, which
  call the in-app core as hc's commands call hc.
- `ssh-copy-id [-p port] [user@]host`, which adds the device key there
  (*Logins*).
- `ssh-keygen -lf` for a key's fingerprint, and `cat`, `ls`, `edit` (a small
  editor), `cp`, `mv`, `rm` (`-r`), `mkdir` (`-p`), `touch`, `clear` and
  `exit` over the home, with redirections (`>`, `>>`, `<`).

A write to a file of the home lands only if the file still holds what the
command read, as herdr-app's `writeTextFile`. The home has no Unix modes,
owners, times or symbolic links. At each prompt the shell says its folder
with OSC 7, so the pane's folder and Files follow `cd`
(`src/core/local.ts`). A mod's `exec` on This computer runs in the same
shell, with no terminal (`go/shell/exec.go`).

### Logins

`ssh`, `hc machine add` and `hc machine login` log in as ssh does: the
device key first, then a password or a code (keyboard-interactive) where
the machine offers them, typed in the terminal and never stored. Where the
machine refuses the device key and offers nothing else, the shell prints
the device key's `authorized_keys` line to add there. After a typed login,
the shell offers nothing, as OpenSSH's `ssh` on Linux; `ssh-copy-id
[-p port] [user@]host` adds the device key's line to the machine's
`authorized_keys`, in OpenSSH's words (DESIGN.md, *Logins*).

A connection that `hc machine add` or `hc machine login` logged in with is
handed to the in-app core, and the machine's lines ride it, as ssh's
`ControlMaster` with `ControlPersist=600`: it stays 10 minutes after its
last channel closes. After that, a line dials with the device key, and a
machine that needs a typed login shows `needs_login` again.

## Resolving a target

Each machine's line resolves its target with `~/.ssh/config` on every
connection, so an edit applies at the next connection (`app/ssh-config.ts`,
`resolveTarget`). A target is `[user@]host`, `ssh://[user@]host[:port]`, or
hc's `user@host:port`.

As ssh_config(5) says:

- Lines before the first `Host` apply to every host. A `Host` line starts
  a block that applies when one of its patterns matches the target's host
  and none of its `!patterns` does; `*` and `?` are wildcards.
- For each keyword the first value found wins, so specific blocks go
  before `Host *`. The target's own user and port come before the file's.
- `HostName` (with `%h` for the target's host), `User`, `Port`.
- `IdentityFile`: only `~/.ssh/id_ed25519` (or `%d/.ssh/id_ed25519`, or
  the absolute path), which is the device key.
- `Include`: a path relative to `~/.ssh`, `~/…`, or a pattern over the
  home's files, sorted. An included file's `Host` blocks end at its end. An
  `Include` inside a block that does not match applies nothing. Includes
  stop 16 deep.
- `Keyword value`, `Keyword=value` and `Keyword = value`, keywords in any
  case, `"…"` and `'…'` quoting, `#` comments.

Add machine's list of hosts reads the same file (`configHosts`): the named
`Host` entries of the file and its Includes, as herdr-app's `machine-add`
lists them.

Once This computer's `tailscale up` has joined the app's own tailnet device
(docs/herdr-parity.md, *Tailscale*), the resolved host goes through it when
it is a tailnet address or a device's MagicDNS name (short or full), as a
laptop's routes and MagicDNS would send it, and anything else through the
carrier (`app/tailnet.ts`, `viaTailnet`). Nothing in `~/.ssh/config` names
the tailnet.

Likewise, once `wg-quick up` has brought up a WireGuard tunnel
(docs/herdr-parity.md, *WireGuard*), a resolved host inside a peer's
`AllowedIPs` goes through that tunnel, and with the tunnel's `DNS` set, a
host name is first looked up with that server inside the tunnel
(`app/wireguard.ts`, `viaWireguard`). Nothing in `~/.ssh/config` names the
tunnel either.

### A Host for a typed target

When a machine is added by a typed `user@host:port`, the app writes a `Host`
for it and adds the machine by that alias, under the same name
(`addHost`, `app/session.ts` `addMachine`):

```
Host crosbox
  HostName crosbox.lan
  User zeng
```

- The alias is the name hc gives the machine (`default_name`: the host's
  first label, or an IPv4 address whole). `Port` is written off port 22.
- An existing `Host` is never changed. A `Host` with that name that reaches
  the same user, host and port is used as it is, with nothing written. One
  that reaches another machine, or a name the in-app core has for another
  machine, makes the alias `crosbox-2`, then `crosbox-3`.
- The block goes at the end of the file. When an earlier block, such as a
  `Host *` at the top, would give the alias other values, it goes at the
  start instead, with `Port 22` if that block sets another port.
- A typed host that is itself an alias reaches what the alias reached: the
  new block's `HostName` is the resolved one.

## Host keys

`~/.ssh/known_hosts` replaces the pins that 0.3.0 kept in localStorage and
version 2 kept in the core's store (`app/known-hosts.ts`). Its lines are
OpenSSH's: `[marker] hosts keytype base64-key [comment]`, with hosts a
comma-separated list of patterns (`*`, `?`, `!negated`) or one hashed name
(`|1|salt|hash`).

A host is looked up by the name ssh uses: the `HostName` on port 22, and
`[HostName]:port` on any other port, lowercased.

- **A key the file has for the name**: the connection goes on.
- **No line for the name**: in This computer's terminal, the shell shows
  the fingerprint and asks `(yes/no/[fingerprint])?`, as ssh does. Once
  confirmed, the key is written as a plain line at the end, as ssh writes
  it: `[127.0.0.1]:2222 ssh-ed25519 AAAA…`. Declined, nothing is written and
  the connection fails. A machine's lines and Add machine ask nothing: they
  fail with "Host key verification failed.", as ssh with `BatchMode`.
- **Another key for the name**, or the key in a `@revoked` line: the
  connection is refused without a question (fail closed). To accept a
  machine's new key, remove its line from `~/.ssh/known_hosts`.

## Updates

On the first start of this version, the app moves each pin into
`~/.ssh/known_hosts` once, and sets `known-hosts-in-home` in the core's
store so it does not move them again. The pins kept only fingerprints, and
known_hosts needs the key itself, so each moves in as a *pin line*, a
comment to ssh:

```
# herdr-chromeos: host keys trusted before this file, kept by fingerprint;
# each line below becomes the full key on the next connection to it.
# herdr-chromeos-pin [127.0.0.1]:2222 ssh-ed25519 SHA256:…
```

The app checks a pin line as it checked the pin: the pinned key passes with
no question, and any other key is refused. On the first connection that
presents the pinned key, the pin line becomes a plain known_hosts line with
the key. A pin for a name the file already has a line for is not moved.

- **From 0.3.0** (its machine and pins in localStorage, the key in
  IndexedDB version 1): the database becomes version 3, the key stays. The
  pins move to known_hosts. 0.3.0's machine is added as a typed target is,
  so it gets a `Host` (for example `Host devbox`) and the in-app core keeps
  it by that alias. No question, and Add machine does not open.
  localStorage's entries stay where they are and are read no more.
- **From version 2** (e4899ed: the core's machines and the pins in the
  core's store, IndexedDB version 2): the database becomes version 3, the
  core's store stays as it is, `known-hosts` included. The pins move to
  known_hosts. The machines keep their `ssh://user@host:port` targets,
  which resolve as before: `~/.ssh/config` is empty, and those targets give
  their own user and port. No host key question.

A version 3 database cannot be opened by an older version of the app.

## Where the app differs from OpenSSH

| OpenSSH | The app | Why |
| --- | --- | --- |
| No `User`: the local user name | An error that says to add `User` or type `user@` | The app has no local user name. |
| `IdentityFile` names keys to try; a missing one is skipped | Any path but `~/.ssh/id_ed25519` is an error | The device key is the app's only key (DESIGN.md, *Credentials*); a quiet skip would hide why a login fails. |
| An unknown keyword or bad value stops ssh (`Bad configuration option`) | Skipped; a bad value or an unclosed quote is skipped with a warning | A line the app does not use must not stop a connection; laptop configs carry many such lines. |
| `Match` evaluates its criteria | Only `Match all`; another `Match` block is skipped with a warning | Not needed yet; skipping is the safe reading. |
| `ProxyCommand` runs a program | Only `nc -X 5 -x 127.0.0.1:PORT %h %p` (or `-X connect`), which the app's SSH dials itself, to a proxy of the app's Xray; `none` and `tailscale nc %h %p` as no `ProxyCommand`; any other is an error. Proposed, 2026-12-07 (docs/herdr-parity.md, *Xray*) | The app runs no program. A proxy the config names is never bypassed unseen. The app's tailnet device needs no `ProxyCommand`, as a laptop's Tailscale needs none (docs/xray.md). |
| `ProxyJump`, `HostKeyAlias`, `CanonicalizeHostname` and the rest | Ignored | The app's carrier connects directly (Direct Sockets), or the app's tailnet device for a tailnet host; the app's SSH does only what hc needs. |
| `Host` patterns compared byte for byte (`match_pattern`) | Compared without case | A pattern written in another case than the target still matches; for lowercase configs nothing changes. |
| Tokens and environment variables in many keywords | `%h` and `%%` in `HostName`; `~`, `%d` and `%%` in paths | Those the files the app writes use. |
| `Include` of any file, `glob(3)` | Files of the app's home only | The app has no other files. |
| A key of another type known for the host: ssh asks (or uses the known type) | Refused, as a changed key | The pins refused any other key, type included; failing closed keeps that. |
| `@cert-authority` lines vouch for host certificates | Ignored | The app's SSH takes no host certificates. |
| `StrictHostKeyChecking`, `UserKnownHostsFile`, `HashKnownHosts`, `CheckHostIP` | The shell always asks; lines never ask; one file; plain lines written | The owner confirms each new key; `known_hosts` stays readable. |
| A password or keyboard-interactive prompt, any time ssh authenticates | In the shell only (*Logins*); a machine's lines use the device key or a shared login | A typed login is the owner's, in a terminal (docs/herdr-parity.md, deviation 3). |
| `ControlMaster`, `ControlPath`, `ControlPersist` | A typed login is always shared with the machine's lines for 10 minutes | As hc's `machine login` keeps a login for its lines (PLAN.md, *After M5: This computer, terminal only*). |
| ssh never writes `~/.ssh/config` | Add machine writes a `Host` for a typed target | DESIGN.md, *Credentials*: the machine is then reached by its alias, as a picked one is. |
| known_hosts has no fingerprint-only lines | Pin lines, comments to ssh | The pins kept no key (*Updates*). |
