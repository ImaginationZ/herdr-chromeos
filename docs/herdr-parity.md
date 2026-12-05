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

Agreed with the owner on 2026-12-04, except where a row says **open**.
"As the Herdr app" means no deviation: the app does what herdr-app does,
through the in-app core.

| # | Where | The Herdr app | In the app |
| --- | --- | --- | --- |
| 1 | New space with no machine named: `+`, menus, palette, picker, welcome | A person's new space goes on the shown space's machine; with no space shown, on this computer (`new_space_machine`, `src/window.rs:5883`; the owner saw the first on `x870elite`) | As the Herdr app. With no space shown: the only connected machine, else it asks which; with no machine, Add machine opens |
| 2 | Sidebar group, machine menu and footer (`sheet-side`) | A "This computer" group with New space there, a row in the machine menu, the footer's label | Left out: only machines added |
| 3 | A machine that needs a login (`needs_login`): sidebar, toast, Settings, welcome | Tells the person to run `hc machine login <m>` in a terminal | The device key's `authorized_keys` line to add there, and Try again |
| 4 | Add machine's host list | Hosts from `~/.ssh/config` and its Includes | The app keeps a home of its own with `.ssh/config` (and what else the mods read there); Add machine lists its hosts, and the in-app core reads `HostName`, `User` and `Port` from it as ssh would. **Open:** how its entries are written (see below) |
| 5 | Add machine, when the machine needs something (`hc_missing`, `incompatible`, `login_needed`, `auth_failed`, `host_key`) | Says what to run in a terminal | As the Herdr app: the same dialog and texts, the in-app core giving the same error kinds. **Open:** what stands for the terminal it points to (see below) |
| 6 | Settings > Machines > Update, and Add machine's install | Copies this computer's hc to the machine (`hc machine update`, `--install`) | As the Herdr app, as far as the result goes: the in-app core has no hc binary to copy, so it has the machine update itself (`hc update` there) or run hc's own installer there |
| 7 | Folders shown as `~/…` | Shortened with this computer's `home()` | As the Herdr app: `home()` is the app's own home, so a machine's folders show in full, as a remote machine's do on a laptop whose home differs |
| 8 | Font choices (Settings > Look) | This computer's fonts (`fonts()`) | The fonts the app bundles, and the system's default monospace |
| 9 | This computer's files: `home()`, `readTextFile`, `pickFolder`, `pickFiles` | The real home and the system's pickers | The app's own home (4) can be read but not written; no pickers for it. `appHome()` (settings, keys, layouts) stays writable |
| 10 | Updates (Settings > Updates, the update dot, whatsnew) | The app's and the core's own updater, release notes | This project's versions and release notes, from its own commits; no core row. Later, perhaps an IWA update manifest at a public URL (where it is hosted: the owner's decision) |
| 11 | Telemetry and feedback | Telemetry settings; feedback sent to Herdr's service | Not implemented: the app sends nothing |
| 12 | Window chrome | macOS traffic lights, window buttons, zoom | ChromeOS's own window frame; the app also works as an ordinary web app outside the IWA |
| 13 | Keys (help, Settings) | macOS and other desktop key names | ChromeOS key names (Search for Super) |
| 14 | Layouts | Herdr, Terminals, Herdr 98 (`win98`) | Herdr's default layout (`layouts/main.json`) only |

**Open, 4 and 5.** The Herdr app can send the person to a terminal on this
computer, and a person edits `~/.ssh/config` there. The app has neither. To
decide with the owner: who writes the app's `.ssh/config` (for example,
Add machine adds a `Host` for each machine it adds, or Settings edits the
file), and what the dialog in 5 offers where Herdr says to run a command in a
terminal.

`watchFolder` runs in the Herdr app only for spaces on this computer, so it
never runs in the app, and remote spaces poll as they do on a laptop: no
deviation.

## Status of each mod

| Mod or frame | Placed by `main.json` | Status |
| --- | --- | --- |
| `sheet-side` | Yes: the sidebar | Not started (deviations 1, 2, 3) |
| `sheet-tabs` | Yes: the tab row | Runs unchanged on `src/kit/` against a fake model (`tests/kit/`) |
| `sheet-pane` | Yes: pane headers | Not started (7) |
| `confirm` | Opened by others | Runs unchanged on `src/kit/` against a fake model (`tests/kit/`) |
| `agents`, `menu`, `new-menu`, `toast`, `peek`, `picker`, `prompt`, `help` | Opened by others | Not started (1, 3, 13) |
| `machine-add` | Opened by others | Not started (4, 5, 6; 4 and 5 open) |
| `changes`, `files`, `worktree` | `panel`, dialogs | Not started |
| Settings, palette, welcome frames | Opened by commands | Not started (3, 8, 10, 11) |
| whatsnew | Opened by commands | This project's notes (10) |
| feedback | Opened by commands | Not supported (11) |
| `workspace-chrome` | No (it holds the shared icons) | Its icons used by the others |
| `spaces`, `tabs`, `pane`, `workspace-status`, `terminals-bar`, `terminals-pane` | No (other layouts) | Not supported (14) |
| `win98` | Herdr 98 only | Not supported (14) |
