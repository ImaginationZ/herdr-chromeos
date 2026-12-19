# Milestone evidence

## M0: skeleton

Done 2026-11-30 on the dev machine. Doriterm pinned at v0.1.32; `apps/web` builds
with bun 1.4.5; `node scripts/build-iwa.mjs --sign` makes
`dist/herdr-chromeos.swbn` (Web Bundle ID
`cggpq5katgm7mxghizhrjbjkbcnbhjkjhlt2heehivogg2zd24oaaaic`, signing key in
`~/.config/herdr-chromeos/`, not in the repository). Not yet installed in
native Chrome.

## M1: HP Chromebook platform check

Done 2026-11-30 with the owner, recorded in `ImaginationZ/ovis-chromeos`,
`docs/milestones.md`: Chrome 158.0.8127.98; the published browser-ssh bundle
does not install ("Primary URL must not be present"), so this project's
bundles carry none; a signed probe IWA's Direct Sockets reach `github.com:22`
and the dev machine's sshd on `127.0.0.1:2223`. ChromeOS does not forward port
2222. The update manifest path: 0.4.0 installed from the release's
update manifest URL in `chrome://iwa-dev` (the owner, 2026-12-05); an update
through it is not seen yet. The same day 0.4.0 added the dev machine at
`localhost:2223` through Add machine, with a new device key, and connected (the owner).

## M1.5: checks before building

Read 2026-11-30 (`docs/doriterm-audit.md`, `spike/ssh-exec-link.ts`):

1. **IWA content security policy.** Stock `apps/web` under the IWA's policy
   in Playwright's Chromium: one violation, the service worker registration,
   which `main.tsx` skips outside http(s). With `app/trusted-types.js`, the
   whole app, a live terminal included, runs with no violation
   (`tests/e2e/iwa.ts`).
2. **Several machines.** One `HcConnection` per `ByteLink`; three on one SSH
   connection work (`tests/ssh-link.test.ts`). Doriterm's mesh view needs
   its host mesh; hc's own machine list is the cheaper route (M3).
3. **Entry point.** One seam (`patches/0001`) and an entry of our own
   (`app/boot.ts`); no pairing or relay code runs.
4. **Layout.** Doriterm reads and writes hc's shared `herdr-app` document.
5. **SSH implementation.** See DESIGN.md.

## M2: one target

Automated, 2026-11-30, on the dev machine:

- `bun test`: Doriterm's `packages/client` through the WebAssembly SSH layer
  to `go/cmd/testsshd` (a real, isolated `hc connect`): hello, run, attach,
  first paint, typed output, resize, kill; three connections on one SSH
  connection; host key fails closed; wrong key refused; a dropped socket
  closes the link with an error; writes after close throw; probe.
- `go test ./...` (`go/sshlink`, 14 tests and one against a real target:
  hc's hello through the dev machine's sshd with the `hc connect`-only key).
- `bun tests/e2e/iwa.ts`: the test build in Playwright's Chromium under the
  IWA's policy, through a same-origin relay standing in for Direct Sockets:
  setup, first-use host key confirmation (the fingerprint matches), Doriterm's
  UI lists the target's terminal, its output is drawn, the key is pinned; no
  CSP or Trusted Types violation.

In native Chrome, with the owner, 2026-11-30: `dist/herdr-chromeos.swbn`
(build of `82ae207`, Doriterm v0.1.32) installed on the HP Chromebook
(Chrome 158) and connected to the Chromebook's own Linux over Direct Sockets
(`127.0.0.1:2223`, the `hc connect`-only key, the host key confirmed once):
Doriterm's UI showed the owner's own hc session, with the agents in the
sidebar.

Typing and Doriterm's voice input reach the attached terminal: the owner
wrote to the agent on the dev machine (Claude Code in an hc terminal) from the app.

Still to confirm in native Chrome: reconnecting after lid close and a
network change (M3).

## M3: two targets and an update

A second machine over ChromeOS's owner tier VPN, with the device key
(DESIGN.md, *Credentials*), with the owner, 2026-12-03: the app (0.2.0) on
the HP Chromebook connected to that machine's port 22, by its name on that
VPN, over Direct Sockets; the app adds no network of its own.

Updates installed over it (0.2.1 to 0.3.0, `chrome://web-app-internals`)
kept the device key: that machine kept accepting it (the owner, 2026-12-03).

The terminal drew soft after a scroll and sharp again after a touch with
Doriterm v0.1.32, only in the terminal, while Doriterm in a Chrome tab drew
sharp; with Doriterm v0.1.35 (app 0.3.0) it draws sharp (the owner,
2026-12-03). Builds 0.2.2 to 0.2.5 tried fixes in this project (a hinted
font, snapping the scroll position, a diagnostic panel, forcing WebGL); none
helped, and all were removed.

Still to confirm: switching between two machines; recovery after lid close
and a network change in native Chrome.

## M5: the Herdr app's interface

### Step 2: the app on the in-app core

Automated, 2026-12-04, on the dev machine (branch `core-in-app`, not yet
installed on the HP Chromebook). Doriterm's interface runs on the in-app core:
`window.doriface.openHcLink` opens a link to the core, and the core holds a
line to each saved machine over SSH with the device key (`app/session.ts`,
`app/machine.ts`).

- `bun run test`: 89 tests in 10 files pass, among them
  `tests/machine.test.ts`: host key pinned once, a declined key not
  pinned, a changed key refused without asking; one SSH connection per
  machine for its lines, closed once none is left; a dropped connection
  connects again; a machine added and its terminals listed under its name;
  release closes the lines and Doriterm's links, which wait for resume; an
  attempt given up while released opens nothing; a wake's check keeps a
  live connection and closes the client links after a dead one; a key the
  machine does not accept fails the add and makes a saved machine
  `needs_login`.
- `bun tests/e2e/iwa.ts`, six steps, no CSP or Trusted Types violation:
  1. The first run: the setup screen, the device key's line authorized,
     the host key confirmed once; Doriterm shows the machine's terminal.
  2. A relaunch connects with no setup screen and no host key question.
  3. A second testsshd from Add machine (its own host key confirmed):
     both machines in Doriterm's sidebar, each terminal drawn from its own
     machine.
  4. Hidden past the release time: both SSH connections let go, no new one
     while hidden; shown again, both come back and both terminals draw.
  5. A machine whose `authorized_keys` lost the line: on launch, a card
     with the line and Try again; after the line is back, Try again
     connects.
  6. An update from 0.3.0's data (its machine and pin in localStorage, its
     key in IndexedDB version 1): no setup screen and no host key
     question; the database is version 2 with the key kept, the machine
     saved as `ssh://tester@<address>` and its pin in the core's store; a
     relaunch does not add it again.
- `bun tests/e2e/sleep.ts` (20 s sleeps): the line typed on waking arrives
  once in each case; short sleep 0.1 s with no new socket, network change
  0.4 s, silently dead socket 5.1 s.
- `bun tests/e2e/power.ts --query '&hiddenReleaseMs=3000'`: no socket open
  while released, one again 0.5 s after being shown.

**On the update from 0.3.0** the owner should see no setup screen: the app
adds 0.3.0's machine to the in-app core under the name of its host's first
label (for example `server`), with the pinned host key, and Doriterm shows it as a
machine group. If the machine cannot be reached then, the setup screen
shows its saved values and the error; Connect tries again. 0.3.0's
localStorage entries are left in place, and read no more once a machine is
saved. Doriterm also lists the in-app core itself (`herdr-chromeos`, no
terminals) as a machine with New space there, which cannot work: the in-app core runs
no terminals (`needs_target`). The ported sidebar leaves it out (docs/herdr-parity.md,
deviation 2).

### Step 7: the app's SSH as OpenSSH

Automated, 2026-12-04, on the dev machine (branch `ssh-home`, not yet installed
on the HP Chromebook). The app's SSH resolves targets with `~/.ssh/config` and
checks host keys with `~/.ssh/known_hosts`, both in the app's home
(docs/ssh-home.md).

- `bun run test`: 119 tests in 11 files pass. `tests/ssh-home.test.ts`
  (28): the home's paths, compare-and-swap writes and read-only reader; the
  device key's `.pub` line and its handle, with no byte of an extractable
  test key's private half in any encoding; ssh_config's words, targets,
  `Host` patterns with `*`, `?` and `!`, first match per keyword, the
  target's user and port first, global lines, `Keyword=value` and `%h`,
  skipped keywords and `Match` blocks, `Include` (relative, `~`, patterns,
  in a block, 16 deep), the missing user and the other `IdentityFile`
  errors, the named Hosts; a typed target's `Host` (its alias, kept on a
  second add, `-2` beside an existing Host, before a `Host *`, through an
  alias); known_hosts names, writes, OpenSSH's lines (lists, patterns,
  hashed names, markers), and the pins moved in as pin lines and turned
  into keys. `tests/machine.test.ts` now runs on a home: the key written
  once and not asked again, a changed key and a changed pin refused, the
  pinned key passing, a typed machine added as a `Host`, and an older
  `ssh://` target still connecting.
- `bun tests/e2e/iwa.ts`, seven steps, no CSP or Trusted Types violation:
  the first run writes `Host 127.0.0.1` and its known_hosts line, and the
  page's home reader shows the device key's two files and cannot write;
  Add machine's second machine is `Host 127.0.0.1-2`; the update from
  0.3.0 ends at database version 3 with its machine as a `Host` and its
  pin as a known_hosts line, with no question; the update from version 2
  (e4899ed's data) keeps its `ssh://` machine and its pin, with no
  question, and a relaunch changes nothing.
- `bun tests/e2e/sleep.ts` and `bun tests/e2e/power.ts` pass as before.

### Steps 4 and 5: boot integration and Add machine

Automated, 2026-12-05, on the dev machine (branch `herdr-boot`, not yet installed
on the HP Chromebook). The IWA draws herdr-app's window (`src/workspace/` over
`src/herdr/` over the in-app core) instead of Doriterm's `apps/web`, and
machines are added through herdr-app's own `machine-add`.

- `bun run test`: 222 tests in 20 files pass. `tests/machine.test.ts`: a
  first-use host key is asked with no connection held, then connected
  again with the key known; a key not trusted fails with nothing written.
  `tests/workspace/patches.test.ts`: patch 0003 applies to the copy.
  `tests/workspace/size-control.test.ts`: two screens in Chromium on a
  scripted machine that leads as herdr-core does; a fresh attach leads,
  typing claims the lead, a screen that does not lead changes only its
  preference, the first focus and a reattach claim nothing, and no view
  sends a resize.
- `bun test tests/kit tests/herdr tests/workspace`: 115 tests in 10 files
  pass.
- `node scripts/csp-check.mjs dist/iwa`: no findings.
- `bun tests/e2e/iwa.ts`, eight steps, no CSP or Trusted Types violation:
  1. The first run: Add machine opens; the typed `tester@host:port` asks
     the host key in the page (the fingerprint matches), then shows the
     refused device key's line; the line appended to `authorized_keys`,
     Try again adds the machine. `~/.ssh/config` has its `Host`,
     `known_hosts` its line; a shell in a new space runs a command there.
  2. A relaunch asks nothing and shows the space again.
  3. A second machine from the sidebar's machine menu (`Host
     127.0.0.1-2`, its host key asked): each shell's output is on its own
     machine only.
  4. Hidden past the release time: both SSH connections let go, none
     opened while hidden; shown again, both back and both shells work.
  5. A machine that lost the key's line: the sidebar says it does not
     accept this app's key, with the line and Try again (patch 0003);
     after the line is back, Try again connects.
  6. The update from 0.3.0's data and 7. from version 2's: nothing asked,
     the database at version 3 with the key kept, the machine kept, its
     pin a `known_hosts` line; a relaunch changes nothing.
  8. Two screens on one terminal: the machine's hc (0.1.23) lacks
     `size_control`, so both attach without it and the last screen to
     resize sets the size.
- `bun tests/e2e/sleep.ts` (20 s sleeps), on a space's shell: the line
  typed on waking arrives once in each case; short sleep 0.2 s with no new
  socket, network change 0.2 s, silently dead socket 5.2 s.
- `bun tests/e2e/power.ts --seconds 5 --query '&hiddenReleaseMs=1500'`: no
  socket while released, one again and output flowing 0.7 s after being
  shown.

**On the update from 0.3.0** the owner sees no question and no Add
machine: the window opens on 0.3.0's machine, a `Host` in the app's
`~/.ssh/config` named by its host's first label, with its pinned key moved
to `known_hosts`. If the machine cannot be reached on that first launch,
its `Host` is written all the same and Add machine opens with it in its
list, so one click adds it once it answers. **On a first run** Add machine opens at
start; herdr-app opens its welcome frame there, which is not ported.

### Step 5: Settings, the palette, the welcome and What's new

Automated, 2026-12-05, on the dev machine (branch `herdr-settings`, not yet
installed on the HP Chromebook). herdr-app's own frames run in the window on
`src/kit/` over the herdr module, with patches 0004 to 0010
(docs/herdr-parity.md, *Mod patches*).

- `bun run test`: 230 tests in 20 files pass.
  `tests/workspace/patches.test.ts`: patches 0004 to 0010 apply to the copy
  and make their changes.
- `bun test tests/kit tests/herdr tests/workspace`: 123 tests in 10 files
  pass. `tests/herdr/e2e.test.ts` adds eight on a third screen over the
  in-app core with two machines: the welcome on a first install (its four
  pages, no This computer, no feedback line or Herdr 98 card, Ctrl ⇧ P, the
  header drags it, Escape records `skipped`, the next start opens nothing,
  `update-notes.json`); Settings as herdr-app's dialog (880 wide), its
  sections Look, Machines, Alerts and Updates (no Privacy, no Send feedback,
  no herdr-core group, Herdr 0.3.0 and What's new); Look's zoom (the layers
  drawn at 110%), the font list (Geist, Geist Mono, JetBrains Mono,
  monospace), a font, its size and the appearance, each in `settings.json`
  and applied at once, then back; a machine renamed and removed over the
  in-app core; `~/.ssh/config` edited, refused when it changed meanwhile
  (the draft kept), reloaded and saved; the palette (no feedback, updater
  or quit commands; Enter runs Settings); What's new with 0.3.0's notes.
- `node scripts/csp-check.mjs dist/iwa`: no findings.
- `bun tests/e2e/iwa.ts`, nine steps, no CSP or Trusted Types violation:
  - Step 1, the first run: the welcome opens; its Add a machine opens Add
    machine, the host key and the refused key's line are asked as before,
    and the welcome lists the machine added.
  - Step 4, new: Settings from the sidebar's gear lists both machines, edits
    and saves the app home's `~/.ssh/config`, and a font size from it shows
    in the open terminal.
  - Step 6, a machine that lost the key's line: Settings shows the line and
    Try again too (patch 0006).
  - Steps 7 and 8, the updates from 0.3.0 and version 2: the welcome once.
  - The other steps as before.
- `bun tests/e2e/power.ts --seconds 5 --query '&hiddenReleaseMs=1500'` and
  `bun tests/e2e/sleep.ts` pass as before.
- The Herdr app 0.1.20 in its reference container (docs/reference.md),
  compared by sight: the welcome, Settings' Look, Machines and Updates and
  What's new match in layout and text, but for the deviations; the
  reference shows This computer, Privacy, Send feedback and the herdr-core
  group.

**On the update from 0.3.0** the owner sees the welcome once, as herdr-app
shows it on a first install, over the window with 0.3.0's machine; its ×
or Escape closes it for good. **On a first run** the welcome opens, and its
second page's Add a machine opens Add machine.

### Step 6: the panels, worktree, agents and new-menu

Automated, 2026-12-05, on the dev machine (branch `herdr-panels`, not yet
installed on the HP Chromebook). herdr-app's `files`, `changes` and `worktree`
run unchanged, with no patch (docs/herdr-parity.md, *The panels*).

- `bun run test`: 255 tests in 22 files pass.
- `bun test tests/kit tests/herdr tests/workspace`: 148 tests in 12 files
  pass. `tests/herdr/panels.test.ts` adds 13 on a testsshd machine whose
  home holds a git repository with a change, a deletion and a new file
  (`tests/herdr/fixtures/proj.sh`):
  - Files' tree with folders first, git marks M and A, and the 368 px
    panel.
  - Its read-only viewer, with the mod's six syntax colors, the terminal
    font and numbered lines.
  - Changes' three files, `+7 −5`, and old.txt's diff opened first.
  - main.js's 16 diff rows in `v_virtual_list`, in red and green.
  - A 400-line diff, drawn on screen only, that scrolls to its end.
  - Commit: git's refusal with no identity, then a commit on the machine.
  - worktree's New from the space menu, with `worktrees.directory` from
    `appHome()`. The checkout, its branch and a space there.
  - worktree's Open: two checkouts, a filter, and Enter shows the space.
  - worktree's Remove: the space closed, the checkout deleted, the branch
    kept, and the main checkout refused.
  - `new-menu`: the machine's agents, from its login shell.
  - A stand-in for Claude Code that reports over OSC 7501: Working with
    the spinner, then Needs you with its tab's dot, and the `agents` sort
    menu.
  - The welcome's page 3: the panels picked are the tab row's buttons, and
    one turned on shows.

  `tests/kit/syntax.test.ts` (9) checks the tokenizer's names on a file per
  language family against the Herdr app's viewer. The kit's probes add
  `v_virtual_list`, the read-only `Editor`, and the runtime rules
  (`localeCompare`, an await resuming as its copy, kept spaces).
- `node scripts/csp-check.mjs dist/iwa`: no findings.
- `bun tests/e2e/iwa.ts`: ten steps pass, with no CSP or Trusted Types
  violation. Step 5 is new (iwa.ts 3c). It puts the repository on the first
  machine, and the shell cds into it. Files lists the folder and opens
  src/main.js. Changes shows its diff. New worktree from `new-menu` makes a
  checkout in `~/.herdr/worktrees` and a space there.
- The Herdr app 0.1.20 in its reference container (docs/reference.md),
  compared by sight on the same files (`dist/reference/s6-ref-*.png` and
  `s6-syn-*.png`; ours in `dist/herdr-e2e-shots/s6-*.png` and
  `dist/e2e-shots/3c-*.png`). The tree, the viewer's gutter and rows, the
  diff and the dialogs match. The image has no git, so there git's answers
  came from a stand-in in copies of the mods.

**What the owner sees:** the tab row's Files and Changes buttons open the
panels beside the terminals, for the focused pane's folder on its machine.
The space menu and `+` offer New worktree and Open worktree.

## After M5: This computer, terminal only

Automated, 2026-12-05, on the dev machine (branch `this-computer`, not yet
installed on the HP Chromebook; version not bumped). PLAN.md, *After M5: This
computer, terminal only*, steps 1 to 4.

- `bun run test`: 266 tests pass. New: `tests/core/local.test.ts` (4):
  run, list, attach, type, read and end; two screens on one terminal;
  `spawn_failed` for a missing program; a kept terminal restarted at the
  next start. `tests/shell.test.ts` (7), against three testsshds (a
  password, a code, and the device key only): `help` and the file commands;
  `hc machine add` with a password, the machine's lines then riding that
  login with no new dial; `ssh` with a pty and a resize; `hc machine login`
  with a password after the line let go; a code login and the device key
  offer; a refused key and its line; `exit` with its status.
  `tests/workspace/patches.test.ts`: patches 0002, 0004 and 0007 to 0011
  apply.
- `bun test tests/kit tests/herdr tests/workspace`: 148 tests pass, with
  This computer in the sidebar, the machine menu, Settings and the welcome,
  and its space opening a terminal (`tests/herdr/window.test.ts`,
  `tests/herdr/e2e.test.ts`).
- `go test ./shell/` in `go/`: 14 tests pass.
- `node scripts/csp-check.mjs dist/iwa`: no findings.
- `bun tests/e2e/iwa.ts`: 11 steps pass, with no CSP or Trusted Types
  violation:
  - Step 1, the first run: the welcome lists This computer. Add machine
    says to run `hc machine add` in a terminal, and that runs in This
    computer's terminal: the host key asked there, the refused key's line
    added, then the machine added. This computer's `herdr-app` document and
    its terminal are in IndexedDB.
  - Step 5, a refused key: herdr-app's needs login in the sidebar and
    Settings, then `hc machine login` in This computer's terminal.
  - Step 7b, new: the update from 0.4.0 (IndexedDB version 3). The key, the
    core's identity, its machines and documents, and `~/.ssh` are kept,
    nothing is asked, and This computer's terminal and layout are beside
    them.
- The Herdr app 0.1.20 in its reference container, compared by sight
  (`dist/tc/tc-ref-*.png` beside ours, `dist/tc/tc-ours-*.png`): the
  welcome's machine list, Add machine, This computer's space, `hc machine
  add` in its terminal, the machine menu and Settings > Machines match, but
  for the shell's prompt and title (`sh`, not the reference's `zsh`) and
  `hc machine add` keeping a typed target as a `Host` (deviation 4).
- The wasm: 6,910,422 bytes (1,880,063 gzipped) before the shell,
  11,405,283 (3,006,044) after.


## 0.5.0: released

Released 2026-12-05 as `v0.5.0` on GitHub, with `update.json`
(`herdr-chromeos-0.5.0.swbn`, 17,806,680 bytes, the same Web Bundle ID).
Beside *After M5: This computer, terminal only*, it brings:

- The owner's decisions of 2026-12-05 (DESIGN.md, *Logins*): after a typed
  login nothing is offered, as OpenSSH; `ssh-copy-id` adds the device key.
  The welcome keeps herdr-app's words, This computer marked "terminal
  only" (patch 0011).
- herdr-app's syntect highlighter in WebAssembly (`rust/syntax`,
  1,492,783 bytes, 751,352 gzipped) in place of the tokenizer. The reference
  screenshots agree with it pixel by pixel where checked.
- Terminals that went blank after a sleep attach again (`tests/e2e/away.ts`).

Checked on the dev machine: `bun run test` 280 pass; the window's tests 161 pass;
`bun run test:go` and `bun run test:rust` pass; `csp-check` has no findings;
`tests/e2e/iwa.ts` 11 steps and `tests/e2e/away.ts` pass. For the owner: the
update from 0.4.0 to 0.5.0 on the HP Chromebook, by itself from the manifest.

On the HP Chromebook (the owner, 2026-12-05): the installed 0.4.0 did not update
by itself within the session; Update in `chrome://iwa-dev` took it to 0.5.0.
Chrome looks for IWA updates on its own schedule and applies one when the
app's windows are closed, so an update by itself is still to be seen.


## After M5: the core's screens

Automated, 2026-12-05, on the dev machine (branch `screen-emulation`, not yet
installed; version not bumped). This computer's terminals keep a screen in
the in-app core, on the ghostty engine the window's views run, in place of
the 512 KiB replay (docs/in-app-core.md, *This computer's terminals*):
an attach is painted as hc paints its own terminals, with the screen at its
current size, `history` lines above it, the alternate screen over the
primary one, the cursor and the modes. The replay stays for when the engine
is not there.

- `bun run test`: 291 tests pass. New in `tests/core/local.test.ts` (11):
  a full-screen program painted on reattach and its primary screen and
  history back when it quits; modes 47, 1047 and 1049; soft wraps kept for
  a viewer with size control; a resize, then a reattach at the new size;
  `history` lines and `terminal.read`; a viewer with resize notifications
  painted again; the engine released when a terminal ends; the replay
  without the engine. Each paint is checked on a second engine, as a
  viewer's terminal. `tests/shell.test.ts`'s *hc machine add with a code*
  fails now and then before and after this change (2 of 12 runs at the
  branch's start).
- `bun test tests/kit tests/herdr tests/workspace`: 161 tests pass.
- `bun run test:go`: passes.
- `node scripts/csp-check.mjs dist/iwa`: no findings.
- `bun tests/e2e/iwa.ts`: 11 steps pass, and `tests/e2e/away.ts` passes.
  Step 1 of `iwa.ts` checks that the core keeps a screen for This
  computer's terminal; step 6, that its view shows what was typed there
  after the window was hidden and shown again.
- `bun tests/core/bench-screen.ts` (5000 lines of 160 columns at 200 × 50):
  output written to the screen at about 30 MB/s; a paint 5 ms with no
  history, 23 ms (167 KB) with 2000 lines asked for; the copy of the
  primary screen when a program switches to the alternate one 19 ms; about
  1 MiB more WebAssembly memory per terminal with its history full.
- No new WebAssembly: `ghostty-vt.wasm` (668,141 bytes) was already in the
  bundle for the views; `screen.ts` adds 6,368 bytes minified (2,725
  gzipped).

## After M5: ChromeOS's folders, step 1

Automated, 2026-12-05, on the dev machine (branch `chromeos-folders`, merged; not
installed, version not bumped). PLAN.md, *After M5: ChromeOS's own files
in This computer*, step 1; its choices, in docs/herdr-parity.md, *ChromeOS's
folders*, agreed by the owner the same day.

- `bun run test`: 281 tests pass. New in `tests/core/local.test.ts`: the
  folder a program says with OSC 7 becomes its record's `foreground.cwd`,
  with hc's `foreground` event.
- `bun test tests/kit tests/herdr tests/workspace`: 161 tests pass.
- `bun run test:go`: passes; `go/shell` has 19 tests, 3 new in
  `mount_test.go` over a fake host: `mount`, `ls`, `cat`, redirections,
  `cp` both ways, `mv` in place, `mkdir -p`, `touch`, `rm` and `rm -r`, a
  mount's own folder refused, a cancelled picker, `umount`; a revoked
  permission, one Chrome asks for again, and a folder gone; and `Exec`
  running herdr-app's Files listing script over a mount.
- `node scripts/csp-check.mjs dist/iwa`: no findings.
- `bun tests/e2e/iwa.ts`: 12 steps pass. Step 6, new: an OPFS folder (a
  real `FileSystemDirectoryHandle`) handed in as the pick, mounted with
  `mount /mnt/picked`; its files read, written, moved and removed in the
  shell, checked in OPFS; Files browsing it after `cd`, a file in the
  viewer; herdr-app's `pickFolder`, `readTextFile` and `exec` on this
  computer; a reload keeping both mounts; a revoked permission and a
  deleted folder, each said with what to type; `umount`.
- The wasm: 11,561,751 bytes (3,083,171 gzipped).

Not tried, for want of a Chromebook: ChromeOS's real picker, Chrome's
permission prompt and "Allow on every visit" across a restart, a key typed
in the terminal counting as the gesture the picker needs (else the app's
button), `FileSystemFileHandle.move` and `FileSystemObserver` on a folder
in ChromeOS's files (My files, Google Drive, a USB drive).


## 0.5.1: released

Released 2026-12-05 as `v0.5.1` on GitHub, with `update.json`
(`herdr-chromeos-0.5.1.swbn`, 17,972,739 bytes, the same Web Bundle ID).
It brings the core's screens (the ghostty engine in place of the 512 KiB
replay) and ChromeOS's folders step 1 (`mount /mnt/NAME`, Files and mods
reading them, OSC 7 for This computer's folder; docs/herdr-parity.md).

Checked on the dev machine: `bun run test` 292 pass; the window's tests 161 pass;
`bun run test:go` and `bun run test:rust` pass; `csp-check` has no findings;
`tests/e2e/iwa.ts` 12 steps and `tests/e2e/away.ts` pass. For the owner:
the update from 0.5.0 by itself (Chrome's schedule, no Update clicked), and
`mount` with the real folder picker and its permission prompt.


## 0.5.2: released

Released 2026-12-06 as `v0.5.2` on GitHub, with `update.json`
(`herdr-chromeos-0.5.2.swbn`, 17,973,113 bytes, the same Web Bundle ID).
0.5.1 did not reach the HP Chromebook by itself (the owner, 2026-12-06): Chrome
checks a user-installed IWA in the background only when its manifest has
`update_manifest_url` (developer.chrome.com, IWA version management), and
0.4.0 to 0.5.1 had none. 0.5.2's manifest names the release's
`update.json`. For the owner: Update in `chrome://iwa-dev` once more to
0.5.2; after that, the next version should arrive by itself.


## After M5: Tailscale

Done on `herdr-interface` 2026-12-06 (7b5439c), not yet released. Go
1.27.4 and Tailscale v1.106.4 (the owner, 2026-12-06: follow upstream's
latest). `go/tailnet` is the node as `cmd/tsconnect`'s wasm builds one
(userspace WireGuard, gVisor netstack, DERP over WebSocket, no UDP); This
computer's shell has `tailscale up|down|status|ip|logout` (`ping` and `netcheck` since 0.8.2). Once up, the
app's ssh reaches tailnet addresses and MagicDNS names through it and every
other host with the carrier. The device's state lives in IndexedDB (store
`keys`, key `tailnet`) and survives reloads and updates. The Go modules'
licenses are now in the bundle (`THIRD-PARTY-go.txt`).

Checked on the dev machine: `bun run test:go` with `-race`; `bun run test` 292
pass; the window's tests 161 pass; `csp-check` has no findings;
`tests/e2e/iwa.ts` 12 steps, `tests/e2e/away.ts` and `tests/e2e/tailnet.ts`
(login, `hc machine add` by MagicDNS name, hidden and released, reload with
no login, `down` and `up`) pass.

Limits: DERP relay only; no Tailscale SSH, Taildrop or exit nodes; a
custom login server must listen on 443 (the wasm drops the port over
https). The SSH wasm grows from 12.6 MB to 32.5 MB (7.4 MB gzip).

For the owner, after the release: `tailscale up` on the HP Chromebook against
the real tailnet, then `hc machine add` of a tailnet machine; and the
update arriving by itself (the first since 0.5.2's `update_manifest_url`).

## After M5: variants

Done on the branch `variants`, 2026-12-07 (the owner, 2026-12-07: one
public variant per network component, the owner's variant not advertised,
custom builds for anyone). `scripts/variants.mjs` lists the network
components (Tailscale, Go tag `herdr_tailscale`) and the variants: `base`
(none, new key), `tailscale` (new key) and `owner` (Tailscale for now; the
key, Web Bundle ID and `update.json` of 0.5.x). `go/shell/tailscale.go`
and `go/wasm/tailnet.go` build only under the tag; without it the shell has
no `tailscale` and `herdrSsh.tailnet` is undefined. `scripts/build-ssh.mjs`
replaces `build:ssh`'s inline command; `build-iwa.mjs --sign --variant=all`
signs every variant, `--with=<ids>` builds any set; each bundle's
`app/build.json` names its variant and components, which
`scripts/repro-check.mjs` rebuilds with.

Checked on the dev machine: the base wasm is 12.6 MB, the Tailscale one 32.5 MB;
`bun run test:go` (both tag sets, `-race`) and `upstream-check` (now also:
the base wasm links no Tailscale, gVisor or wireguard-go package); `bun run
test` 292 pass; `tests/e2e/iwa.ts` passes on the base test build and on the
full one, `tests/e2e/tailnet.ts` on the full one; `csp-check` no findings;
`repro-check v0.5.2` still passes (the path before variants).

## 0.6.0: released

Released 2026-12-07 (`v0.6.0`, main at 9904b8b): Tailscale and the
variants. One release carries the three variants' bundles and update
manifests: `herdr-chromeos-base-0.6.0.swbn` with `update-base.json`,
`herdr-chromeos-tailscale-0.6.0.swbn` with `update-tailscale.json`, and the
owner's `herdr-chromeos-0.6.0.swbn` with `update.json` (the Web Bundle ID
0.5.x had). The base and Tailscale keys were made at signing, in
`~/.config/herdr-chromeos/keys/`. `repro-check v0.6.0`: each of the three
bundles' `herdr-ssh.wasm` rebuilds byte for byte from the tag.

For the owner: back up `keys/base.pem` and `keys/tailscale.pem` as
`signing-key.pem` is; on the HP Chromebook, the update to 0.6.0 arriving by
itself (the first since 0.5.2's `update_manifest_url`), then `tailscale up`
against the real tailnet and `hc machine add` of a tailnet machine.

## After M5: the device key as a file, export and import, mount gone

Done on the branch `key-file`, 2026-12-07 (the owner, 2026-12-07). ChromeOS's
folders are gone (`mount`, `umount`, `/mnt`, `pickFolder`'s mounts; the
general file commands and exec stay). The device key is `~/.ssh/id_ed25519`
and its `.pub` in the home, made with WebCrypto as an extractable key and
written in OpenSSH's format (`ssh-keygen -y` reads it); the app's SSH reads
it at each connection and offers the older WebCrypto key after it, so an
update keeps every machine; `ssh-copy-id` adds the file's key where only
the older one got in (it records which key signed), and
`rm ~/.ssh/id_ed25519_webcrypto` forgets the older one. Settings > Machines
gains a Backup group (patch 0012, deviation 16): export to a picked folder,
import from one, then a reload (`app/backup.ts`).

Checked on the dev machine: `bun run test:go`; `bun run test` 294 pass (with
`tests/backup.test.ts` and the device key's new tests); `tests/e2e/iwa.ts`
13 steps, with step 12: after the update from 0.4.0 the older key gets in,
`ssh-copy-id` adds the file's key, `rm` forgets the older one, the file's
key gets in alone, and Settings' export, imported in another window, gets
in asking nothing; `csp-check` no findings.

## 0.7.0: released

Released 2026-12-07 (`v0.7.0`, main at a91b44f): the device key as a file,
export and import, mount gone; the three variants' bundles and update
manifests, as 0.6.0's. `repro-check v0.7.0`: each bundle's
`herdr-ssh.wasm` rebuilds byte for byte from the tag.

For the owner, on the HP Chromebook: the update arriving by itself; then
`ssh-copy-id <machine>` in This computer's terminal for each machine and
`rm ~/.ssh/id_ed25519_webcrypto`; an export in Settings > Machines > Backup
with ChromeOS's real picker.

## 0.7.1: released

Released 2026-12-07 (`v0.7.1`, main at 8a714c9): the release's
`update.json` is the base variant's; the owner's variant has a key of its
own and is published by `scripts/publish-owner.mjs` to a secret gist, its
bundle and manifest left out of the release. The gist serves both without a
login; `repro-check v0.7.1` rebuilds all three bundles' `herdr-ssh.wasm`
byte for byte (the owner's as a local file). The full `bun test` run hung
once in `tests/herdr/panels.test.ts`; the file alone passes 14 of 14.

For the owner, on the HP Chromebook: the old install no longer updates (the
base variant is signed by another key); `ssh-copy-id` per machine, `rm
~/.ssh/id_ed25519_webcrypto`, export, install the owner's variant from the
gist's update URL, import, uninstall the old app. Back up
`keys/owner.pem` with the other keys.

## After M5: WireGuard

Done on the branch `wireguard`, 2026-12-07, not yet merged or released
(the owner, 2026-12-07: network component `wireguard`, Go tag
`herdr_wireguard`, a public variant of its own and in the owner's variant;
wireguard-go at its latest commit, unmodified; wg-quick's behavior on a
laptop). `go/wgquick` reads wg-quick's files and runs each tunnel as a
wireguard-go device (b3bc704ef0ee) with its tun/netstack, over a bind with
one connected UDP socket per peer's endpoint. This computer's shell has
`wg-quick up|down`, `wg show`, `wg genkey`, `wg genpsk` and `wg pubkey`
(`go/shell/wg.go`). Once a tunnel is up, the app's ssh routes addresses in
its `AllowedIPs` through it (`viaWireguard`, after `viaTailnet`), and with
`DNS` set, looks names up with that server inside the tunnel. Which tunnels
are up is kept in IndexedDB (`keys`, key `wireguard`), and they come back
at the app's start; the window hidden for long lets their sockets go. The
UDP carrier is Direct Sockets' `UDPSocket` in connected mode
(`src/carrier/direct-sockets.ts`), and in the test build the relay with
`&udp=1`. The `wireguard` variant (key `keys/wireguard.pem`, made at its
first signing) and the README's row are in; the deviations are proposed in
docs/herdr-parity.md, *WireGuard*, for the owner to agree.

With Tailscale in the same build, Go's module selection takes Tailscale's
gVisor (20261117) over wireguard-go's (20250503); both build and pass with
it. `herdr-ssh.wasm`, raw (gzip -9): base 12,507,514 (3,287,332);
WireGuard alone 18,597,516 (4,490,915), so +6.1 MB (+1.2 MB); Tailscale
alone 32,398,899 (7,439,542); both 33,282,142 (7,616,012), so WireGuard
adds 0.9 MB beside Tailscale.

Checked on the dev machine: `bun run test:go` (vet and `-race` tests without a
network component, with Tailscale and with WireGuard; `upstream-check`,
which now also fails when the Tailscale-only build links wireguard-go);
`bun test` 294 pass; `csp-check dist/iwa` no findings; on the full test
build `tests/e2e/wireguard.ts` (a key made with `wg genkey`, `wg-quick up`,
`hc machine add` by the tunnel address and by a name the tunnel's DNS
answers, hidden and released, a reload bringing the tunnel back,
`wg-quick down`), `tests/e2e/tailnet.ts` and `tests/e2e/iwa.ts` (13 steps)
pass; `wireguard.ts` also on the WireGuard-only test build, and `iwa.ts`
on the base one.

Not run: Direct Sockets' `UDPSocket` itself (only an installed IWA has
it; every UDP datagram here went through the test build's relay), and any
real WireGuard server. For the owner: agree to or change the proposed
deviations; on the HP Chromebook, `wg-quick up` against a real server.
## After M5: Xray

Done on the branch `xray`, 2026-12-07, not yet merged or released (the
owner, 2026-12-07: upstream Xray-core v26.11.9, Go 1.27.4, the smallest
`js/wasm` patches; in the owner's variant and custom builds only, not
advertised). The network component `xray` (Go tag `herdr_xray`) is
Xray-core at commit 676eaf66f8f0 with two patches
(`patches/xray-core/`: no file locks on `js`, the Unix socket path length
as a constant), applied by `scripts/xray-core.mjs` to a git-ignored copy at
`third_party/xray-core` that `go/go.mod` replaces the module with. This
computer's shell has `xray up|down|status|log|test|run|version`; `xray up`
runs `~/.config/xray/config.json` and keeps its path in IndexedDB (`keys`,
key `xray`), so it starts again with the app. Xray's outbound TCP goes by
Direct Sockets (`internet.UseAlternativeSystemDialer`); its inbounds listen
on `127.0.0.1` only, in Go's in-process network for the app's SSH
(`ProxyCommand nc -X 5 -x 127.0.0.1:PORT %h %p`, `go/proxydial`) and on a
`TCPServerSocket` per port for ChromeOS's proxy setting, while the window
is open. The hidden window's release keeps Xray. docs/xray.md has the
commands, the ChromeOS setting and what is left out (UDP, geo files, files
by path).

The `ProxyCommand` deviation changes, proposed for the owner to agree
(docs/herdr-parity.md, *Xray*): the `nc` form is taken in every variant,
`none` and `tailscale nc %h %p` are read as no `ProxyCommand`, and any
other `ProxyCommand` is now an error, where it was ignored.

Checked on the dev machine: `bun run test:go` (vet and `-race` tests without tags,
with `herdr_tailscale` and with `herdr_xray`; `upstream-check`: Xray-core
is the one patched module, its copy equal to upstream plus the patches,
and builds without Xray link none of it); `bun test` 295 pass;
`node scripts/build-iwa.mjs --test`; `csp-check` no findings;
`tests/e2e/xray.ts` (6 steps, as an installed dev-mode IWA: `xray up`, a
client outside the app through the SOCKS and HTTP inbounds' real ports,
`hc machine add` through the `ProxyCommand`, hidden and released with the
proxy still working, a reload that brings Xray back, `xray down`),
`tests/e2e/iwa.ts` 13 steps and `tests/e2e/tailnet.ts` pass;
`repro-check v0.7.1` still passes.

The SSH wasm, raw and gzip: base 12.6 MB (3.3 MB), up 92 KB from 0.7.1 for
the `ProxyCommand` client; Tailscale 32.4 MB (7.4 MB); Xray 66.0 MB (13.7
MB); Tailscale and Xray 87.9 MB (17.6 MB).

For the owner: agree or change the `ProxyCommand` deviation; merge; then,
on the HP Chromebook in the owner's variant, `xray up` with a real server,
`hc machine add` of a `Host` through it, and ChromeOS's proxy setting
(*ChromeOS's proxy* in docs/xray.md, not yet tried on a device).
## After M5: Settings > Network

Done on the branch `network-settings` off `herdr-interface`, 2026-12-07,
not yet merged or released (the owner, 2026-12-07: a page in Settings for
the network components). Patch 0013 gives herdr-app's Settings frame a
Network page after Machines, a group for each network component the build
has; the base variant has none. The groups call the same Go methods as
This computer's `tailscale`, `wg-quick`, `wg` and `xray` (new `status` and
action calls on `herdrSsh.tailnet`, `.wireguard` and `.xray`), through
`app/network.ts`, so the page and the terminal agree; the page reads the
state every 1.5 s while it shows and stops when Settings closes (a kit
timer now ends with its copy). Deviation 17 is proposed for the owner to
agree (docs/herdr-parity.md, *Settings > Network*).

Checked on the dev machine: `bun run test:go` (vet and `-race` tests with each
component and all together; `upstream-check` ok); `bun test` 309 pass;
`node scripts/build-iwa.mjs --test` and `csp-check` no findings; on that
build `tests/e2e/tailnet.ts` (7 steps: the page shows the device Running
with its peer, its Down and Up are `tailscale down` and `up`, Log out after
a confirm, then Up with the login server and the sign-in at the page's
link), `tests/e2e/wireguard.ts` (7 steps: wg0's status and toggle, a key
pair whose public key matches the private key written to wg1.conf and never
shown, an import), `tests/e2e/xray.ts` (7 steps: inbounds with ChromeOS's
proxy setting, no user ID shown, Stop closing the real port, Start, an
import after a confirm) and `tests/e2e/iwa.ts` (13 steps) pass; on the base
test build (`--with=`) `csp-check` and `iwa.ts`, which finds no Network
page. `xray.ts` failed once in three runs at its last step (`xray down`
typed after the Settings step, and its keys not seen by the terminal);
the two runs after passed.

For the owner: agree to or change deviation 17; decide the open points
(the page's name and place, the buttons' words, the 1.5 s poll, whether
Xray's import restarts a running Xray); then try it on the HP Chromebook with
ChromeOS's real file picker.

## 0.8.0: released

Released 2026-12-07 (`v0.8.0`): WireGuard, with a public variant of its
own (key `keys/wireguard.pem`, made at this signing); Xray in the owner's
variant; Settings > Network; the deviations of WireGuard, Xray's
`ProxyCommand` and Settings > Network (17) agreed by the owner. The
release holds the base, Tailscale and WireGuard bundles and manifests and
`update.json` (the base's); the owner's bundle (95,160,328 bytes, under
GitHub's 100 MiB limit for a file in a gist) is on its gist, served without
a login. `repro-check v0.8.0` rebuilds all four bundles' `herdr-ssh.wasm`
byte for byte (the owner's as a local file).

For the owner, on the HP Chromebook: the owner's variant updating to 0.8.0 by
itself; `wg-quick up` against a real server; `xray up` with a real server,
`hc machine add` through its `ProxyCommand`, and ChromeOS's proxy setting;
Settings > Network with ChromeOS's real file picker; `keys/wireguard.pem`
backed up with the other keys.

## 0.8.1: released

Released 2026-12-07 (`v0.8.1`): Tailscale's direct paths (the owner,
2026-12-07, first in *To do*): a Direct Sockets `UDPSocket` in bound mode
lent to magicsock through `patches/tailscale` (`magicsock.SetJSPacketListener`;
`scripts/patched-modules.mjs`, which Xray-core's copy moved to), the wasm
keeping `udptransport` and `nattraversal`, DERP as the fallback;
`tests/e2e/tailnet.ts` checks a peer goes direct over the relay's bound UDP
stand-in and a loopback STUN. And `herdr-ssh.wasm` gzipped in each bundle,
unpacked by the page with `DecompressionStream`: base 9.8 MB (was 19.0),
Tailscale 14.3 (39.0), WireGuard 11.0 (25.2), the owner's 24.7 (95.2, now
far under a gist file's 100 MiB). `panels.test.ts`'s one hang was a run
beside a release build rewriting `dist/`: three runs alone pass.

For the owner, on the HP Chromebook: a bound `UDPSocket` in a real IWA (never
run before) and `tailscale status` showing `active; direct` to a real peer; the
checks left from 0.8.0.

## 0.8.2: tailscale ping and netcheck, IPv6 local endpoints

The first run of 0.8.1's direct paths in a real IWA (the Pixelbook Go,
Chrome 150, 2026-12-10, PLAN.md *To do*): the bound `UDPSocket` opens and
STUN works, but the app stayed on DERP to a Linux laptop on the same Wi-Fi,
where two Linux laptops with Tailscale went direct over IPv6. The
app's IPv6 local endpoint carried the IPv4 socket's port (magicsock takes
`pconn4`'s port for every local address; on a laptop both sockets share
41641, in the page they are two): `patches/tailscale` now gives an IPv6
local endpoint the IPv6 socket's port, on js only. `tests/e2e/tailnet6.ts`
runs an installed IWA (Direct Sockets' real `UDPSocket`) in a network
namespace of its own (`unshare -rn`: IPv4 and an IPv6 ULA on one
interface, IPv4 UDP only to STUN, as a Wi-Fi without hairpin) and goes
direct over IPv6; it passed before the fix too, so the Pixelbook's
DERP-only path is not reproduced on Linux. For the next look there,
`tailscale ping` and `tailscale netcheck` in This computer, as the CLI's.
`bun run test`'s three layout tests in `tests/herdr/e2e.test.ts` timed out
once under the full run's load; the file alone passes twice.

Released 2026-12-10 (`v0.8.2`): the base, Tailscale and WireGuard
variants on the release, the owner's in its gist; `repro-check` ok for all
four.

On the Pixelbook Go after the update (the owner, 2026-12-11): `tailscale
netcheck` finds UDP, IPv4 and IPv6, and
`tailscale ping` to that laptop answers directly over IPv6 at the first ping,
in 14 ms: the IPv6 local endpoint's port was the cause, and 0.8.1's direct
paths work in a real IWA.

## 0.8.3: the tailnet after a sleep

On the Pixelbook Go with 0.8.2 (2026-12-11), after a night's sleep, the
terminals on the dev machine showed `[reconnecting to core…]` for 5 minutes and
Tailscale's control stayed offline for 20: the DERP connection made on
waking carried nothing, and control kept using its dead connection. A page
has no TCP keepalive and no link-change events to find either. 0.8.3 gives
control's connection HTTP/2 pings (`patches/tailscale/0002`, js only) and
makes the node's paths anew on waking, when a connection did not survive
it, and when a dial gets no answer within 6 s (`go/tailnet`). `bun
tests/e2e/tailnet-sleep.ts` makes the test tailnet's connections silently
dead: before, nothing within 150 s; after, 51-61 s visible (hc's heartbeat
finds the SSH connection dead first) and 5.4 s after a freeze
(docs/power.md, *The tailnet after a sleep*).

Released 2026-12-11 (`v0.8.3`): the base, Tailscale and WireGuard
variants on the release, the owner's in its gist; `repro-check` ok for all
four. The first signing ran beside an untracked file, which Go's build
info counts as a modified tree; the bundles were signed again from a clean
tree and replaced within the hour, so the release's bundles are the clean
ones.

For the owner, on the Pixelbook Go: the next wake after a long sleep.

## 0.9.0: the in-app Linux

This computer's terminals run bash in the in-app Linux: bash, coreutils,
OpenSSH, grep, less, nano and git from Wasmer's registry, pinned, on
`@wasmer/sdk` in a worker (docs/in-app-linux.md, steps 1 to 6). `hc`, `nc`
and the network components' commands are helpers that run the Go side's.
The app's own shell runs where the in-app Linux cannot start, and for
mods' `exec`. Also in 0.9.0: the terminal's find bar, links, scrollbar and
touch (deviation 18), and Tailscale's key fetch after a reload.

For the owner, on the HP Chromebook: a terminal on This computer (bash's
prompt, `ssh` to a machine, `git`, `nano`), and docs/power.md's *Owner
checks*, 3 (e).

## 0.9.1: Ctrl+C and Ctrl+D over ssh

On the HP Chromebook with 0.9.0 (2026-12-18), in an ssh login from This
computer's bash, Ctrl+C and Ctrl+D did nothing, and Ctrl+L did not clear
bash's screen. WASIX's `tcgetattr` leaves the special characters and the
input and output flags at zero, and OpenSSH sends those modes in its
pty-req, so the machine's pty had no `intr`, no `eof` and no `ICRNL`; a real
sshd in rootless Podman showed `^C`, `^M` and `^D` reaching `cat -v`. 0.9.1's
bash wraps `ssh` to run `stty sane` on the machine when the session gets a
terminal, and binds Ctrl+L to clear the screen (no terminfo here).
`bun tests/e2e/linux-ssh.ts` runs testsshd's new `-pty` (a real pty with the
client's modes) and checks Ctrl+C, Ctrl+D, `ssh -t` with a command, and
Ctrl+L (docs/in-app-linux.md, *OpenSSH's terminal modes*).

For the owner, on the HP Chromebook: ssh to the dev machine from This
computer, then Ctrl+C on a running program and Ctrl+D to log out; Ctrl+L
in This computer's bash.

## 0.9.2: alert sounds

On the HP Chromebook (2026-12-18), Play in Settings > Alerts made no sound:
`playSound` had been a stub since the first release, though
parity/settings.md and parity/api.md planned it, and `alert()` left out
herdr-app's sound. `setBadge` was a stub the same way. 0.9.2 plays
herdr-app's bundled MP3s (`src/herdr/sound.ts`) and sets the shelf badge
(`src/herdr/badge.ts`). `tests/herdr/ledger.test.ts` now fails on a planned
function that ignores its arguments, and on a Settings row that
docs/herdr-parity.md's *Settings, row by row* does not account for; that
table marks three rows Missing (custom alert sounds, terminal font weight,
terminal cell width).

For the owner, on the HP Chromebook: Play in Settings > Alerts, and an
agent's alert with a real coding agent.

## 0.9.3: the start

On the HP Chromebook (2026-12-19), every open showed a white page for
about 3 s, since 0.9.0 by the owner's sense. index.html had no
background, so the page stayed white until boot.ts drew the window; it
now paints the default themes' background as the system's appearance
picks. On the dev machine (also on 2 cores) the window is drawn at
0.5 to 0.8 s, most of it the SSH module (`herdr-ssh.wasm.gz`, decompressed
in the page, so Chrome keeps no compiled code for it); on a reopen the
in-app Linux starts for the restored terminal before the window is drawn
(at 474 ms, the window at 527 ms). 0.9.3 logs each step's time in the
console, and the in-app Linux's start, to measure this on a Chromebook
before changing the order or the module.

For the owner, on the HP Chromebook: open the app with the dark
appearance (no white page), then Ctrl+Shift+I and send the two lines
that start with `herdr-chromeos:` (*started in ms* and *the in-app Linux
started*).

## 0.9.4: the window without waiting for machines

0.9.3's start line on the HP Chromebook (2026-12-19): `ssh 544, keys 583,
networks 611, core 634, window 3711`. The 3 s was the window's first link
to the in-app core, which waited up to 6 s (since 0.4.0) until no machine
was still connecting; over Tailscale the dev machine took about 3 s. On
the dev machine, a relaunch with the machine unreachable drew the window
after 6.5 s. 0.9.4 opens the link at once: the window shows This
computer's space, and the machine's space comes back, shown again, when
the machine connects. `tests/e2e/iwa.ts` step 3 relaunches with the
machine unreachable and requires the window within 3 s (563 ms here).

For the owner, on the HP Chromebook: the time from a click on the app to
the window, and the machine's space a moment later.

## 0.9.5: system notifications

The owner asked (2026-12-19) for alerts while away from the app. herdr-app
at the pin has only toasts and sounds, but its main branch added system
notifications after it (b0e6d7d, #634, in no release yet). 0.9.5
backports them (docs/herdr-parity.md, *System notifications*): Settings >
Alerts > Show notifications, In-app or System, and Send a test
notification (patch 0014); with System every toast goes to ChromeOS's
notification area through the Notification API, and a click runs its
action. `tests/herdr/system-notify.test.ts` covers the delivery, the
test notification and mods' tagged notifications; a probe in the test
build drove Settings, Send and a toast's click.

For the owner, on the HP Chromebook: Settings > Alerts > Show
notifications: System, then Send (allow notifications when ChromeOS
asks); then an agent's alert while in another app.

