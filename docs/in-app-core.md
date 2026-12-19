# In-app core

The in-app core is a TypeScript port of the part of hc (herdr-core) that acts
as a hub for the machines it added (DESIGN.md, *The Herdr app's interface*).
A client, today Doriterm's `HcConnection`, connects to it over an in-memory
`ByteLink` as it would to a laptop's hc. For each machine it opens a line, an
SSH exec channel running `hc connect`, and routes calls, attach streams and
events by `machine/…` as hc does. Its own terminals are This computer's, and
each runs the app's shell (*This computer's terminals*).

This document is the port's specification: what it does, the hc source each
rule follows, and each place where it deliberately does something else.

- **Follows:** herdr-core `0b968a2f4218` (hc 0.1.23). Paths below are under
  `crates/herdr-core/src/` unless they start with `schema/`. Line numbers are
  at that commit.
- **Code:** `src/core/`, one module per Rust file, each naming the file it
  ports. **Tests:** `tests/core/`.
- **License:** herdr-core is Apache-2.0; the port is a derivative work and
  keeps that notice in each module's header.

Terms: a **client** connects to the in-app core; a **machine** is a remote hc
the in-app core added; a **line** is the byte stream to one machine; a
**viewer** is a client's attach stream. A rule marked **[hc]** reproduces hc.
A rule marked **[hub]** is a decision for the port where hc's behavior depends
on terminals, files, processes or ssh, or where the oracle test showed a
difference; each gives its reason.

## What the app supplies

`startCore({storage, openLink, name, timing?, spawn?, shell?, home?})`
(`src/core/index.ts`):

- `openLink(machine)` returns a `ByteLink` that is already an exec channel
  running `hc connect` on that machine (in the app: `SshByteLink`,
  `src/ssh/ssh-link.ts`). The in-app core never builds a command line.
  `machine` carries `target`, the app's opaque key for how to reach it.
- `storage` loads and saves the core's identity, its machines and its own
  documents. It is injected so the core runs in bun tests and in the browser.
- `name` is the core's own name, cleaned with `clean_name`.
- `timing` overrides hc's constants in tests (*Timing*).
- `spawn(spec, io)` starts a program for one of the core's own terminals and
  returns its `input`, `resize` and `kill`; `shell` is the argv a terminal
  runs when none is given (default `["sh"]`), and `home` its folder. Without
  `spawn`, the core runs no terminals, as before.

`core.connect()` returns the client end of a new in-memory link;
`core.serve(link)` serves any `ByteLink`. **[hub]** `core.release()` lets
go of every line and keeps the machines, and `core.resume()` keeps each
line up again, as at start. hc has neither: they are for the app's hidden
window (docs/power.md).

### In the app

`app/session.ts` runs the in-app core for the app's window (PLAN.md, M5,
2 and 4):

- **Lines.** `openLink` is `SshLines.openLink` (`app/machine.ts`): one SSH
  connection per machine address, with the device key, and an exec channel
  on it for each line. A target resolves as ssh resolves it, with the
  app's `~/.ssh/config`: an alias that Add machine wrote, or an older
  `ssh://user@host:port` (docs/ssh-home.md). A line asks nothing, as ssh
  with `BatchMode`: a host key that `~/.ssh/known_hosts` does not have, or a
  changed one, fails with OpenSSH's "Host key verification failed." and the
  line is `unreachable`; a refused key is `needs_login`. Both are answered in
  This computer's terminal (`hc machine add`, `hc machine login`).
- **A shared login.** A connection the shell logged in with a password or a
  code is handed to `SshLines.adopt`, and the machine's lines ride it. It
  stays 10 minutes after its last channel closes (`LOGIN_PERSIST_MS`, as
  `ControlPersist=600`); a line that finds it gone dials with the device key.
- **Storage.** IndexedDB, database `herdr-chromeos` version 3: store
  `core` with `identity`, `machines`, `docs` and `terminals` (and version
  2's pins, `known-hosts`, moved to known_hosts once), the device key in
  `keys`, and the app's home in `home` (`app/store.ts`, `app/home.ts`).
  `terminals` is a new key in an existing store, so an update from 0.4.0
  needs no new database version.
- **Adding a machine.** herdr-app's Add machine runs `hc machine add`,
  which `app/add.ts` takes first: a typed target gets a `Host` in
  `~/.ssh/config`, and `machine.add` gets its alias as both target and
  name. From the dialog, the add asks nothing: a new or changed host key
  and a refused key fail with words that make the dialog say to run
  `hc machine add` in a terminal. In This computer's terminal the shell
  connects first, asks as ssh would, and then calls `machine.add`.
- **This computer's terminals.** `spawn` is `shellSpawn`
  (`app/shell-host.ts`): it starts the app's shell (`go/shell/`, in the same
  wasm as the SSH layer) with a host object for the app's home, the core's
  calls, the SSH layer and the device key.
- **Clients.** The window's connection (`app/core-link.ts`) opens a link
  with `openHcLink`, which returns `core.connect()` at once: a machine
  still `connecting` joins the window when it connects, and the window
  shows its space again then. (Until 0.9.4 it waited at most 6 s for such
  machines, which kept the window blank for about 3 s at each start over
  Tailscale.) It opens again after a release or a cut, and the window
  then reads its terminals again and reattaches its views.

## This computer's terminals

`src/core/local.ts` ports the part of hc that runs a core's own terminals
(`terminals.rs`, `api.rs`'s `terminal_*`, `api/run.rs`, `viewers.rs`). A
terminal method with a bare address, or this core's own prefix, and
`terminal.run` without `on`, come here.

**[hc]** As hc:

- `terminal.run {argv?, line?, size?, name?, labels?, env?, cwd?, keep?,
  rm?, wait?}` gives the next `tN`. The program gets `TERM=xterm-256color`,
  `COLORTERM=truecolor` and `HC_TERMINAL_ID`. A program that cannot start
  is `spawn_failed`, "cannot start "X": No such file or directory (os error
  2)", hint "check the program name and cwd".
- `get`, `kill`, `rm` (a live terminal is `live`), `keep`, `label`, `read`,
  `send` (the text, then Enter), `keys`, `interrupt` and `wait` (exit,
  output, or timeout) answer as hc's.
- `terminal.attach` and its viewers: the size is applied by the leader, as
  `apply_size` does, with `SIZE_CONTROL` and `RESIZE` frames; input,
  automatic input, focus and facts frames are handled as hc handles them.
  When a terminal finishes, each viewer gets its end as JSON.
- The core's screen (`src/core/screen.ts`): each live terminal has one, as
  hc keeps a ghostty screen per terminal (`st.screens`), on the ghostty
  engine the window's views already run (Doriterm's
  `@doriface/ghostty-wasm`, from Doriterm's engine pool, so it shares their
  WebAssembly instances). A viewer's first paint is hc's
  (`viewers.rs` `first_paint`, ghostty-vt `paint_with_reflow`): `0x18`,
  hc's reset, up to `history` lines of history (none unless asked; the
  primary screen only), the screen with its cursor, modes and title, then
  win32 input mode off and any escape sequence still arriving. On the
  alternate screen, the primary screen and its history are painted first,
  then the alternate one, so the viewer has both when the program leaves
  it. A viewer with `size_control` keeps soft wraps as wraps. A viewer
  with resize notifications gets the new grid and then the screen at it
  (`queue_resize_paints`). `terminal.read` reads the screen and history,
  soft wraps joined; on the alternate screen, the screen only (`how:
  "screen"`, incomplete when history was asked for), where hc scrolls the
  program to stitch its history.
- `events.subscribe` and `terminal.list` put these terminals first, then
  the machines'; `server.status` counts them as `live` and `finished`.
- Finished terminals are pruned as hc prunes them: at most 500, kept 24 h.

**[hub]** For want of a process, a holder or hc's ghostty build in the core:

- hc's ghostty writes a screen back with its formatter; the WebAssembly
  engine has no formatter and no snapshot, so `screen.ts` paints from the
  engine's cells, rows and modes. What the engine does not expose is not
  painted: the pen at the cursor, the scrolling region, autowrap off,
  origin and keypad modes, tab stops, character sets, and modes 2031 and
  2048. The engine gives colors as RGB: its 16 colors are set to marker
  values and painted back as color numbers, so the viewer's theme colors
  them, as hc's formatter leaves the palette to the viewer.
- On the alternate screen the engine reads only that screen. The primary
  screen and its history are copied (as VT, from the engine's rows) just
  before a program switches to the alternate screen (modes 47, 1047 and
  1049), and painted from that copy; a resize meanwhile does not reflow
  it. hc paints them from a snapshot.
- History ends with `rows` line feeds before the screen, where hc sends
  `rows + 1`, which leaves one blank line in the viewer's history.
- History is 2 MiB of the engine's pages per terminal (hc keeps 5 MB):
  about 900 lines at 200 columns, 2000 at 90.
- A finished terminal keeps its text (the screen and 1000 lines, hc's
  `FINISHED_LINES`) and lets its engine go; hc keeps a snapshot on disk.
- The engine's own answers to the program's queries are dropped: the
  leading viewer answers them (automatic input), as before. hc's screen
  answers them itself and hides the queries from viewers.
- Without the engine (it failed to load, or a terminal's screen is not made
  yet), a new viewer's first paint is the terminal's recent output
  replayed, at most 512 KiB from a line's start, and `terminal.read` is
  that output without its escapes.
- A program has no pid (`pid: null`), and `kill` ends it at once with
  reason `killed`.
- The terminals end when the app does. At the next start, a kept terminal
  gets a new shell in place (`restarted`, as hc restarts a kept terminal
  after its holder was lost); others are finished with `holder_lost`.
- No status reports (OSC 7501), notes, parents or templates: no agent runs
  on this computer.
- The live folder, which hc reads from the foreground process, is the one
  the program last said with OSC 7 (`file://host/path`): the app's shell
  says it at each prompt. The record's `foreground` becomes `{pid: 0, name,
  argv, cwd}`, and the core sends hc's `foreground` event, so the window's
  folder for the pane, and Files, follow `cd`. `pid` is 0, not null:
  Doriterm's event check wants a number.

## Wire

### Frames and the Outbox

**[hc]** Frames are `[channel u32 LE][kind u8][len u32 LE][payload]`, at most
16 MiB of payload; a longer one ends the connection (`wire.rs:1-65`). Kinds:
DATA 0, CREDIT 1, CLOSE 2, RESIZE 3, FOCUS 4, FACTS 5, AUTOMATIC_INPUT 6,
SIZE_CONTROL 7 (`wire.rs:10-25`).

**[hc]** What the core sends to a client goes through an `Outbox`
(`wire.rs:163-357`), ported line for line:

- Control frames (channel 0, and every CLOSE from `close`) go before any
  stream byte. Past `MAX_CONTROL` (64 MiB) unsent, everything is dropped and
  the connection ends (`wire.rs:188-198`, `server.rs:345-348`).
- A stream starts with `WINDOW` = 256 KiB of credit (`wire.rs:200-212`). Ready
  streams take turns by channel number; DATA goes in chunks of at most
  16 KiB, its credit and the next size marker (`wire.rs:331-355`).
- `open_paused` and `resume`: an attach stream sends nothing until its reply
  is queued, so the reply always precedes the stream (`wire.rs:224-234`,
  `server.rs:617-625`).
- `data` past `MAX_PENDING` (4 MiB) drops the backlog and keeps the latest
  size marker; `data_lines` keeps the rest of a partly sent line, and the
  caller appends a `missed` line (`wire.rs:276-305`).
- `size_marker` pins a RESIZE or SIZE_CONTROL frame at the current end of
  the queued bytes; a SIZE_CONTROL marker at offset 0 is sent without credit
  (`wire.rs:250-256`, `336-347`).
- `close` drops the stream and queues CLOSE now; `finish` sends CLOSE once
  the queued output is out, or at once for an unknown channel
  (`wire.rs:258-274`). A finishing stream closes only when it is not paused,
  its queue is empty and no SIZE_CONTROL marker is ahead (`wire.rs:322-330`).
- Channel numbers on a connection start at 1 (`wire.rs:147-149`).

### A client connection

**[hc]** A connection starts in plain mode, one JSON-RPC message per line;
blank lines are skipped and each line is handled before the next
(`server.rs:197-261`). A parse error is answered with `id: null`, kind
`parse_error`; a message without `method` gets `invalid_request` "missing
method" with its id; a request without `id` gets no reply
(`server.rs:640-647`, `677-678`). A successful `hello` with `framed: true`
switches the connection to frames after its reply line; bytes already read
belong to the frame stream (`server.rs:258-264`).

**[hc]** `hello` (`api.rs:209-229`): a `generation` other than 1 fails with
`unsupported_generation`; a hello without one is accepted. The reply:

| Field | Value |
| --- | --- |
| `generation` | 1 |
| `version` | `0.1.23`, the hc version the port follows (`[hub]`: the client checks it against its floor, `protocol/src/hc-version.ts`) |
| `core` | the in-app core's `{id, name}` |
| `framed` | echoes `params.framed` |
| `methods` | *Local answers* lists them |
| `features` | `framed`, `attach`, `events`, `status`, `shell`, `resize_notifications`, `automatic_input`, `size_control` |
| `keeps_running_after_logout`, `logout_linger_user` | `null` |

**[hub]** The features leave out `restart_environment` (there is no
`server.restart`), `put_chunks` (no `terminal.put_begin` and its kin) and
`home` (`api.rs:17-29`). Each relay feature is still confirmed per attach.
**[hub]** A client's hello that carries `core` is not a peer here: the
in-app core accepts no cores dialing in, and treats every connection as a
client (hc: `remote/route.rs:35-70`).

**[hc]** In framed mode (`read_frames`, `server.rs:462-546`):

1. A frame on a relayed channel goes to the attach relay and nothing else
   (`remote/viewers.rs:192-196`).
2. DATA on channel 0 is a request. `$/cancelRequest` cancels one (below);
   every other request runs at once, beside the others.
3. CREDIT (4 bytes) credits that outbox stream; this is how event channels
   get credit.
4. CLOSE unsubscribes that event channel and answers an empty CLOSE, even
   for an unknown channel.
5. Any other frame is for a viewer of one of This computer's terminals
   (*This computer's terminals*).

The connection ends when the client's link closes, a write fails, or the
outbox overflows. Then its event subscriptions go, every relayed stream on
it is closed on its machine, and its calls are cancelled
(`server.rs:340-357`, `remote/viewers.rs:248-262`).

**[hc]** Cancellation (`server.rs:20-54`, `548-600`): `terminal.send`, and
`terminal.run` with `wait: true`, are cancelled cooperatively: a forwarded
call fails with `cancelled` "caller cancelled the request". `machine.exec`,
`terminal.put` and `terminal.wait` are aborted: no reply. A forwarded call
given up this way sends `$/cancelRequest` to its machine. Other methods
ignore `$/cancelRequest`. When the connection ends, every one of these is
cancelled.

**[hub]** In plain mode, `events.subscribe` fails with `needs_framed`
instead of turning the connection into a plain event feed (hc:
`server.rs:387-420`), and `terminal.attach` fails with `needs_framed` as in
hc. Clients of the in-app core are in the same page and say framed hello.

### Errors

**[hc]** An error is `{"code":-32000,"message":M,"data":{"kind":K,"hint":H}}`;
protocol errors use JSON-RPC codes with the hint "see `hc schema`";
`internal` uses -32603 and an empty hint (`rpc.rs:14-52`). An error from a
machine passes through as it came (`RpcError::from_json`, default kind
`internal`).

## Identity

**[hc]** `id` is 32 lowercase hex characters from 16 random bytes, made once
and kept (`server.rs:156-188`); `name` is a cleaned host name
(`server.rs:190-193`). **[hub]** The app's storage keeps the id; the name is
`clean_name` of the name the app gives. Each machine records the in-app core
as a peer under this id, so the id must never change.

## Machines

### The record and names

**[hc]** A machine is `{name, target, via, temporary, session, id, host,
version, keeps_running_after_logout, logout_linger_user}`, saved whole after
each change (`machines.rs:21-49`, `117-123`). **[hub]** `via` is always
false and `session` always null: the app's `openLink` decides how to reach
`target`.

**[hc]** Names (`addr.rs:6-26`, `terminals.rs:191-194`, `machines.rs:143-183`):

- `check_name`: 1-32 of `a-z 0-9 - _ .`, starting with a letter or digit,
  not shaped like a terminal id (`t` then `1-9`, then
  `0123456789bcdfghjkmnpqrstvwxyz` only).
- `clean_name`: lowercase, other characters to `-`, leading
  non-alphanumerics trimmed, 32 characters kept, else `local`.
- `free_name`: `check_name`, then not the core's own name or id or another
  machine's name: `name_taken` "\"x\" is already a machine here"
  (`api.rs:645-656`).
- `default_name`: from the target's host (`ssh://` and `user@` stripped, up
  to `:`, lowercased; an IPv4 address whole, else its first label), suffixed
  `-2`, `-3`, … while it is id-shaped or taken.
- `check_target`: not empty, not starting with `-`, no whitespace or control
  characters.

### Methods

**[hc]** `machine.add {target, name?, temporary?}` (`api.rs:658-726`):

1. Exactly one of `target` and `via`, else `invalid_params` "give either
   target or via". `target` is normalized with `ssh_target`
   (`user@host:22` becomes `ssh://user@host:22`, `machines.rs:127-140`) and
   checked.
2. The name: `free_name`, or `default_name`, else `invalid_params` "can't
   make a name from …".
3. A one-off probe: dial with hello `{}` (not framed), then hang up.
4. The machine's `id`, `host`, `version` and linger fields come from that
   hello. Its own id: `invalid_params` "… is this core". An id already added:
   `already_added`, as hc words it for the same or another target.
5. The name is checked again, the machine is saved, and its line is kept up.

**[hub]** `via` fails with `invalid_params` "this core reaches machines only
through the app's links"; `session` fails with `invalid_params` "this core
has no sessions on machines". Both would change the remote command, which
the app's link owns (`machines.rs:261-288`). hc's `--install`, `ssh -O exit`
on remove, and the Windows probe do not apply.

**[hc]** `machine.list` returns `{machines: [MachineView]}`
(`api.rs:751-764`). `machine.connect {machine}` restarts a machine's
supervisor unless it is connected, waits until it is no longer
`connecting` (at most 30 s) and returns its view (`api.rs:766-781`).
`machine.rename {machine, new_name}` checks the new name, renames the
mirror and saves (`api.rs:783-803`); relayed viewers are keyed by machine
id, so they keep working. `machine.rm {machine}` forgets the machine
(below) and returns `{removed}` (`api.rs:805-827`). An unknown name fails
with `machine_unknown` "unknown machine \"x\"", hint "machines: a, b" or "no
machines yet: hc machine add <ssh-target>" (`machines.rs:107-115`).

**[hc]** `MachineView` is the record plus `state` (`connecting`,
`connected`, `needs_login`, `needs_update` or `unreachable`), `since_ms`
(only when down) and `why` (only when unreachable) (`remote.rs:228-257`).
A state change sends no event; clients read `machine.list` and
`terminal.list`'s `machines`.

### Dialing

**[hc]** `dial_once` (`machines.rs:345-446`), over the link `openLink`
gives:

1. Send `{"jsonrpc":"2.0","id":1,"method":"hello","params":P}` and a newline;
   `P` is `{"generation":1}` plus the caller's params.
2. Skip lines that are not JSON with `id` 1 (a login banner). No reply in
   20 s: `unreachable` "cannot reach T: no answer within 20 s".
   **[hub]** The 20 s start before `openLink`, and an `openLink` that has
   not opened by then gets the same answer (its link is closed if it opens
   later). hc spawns ssh at once, so its 20 s cover ssh's own connect; a
   link that never opens must not leave the machine `connecting`. The
   oracle test found this.
3. A reply error of kind `unsupported_generation` becomes `incompatible`;
   any other error passes through. Every byte after the reply's newline is
   framed.

**[hub]** hc classifies a pipe that ends before the reply from ssh's exit
status and stderr: 127 or "herdr-core is not installed here" is
`hc_missing`; "Permission denied" with a method, or "Too many
authentication failures", is `needs_login`; anything else is `unreachable`
with stderr's last line (`machines.rs:290-308`, `381-425`). A `ByteLink`
has no stderr, so the port classifies what it has: an error from `openLink`
or the link's close error, by its `kind` property if it has one (the app
may set `needs_login`, `hc_missing` or `unreachable`), else by the same
words in its message, and "status 127" as `hc_missing`. An SSH
authentication failure the app reports as plain text ("unable to
authenticate") also counts as `needs_login`, so a bad key backs off as slowly
as hc's.

**[hc]** The keep-up dial says `{"framed":true,"core":<this core>,
"calls_you":<machine name>,"features":<features>}` (`remote.rs:324`). The
machine then records the in-app core as a peer and serves it only its own
terminals and documents (`here_only`, `events.rs:33-35`, `api.rs:292-294`).

### The supervisor

**[hc]** `supervise` (`remote.rs:302-387`), from `start_all` at start and
from `keep_up` after an add or `machine.connect`; `keep_up` replaces a
running supervisor and sets `connecting`:

| Dial result | Effect |
| --- | --- |
| Another core's id answers | `unreachable` "a different core answers there (\"<id>\")" |
| Success | Both backoffs reset; a new `version` is saved; the line is held; then `connecting` and an immediate redial |
| `needs_login` | `needs_login`; sleep 120 s, then 300 s, then 600 s; redial |
| `incompatible` | `needs_update` |
| Any other error | `unreachable`, `why` = its message |

After a down state other than `needs_login` it sleeps a backoff that starts
at 250 ms and doubles to 30 s. `since_ms` is set when a machine first goes
down and kept while it moves between down states.

**[hc]** While a line is up (`hold`, `remote.rs:402-593`):

- It calls `server.status` (2 s deadline) every 3 s and keeps the linger
  fields; it ends the line once the machine is removed (`remote.rs:389-399`).
- It gives the line up after `machine_timeout + heartbeat` = 45 s without a
  byte (`remote.rs:434-456`). The port measures wall time, so a throttled
  timer in a hidden page only fires late, never early.
- Requests from the machine (a peer may call back `terminal.send`, `.get`,
  `.read`, `.wait` on parents here) are answered `denied` "{m} may only
  reach the terminals here that started its own"; notifications (`notes`,
  `$/cancelRequest`) are dropped (`remote.rs:830-912`). The in-app core has
  no terminals, so no parent here ever matches.

When the line ends: the machine becomes `connecting` (if this line is still
its line), pending calls fail with "lost the line to x during the call",
and each relayed viewer gets the lost notice (*Attach relay*).

## Routing

**[hc]** `route` (`remote/route.rs:251-288`):

- `terminal.run`, `machine.exec`, `file.read`, `file.write`, `file.edit`,
  `doc.get` and `doc.set` go by `on`. Without `on` they are local. With it,
  `on` is removed and resolved: the core's own id or name is local, a
  machine's name or id is that machine, anything else is `machine_unknown`.
- `terminal.attach`, `.get`, `.kill`, `.rm`, `.label`, `.keep`, `.read`,
  `.send`, `.keys`, `.interrupt`, `.wait` and `.put` go by `terminal`'s
  prefix, split at the first `/`, when `children` is null
  (`remote/route.rs:212-225`). A bare address is local; for `m/t3` the
  call goes to `m` with `terminal: "t3"`.
- Everything else is local.

**[hub]** hc rewrites a routed call's `caller` to `<core id>/<caller>`
(`remote/route.rs:282-286`). The port deletes `caller` instead: it has no
terminals for a caller to be, and a parent on the in-app core would only
make the machine send back callbacks and notes it then refuses.

**[hc]** Deadlines (`deadline_for`, `remote/route.rs:338-356`), with
`machine_timeout` = 30 s: `machine.exec` gets `machine_timeout +
clamp(timeout ?? 60, 0, 600) s + 5 s`; others get `machine_timeout`, plus
60 s for `terminal.run` (template readiness), plus `clamp(timeout ?? 180,
0, 86400)` s when the call waits (`terminal.wait`, or `wait: true` on
`terminal.run` or `terminal.send`). `terminal.send` has no deadline over the
line (`remote/run.rs:95`).

**[hc]** `forward_once` (`remote/run.rs:90-121`): a run gets
`die_with_parent = outlive_parent != true`; it waits for the machine's line
(below); a run that asks the machine to pick a shell fails with
`needs_update` when the machine lacks `shell`; an `unknown_method` reply
becomes `needs_update` "x's hc is older and has no M"; the reply's addresses
are localized, except for `doc.*`.

**[hc]** `line` (`remote/route.rs:290-333`) waits while the machine is
`connecting`, at most 30 s, then fails by state: `needs_login`:
`unavailable` "x needs a login typed by a person"; `needs_update`:
`needs_update` "x's hc speaks another protocol generation"; `unreachable`:
`unavailable` "x is unreachable: why"; still connecting: `unavailable`
"still connecting to x".

**[hc]** A call over the line (`Line::call_into`, `remote.rs:139-210`) takes
the next id (the hello is 1, calls start at 2). A request over 16 MiB fails
with `invalid_params` "too big to send to x (16 MB at most)". A closed line
fails at once with "lost the line". It races the caller's cancel, its
deadline (`unavailable` "x didn't answer within N s") and the reply. A call
given up before its reply sends `$/cancelRequest` for its id.

**[hc]** `forward_waiting` (`remote/route.rs:366-426`): a waited call that
loses its line (except `terminal.send`) waits for a redial and waits again,
until its deadline. A waited run carries the label `hc.run` with a random
mark, is found again by it (`terminal.list {all, labels}`), and its reply is
rebuilt from `terminal.get` and `terminal.read {lines: 1000}`.

**[hc]** `terminal.put` goes whole with `forward_once` when the machine
lacks `put_chunks` (`remote/put.rs:32-40`). **[hub]** The port always sends
it whole: the piecewise lane keeps big pastes from holding up typing, and
can be ported if that shows.

**[hc]** Localization (`remote/route.rs:466-500`) rewrites every string
under `address`, `parent`, `terminal`, `from` or `removed`, at any depth: a
bare `s` becomes `m/s`; `p/rest` where `p` is this core's id or name becomes
`rest`; `p/rest` where `p` is a machine's id becomes `<its name>/rest`;
anything else stays.

**[hc]** `terminal.list` (`api.rs:291-333`) asks every machine at once, each
bounded by 3 s, drops the ones that fail, concatenates `terminals`, sums
`hidden_finished`, and adds `machines` (each `MachineView`). The params go
out as `{all, labels}`.

## Events

**[hc]** `events.subscribe {terminal?, children_of?, labels?, docs?}`
(`api.rs:606-643`, `events.rs`): `terminal` and `children_of` are kept when
their prefix is a machine's name, and otherwise resolved locally, which on
the in-app core fails (`not_found`, or `machine_unknown` for an unknown
prefix). The reply is `{seq, terminals, channel}`; the channel is a stream
on the client's outbox. Every 15 s the core queues
`{"jsonrpc":"2.0","method":"heartbeat","params":{"seq":S}}` on it when
nothing is queued there (`server.rs:422-441`).

**[hc]** The filter (`events.rs:23-75`): a record matches on `address`,
`parent` and every label; a document event reaches subscribers that named
it (a trailing `*` is a prefix), or every subscriber that named nothing and
selected no terminal. Naming documents alone gives empty terminal
snapshots.

**[hc]** Delivery (`events.rs:187-242`): each event takes the next `seq`.
A terminal event reaches a subscriber that matches the record now or
matched it before; a subscriber it newly matches gets `data.record`. Past
`MAX_PENDING`, a subscriber gets `{"method":"missed","params":{seq,
terminals}}` with a fresh snapshot of its filter instead.

**[hc]** The mirror of each machine (`remote.rs:402-828`):

- Once a line is up, the core calls `events.subscribe {}` there. Its reply
  replaces the mirror (`mirror_replace`) and, when it has a channel, sends
  `missed` with a fresh snapshot to every subscriber that wants documents
  (`documents_missed`, `events.rs:244-274`), so clients refetch documents on
  every reconnect (`schema/README.md:242-248`). A failed subscribe empties
  the mirror.
- Event lines on that channel are credited back at once. `event` updates
  the mirror; a machine's `missed` replaces it and sends `missed` here with
  this core's seq; anything else is ignored.
- `mirror_replace` keeps only objects whose `address` is a bare terminal
  id, localizes them as `m/tN`, and delivers `removed` for each record that
  went and `created` for each new or changed one.
- `mirror_event`: a `doc` event without `machine` becomes this core's
  `{"type":"doc","data":{name,version},"machine":"m"}`; one with `machine`
  is from a third core and is dropped. Other events need a bare `terminal`.
  `created` and `restarted` need object data and replace the record;
  `removed` drops it; other types update a record that exists, as
  `schema/README.md:158-171` says (`apply`, `remote.rs:802-828`).
- `machine.rename` delivers `removed` under the old addresses, then
  `created` under the new ones; `machine.rm` delivers `removed` for each
  record. A dropped line keeps its mirror until the next replace.

**[hub]** hc caps a mirror at 1024 terminals and 4 MiB, and a line of
events at 1 MiB, only for Home machines (`remote.rs:603-605`). The port
applies the caps to every machine: a browser tab has less memory than a
core, and a machine within the caps is unaffected.

## Attach relay

**[hc]** `attach` (`remote/viewers.rs:144-189`): the line, then
`negotiate_size` (`size_control` and `resize_notifications` forced false
when the machine lacks them), a new channel here opened paused, and
`terminal.attach` there. The reply maps the machine's channel to the viewer
before the caller wakes (`take_reply`, `remote.rs:102-120`). On success the
reply's `resize_notifications` is `observe && asked && confirmed`,
`size_control` is `asked && confirmed`, and `automatic_input` is
`machine's feature && confirmed`; the channel becomes this core's, the
reply is localized, and the stream resumes once the reply is queued. On
failure the channel is closed.

**[hc]** From the machine (`remote.rs:515-546`): DATA goes to the viewer's
outbox stream; a RESIZE (4 bytes) or SIZE_CONTROL (5 bytes), whichever
kind the stream negotiated, becomes a size marker; CLOSE removes the viewer
and finishes the stream with the machine's reason, after its output.

**[hc]** From the viewer (`relay_in`, `remote/viewers.rs:191-245`): CLOSE
closes there and here at once, dropping queued output. DATA, a resize or
`FOCUS 1` from a non-observer marks it active (and resends a size a
reattach left pending). RESIZE and FACTS (with `size_control`, its `size`;
other keys into `display`) update the stored params. CREDIT also credits
this core's stream. Every frame then goes verbatim to the machine; while
the line is down it is dropped ("typing into a gap is lost, not queued").

**[hc]** When a line drops, viewers stay open and each gets
`\x18\r\x1b[0m\x1b[2K` and the first of `[line to m lost; reconnecting...]`,
`[line lost]`, `lost` or `!` that fits its width (`remote.rs:566-601`).

**[hc]** `reattach` (`remote/viewers.rs:25-114`), when a new line is up:
viewers with `size_control` first, newest first, then the others, oldest
first. Each attaches again with `history: 0`, `resumed: true` and a
negotiated size; a reattach that loses a feature it had is refused
(`resize notifications lost`, `size control lost`) without mapping the
stream. On success it applies sizes and display facts missed meanwhile,
unless a newer viewer of that terminal is in control. A viewer that lost
`automatic_input` is closed both ends. On failure the viewer is closed:
`{"reason":"size_control_lost"}`, empty, or (for any other error) after
its queued output.

## Documents

**[hc]** `doc.get` and `doc.set` with `on` go to that machine; the reply
comes back unlocalized (`remote/run.rs:119-120`).

**[hc]** Without `on`, the in-app core keeps its own (`api/doc.rs`):
`doc.get` returns `{value, version}` or `{value: null, version: 0}`;
`doc.set` checks the name, refuses more than 1 MiB of JSON, fails with
`conflict` "document \"n\" is at version C, not V" when the version is
stale, stores `version + 1`, saves every document, restores the entry and
fails with `internal` if saving fails, and delivers a `doc` event. Saving
goes through the app's storage. Doriterm keeps its machine order
(`doriface`) and its other UI documents there.

## Local answers

The in-app core answers these itself:

| Method | Answer |
| --- | --- |
| `hello` | *A client connection* |
| `machine.add`, `.list`, `.connect`, `.rename`, `.rm` | *Machines* |
| `doc.get`, `doc.set` without `on` | *Documents* |
| `events.subscribe` | *Events*; the snapshot holds mirrored terminals only |
| `terminal.list` | This computer's terminals, then the machines' |
| `server.status` | `{core, version, pid: 0, uptime_ms, holder: null, holders: [], live, finished, installed_by: null}` and null linger fields, `live` and `finished` counting This computer's terminals. **[hub]** There is no process to name. |
| `templates.list` | **[hub]** `{templates: []}`: templates live in each machine's config, and hc does not route this call. |
| `terminal.run` without `on` | This computer's terminals |
| `machine.exec`, `file.*` without `on`; `terminal.put` to one of This computer's terminals | **[hub]** `needs_target` "this computer runs terminals only; name a machine with on", hint "machines: a, b" (without `spawn`: "this core has no terminals or files of its own; name a machine with on") |
| A terminal method with a bare address, or this core's own prefix | This computer's terminals; an unknown one is **[hc]** `not_found` "no terminal \"t7\"", hint "see `hc ls --all`"; a malformed address is `invalid_params` "bad terminal address" (`addr.rs:28-45`, `terminals.rs:332-342`) |

The methods listed in hello: `hello`, `server.status`, `templates.list`,
`terminal.run`, `.list`, `.get`, `.kill`, `.rm`, `.keep`, `.label`, `.read`,
`.attach`, `.send`, `.wait`, `.keys`, `.interrupt`, `.put`, `machine.exec`,
`file.read`, `file.write`, `file.edit`, `doc.get`, `doc.set`,
`events.subscribe`, `machine.add`, `.list`, `.connect`, `.rename`, `.rm`.
**[hub]** Any other method is `unknown_method`: `server.stop` and
`server.restart` (the in-app core stops with the app), `home.*`, the
`terminal.put_*` pieces, `$/orphaned`, and `rpc.discover` (the 136 KB
OpenRPC document would have to be kept in step; no client calls it).

## Timing

hc's constants, overridable in tests through `timing`: machine timeout
30 s (`config.rs:69-71`), heartbeat 15 s (`server.rs:382-385`), reconnect
backoff 250 ms to 30 s (`remote.rs:259-261`), login backoff 120, 300 and
600 s, hello 20 s, status poll 3 s, template readiness 60 s, wait 180 s.

## Not ported

Peers dialing in (`remote/peers.rs`, `peer_joined`, `from_peer`,
`reply_in`, `tell_peer`, `$/orphaned`), notes and callback grants
(`RunGrant`, `afar`), Home (`home.rs`, `machines/home.rs`), ssh itself
(`via`, `session`, `install`, `machine update`, `login`, ControlMaster, the
Windows probe), holders, screens and processes, and `HC_*` environment
overrides. Each exists for processes on this core, which runs only the app's
shell (*This computer's terminals*), or for ssh, which the app's link
replaces.

## Differences found by the oracle test

`tests/core/oracle.test.ts` makes the same calls against a real hc acting
as a hub (an isolated hc that added the same two machines with
`hc machine add --via`) and against the in-app core, and compares replies,
events and streams with ids and times normalized. What it found is
recorded here.

Run against hc 0.1.23 as released (`hc --version`), on 2026-12-04. The
test normalizes core and machine ids, numbers named `*_ms`, `seq`, `pid`
and `since`, scratch paths and `127.0.0.1` ports, `target`, and `via` (the
hub reaches its machines by a command, the in-app core by an ssh target).

**Equal.** Every call through a machine: `machine.list`; `terminal.run`
with `on`; `terminal.list`, also by label; `terminal.get` by machine name
and by machine id; `send`, `read`, `label`, `keys` and `wait`;
`machine.exec`; `file.write`, `file.read` and `file.edit`, and their errors;
`doc.get` and `doc.set` on a machine and on the core, with their conflicts
and bad names; `machine.add` with a taken or bad name; `machine.rename`, and
the terminals under the new name; `terminal.attach` and its echo and resize;
`kill`, `rm` and `machine.rm`. Also every error checked: `machine_unknown`,
`not_found`, `name_taken`, `invalid_params` with serde's wording,
`unknown_method`. The events a client hears, in order, are the same too
(`created`, `foreground`, `labels`, `doc`, `removed` and `created` on a
rename, `size`, `finished`, `removed`).

**Different, by design:**

| What | hc as a hub | In-app core | Why |
| --- | --- | --- | --- |
| `hello` `features` | has `restart_environment`, `put_chunks` | has neither; has `size_control` | **[hub]** neither is served here (*A client connection*). `size_control` is in `0b968a2f4218`, not yet in the 0.1.23 release; each attach still confirms it with the machine, which a 0.1.23 machine does not. |
| `hello` `methods` | also `server.stop`, `server.restart`, the `terminal.put_*` pieces, `rpc.discover` | without them | **[hub]** *Local answers*. |
| `server.status` `core.name` | the host's name | the app's (`startCore`'s `name`) | each core's own name; the rest is equal once `pid` and `uptime_ms` are normalized. |
| `terminal.run`, `machine.exec`, `file.*` without `on` | runs on the hub | `needs_target` | **[hub]** nothing runs on the in-app core. |
| `terminal.get` or `wait` on a bare or core-named address; `terminal.list`'s `terminals` and `hidden_finished` | the hub's own terminals | `not_found`; none | the same: it has no terminals. |
| `why` of an unreachable machine | "cannot reach `<ssh command>`: `<ssh's stderr>`" | "cannot reach ssh://host:port: `<the link's error>`" | the link's own words; state, `since_ms`, the error kind and the message around `why` are equal. |

The two rows on calls without `on` and on bare addresses predate This
computer's terminals: the oracle test runs the in-app core without `spawn`,
as recorded. With `spawn`, those calls reach This computer's terminals
(`tests/core/local.test.ts`).

**Found and fixed.** A dial whose `openLink` never settled left the machine
`connecting` and every call to it waiting (*Dialing*). The test's own TCP
carrier also failed to report a refused connect; both are fixed.

**Source and release.** herdr-core `0b968a2f4218` is four commits past the
`v0.1.23` tag: it adds streamed size changes (`size_control`), cancelling
waits whose callers disconnect, a history fix for `terminal.read`, and Home.
The port follows the commit; the machines it meets today run the release.
Where the two differ on the wire, the per-attach confirmation decides
(*Attach relay*).
