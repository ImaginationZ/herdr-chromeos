# Parity with the Herdr app

What the app does compared with the Herdr app, and each deviation from it
(DESIGN.md, *The Herdr app's interface*). Nothing differs from the Herdr app
without an entry here.

Matched against herdr-app `a5b0c75000d0` and herdr-core `0b968a2f4218`
(master, 2026-12-04). The detailed reads, with file and line for each claim:

- [parity/workspace.md](parity/workspace.md): the sidebar, tabs and pane
  mods, and where `layouts/main.json` places them.
- [parity/interaction.md](parity/interaction.md): agents, menus, dialogs,
  peek, picker, help, and the palette, welcome, whatsnew and feedback frames.
- [parity/settings.md](parity/settings.md): Settings, Add machine, changes,
  files, worktree, and the other layouts.
- [parity/api.md](parity/api.md): each `herdr.d.ts` function and command,
  where herdr-app implements it, and what backs it.

## What carries over

- **The model.** Spaces, tabs and panes come from each machine's `herdr-app`
  document (compare-and-swap; on a conflict the app re-reads and takes the
  other screen's version) and live terminals from one `events.subscribe`.
  Focus, zoom, settled tabs and the shown space are per screen. All of it
  ports over the in-app core.
- **Mods that work as they are**: `sheet-tabs`, `tabs`, `workspace-chrome`,
  `confirm`, `prompt`, `peek`, `changes`, `files` (with a read-only code
  viewer), `worktree` (its settings from the app's store). Their calls on
  machines all take `on`, which the in-app core routes.
- **Settings and other files.** `settings.json`, `keys.json`, layouts and the
  per-screen files keep their formats in the app's own storage, behind a
  virtual `appHome()`, so the Settings frame and the mods read and write them
  as on a laptop.
- **`hc(args)`.** The shipped mods run only `hc machine ls`, `machine add`,
  `machine rm` and `hc label`, which the in-app core answers.

## This computer

herdr-app names this computer `null`: a space's `machine`, an entry of
`machines()`, and a call whose `on` is left out. The app has no such
machine. Where the Herdr app uses it, the app does as below.

## Deviations

Each is **proposed** until the owner agrees, then **agreed** with the date.

| # | Where | The Herdr app | Proposed in the app |
| --- | --- | --- | --- |
| 1 | New space with no machine named: `+`, menus, palette, picker, welcome (`src/window.rs:3398`) | Opens it on this computer | Opens it on the shown space's machine, else the only connected machine, else asks which; with no machine, opens Add machine |
| 2 | Sidebar group, machine menu and footer (`sheet-side`) | A "This computer" group with New space there, a row in the machine menu, the footer's label | Left out: only machines added |
| 3 | A machine that needs a login (`needs_login`): sidebar, toast, Settings, welcome | Tells the person to run `hc machine login <m>` in a terminal | Shows the device key's `authorized_keys` line to add there, and Try again |
| 4 | Add machine's host list | Hosts from `~/.ssh/config` and its Includes | No list (the Chromebook has no SSH config); the typed `user@host[:port]`, and machines removed before |
| 5 | Add machine, when the machine needs something (`hc_missing`, `incompatible`, `login_needed`, `auth_failed`, `host_key`) | Says what to run with `hc machine add` in a terminal | Handled in the dialog: the host key's fingerprint to confirm, the device key line to add, or how to install hc there |
| 6 | Settings > Machines > Update, and Add machine's install | Copies this computer's hc to the machine (`hc machine update`, `--install`) | Not offered: shows the machine's hc version and the command to update it there |
| 7 | Folders shown as `~/…` (`pane`, `sheet-pane`, `terminals-pane`, `terminals-bar`) | This computer's `home()` | Each machine's home, read once through the in-app core |
| 8 | Font choices (Settings > Look) | This computer's fonts (`fonts()`) | The fonts the app bundles, and the system's default monospace |
| 9 | Folder and file pickers (`pickFolder`, `pickFiles`) | This computer's system pickers | Not offered for this computer; a machine's folder is typed or picked through that machine |
| 10 | Updates (Settings > Updates, the update dot, whatsnew) | The app's and the core's own updater, release notes | The app's version and how it updates (a new signed bundle); no core row, no whatsnew |
| 11 | Privacy, telemetry and feedback | Telemetry settings; feedback sent to Herdr's service | Sends nothing: no telemetry, no feedback frame (DESIGN.md: the app calls no outside service) |
| 12 | Window chrome | macOS traffic lights, window buttons, zoom | ChromeOS's own window frame |
| 13 | Keys (help, Settings) | macOS and other desktop key names | ChromeOS key names (Search for Super) |
| 14 | Herdr 98 (`win98` layout and mod) | Shipped | Later: it runs local programs (`ps`, `open`), so it waits until the rest works |

`watchFolder` runs in the Herdr app only for spaces on this computer, so it
never runs in the app, and remote spaces poll as they do on a laptop: no
deviation.

## Status of each mod

| Mod or frame | Placed by `main.json` | Status |
| --- | --- | --- |
| `sheet-side` | Yes: the sidebar | Not started (deviations 1, 2, 3) |
| `sheet-tabs` | Yes: the tab row | Not started |
| `sheet-pane` | Yes: pane headers | Not started (7) |
| `agents`, `menu`, `new-menu`, `confirm`, `toast`, `peek`, `picker`, `prompt`, `help` | Opened by others | Not started (1, 3, 13) |
| `machine-add` | Opened by others | Not started (4, 5, 6) |
| `changes`, `files`, `worktree` | `panel`, dialogs | Not started |
| Settings, palette, welcome frames | Opened by commands | Not started (3, 8, 10, 11) |
| whatsnew, feedback frames | Opened by commands | Not ported (10, 11) |
| `workspace-chrome`, `spaces`, `tabs`, `pane`, `workspace-status`, `terminals-bar`, `terminals-pane` | No (other layouts; `workspace-chrome` holds the shared icons) | Not started (7) |
| `win98` | Herdr 98 only | Later (14) |
