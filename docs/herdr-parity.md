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

Agreed with the owner on 2026-12-04.
"As the Herdr app" means no deviation: the app does what herdr-app does,
through the in-app core.

| # | Where | The Herdr app | In the app |
| --- | --- | --- | --- |
| 1 | New space with no machine named: `+`, menus, palette, picker, welcome | A person's new space goes on the shown space's machine; with no space shown, on this computer (`new_space_machine`, `src/window.rs:5883`; the owner saw the first on `x870elite`) | As the Herdr app. With no space shown: the only connected machine, else it asks which; with no machine, Add machine opens |
| 2 | Sidebar group, machine menu and footer (`sheet-side`) | A "This computer" group with New space there, a row in the machine menu, the footer's label | Left out: only machines added |
| 3 | A machine that needs a login (`needs_login`): sidebar, toast, Settings, welcome | Tells the person to run `hc machine login <m>` in a terminal | The device key's `authorized_keys` line to add there, and Try again |
| 4 | Add machine's host list | Hosts from `~/.ssh/config` and its Includes | As the Herdr app, over the app's own home: Add machine lists the hosts of its `~/.ssh/config`, which the app's SSH reads as ssh would. Add machine writes a `Host` for a typed target; Settings edits the file (DESIGN.md, *Credentials*) |
| 5 | Add machine, when the machine needs something (`hc_missing`, `incompatible`, `login_needed`, `auth_failed`, `host_key`) | ssh would ask in a terminal, so the dialog says to run `hc machine add` there | The app's SSH asks in the page instead: a new host key's fingerprint to confirm, the device key's line where ssh would ask for a password. Then the add goes on as Herdr's quiet path; the mod is unchanged |
| 6 | Settings > Machines > Update, and Add machine's install | Copies this computer's hc to the machine (`hc machine update`, `--install`) | As the Herdr app, as far as the result goes: the in-app core has no hc binary to copy, so it has the machine update itself (`hc update` there) or run hc's own installer there |
| 7 | Folders shown as `~/…` | Shortened with this computer's `home()` | As the Herdr app: `home()` is the app's own home, so a machine's folders show in full, as a remote machine's do on a laptop whose home differs |
| 8 | Font choices (Settings > Look) | This computer's fonts (`fonts()`) | The fonts the app bundles, and the system's default monospace |
| 9 | This computer's files: `home()`, `readTextFile`, `pickFolder`, `pickFiles` | The real home and the system's pickers | The app's own home (4) can be read but not written; no pickers for it. `appHome()` (settings, keys, layouts) stays writable |
| 10 | Updates (Settings > Updates, the update dot, whatsnew) | The app's and the core's own updater, release notes | This project's versions and release notes, from its own commits; no core row. Later, perhaps an IWA update manifest at a public URL (where it is hosted: the owner's decision) |
| 11 | Telemetry and feedback | Telemetry settings; feedback sent to Herdr's service | Not implemented: the app sends nothing |
| 12 | Window chrome | macOS traffic lights, window buttons, zoom | ChromeOS's own window frame; the app also works as an ordinary web app outside the IWA |
| 13 | Keys (help, Settings) | macOS and other desktop key names | ChromeOS key names (Search for Super) |
| 14 | Layouts | Herdr, Terminals, Herdr 98 (`win98`) | Herdr's default layout (`layouts/main.json`) only |

`watchFolder` runs in the Herdr app only for spaces on this computer, so it
never runs in the app, and remote spaces poll as they do on a laptop: no
deviation.

## Mod patches

A deviation that cannot be met outside a mod is met by a patch to herdr-app's
defaults, in `patches/herdr-app/NNNN-*.patch`.
`scripts/herdr-app-defaults.mjs` copies `upstream/herdr-app/defaults` and
applies the patches to the copy, in order, at build time; the submodule's
working tree is never changed. A patch that no longer applies fails the
build. Each patch is the smallest change that meets its deviation, and
nothing else.

| Patch | Deviation | What it changes |
| --- | --- | --- |
| `0001-sheet-side-no-this-computer.patch` | 2 | `sheet-side`: no This computer group (`spaces.js`), no This computer row in the machines menu (`menus.js`), and the footer says Machines with the server icon when no space is shown (`main.js`) |
| `0002-search-key-name.patch` | 13 | `formatShortcut` in `help`, `menu`, `new-menu` and `sheet-side` names the platform key Search instead of Super |
| `0003-device-key-line.patch` | 3 | `sheet-side` (`spaces.js`): for a machine in `needs_login`, the tooltip and the note under its header give the device key's `authorized_keys` line (read from `~/.ssh/id_ed25519.pub` in the app's home) with Copy and Try again, which runs `hc machine login <m>`; `toast`: a needs-login toast says the same, copies the line, and has Try again |

Add machine (`machine-add`) carries no patch. Deviations 4 and 5 are met
under it, in `hc machine add` (`app/add.ts`): a typed target gets a `Host`,
and the app's SSH asks in the page (`app/questions.ts`) for a first-use host
key and, when the machine refuses the device key, shows its line with Try
again. The add then answers as Herdr's quiet path does, and its errors avoid
the words that make the dialog say to run `hc machine add` in a terminal.

## The window

`src/workspace/` draws the window as herdr-app's `src/window.rs` does, over
the herdr module's model: the shown layout with its option sets, mod blocks,
the active tab's panes in the layout's pane frame, the overlays, and the
keyboard (`keys.json`). Each pane's terminal is Doriterm's (its ghostty
engine and `@wterm/dom` renderer, imported unchanged), attached through the
in-app core. Terminal size is negotiated as herdr-app does it: with a core
that offers hc's `size_control`, the view that was last typed into or
focused sets the terminal's size and the others show that grid; the first
focus claims nothing, nor does a reattach (`tests/workspace/size-control.test.ts`).
With a machine whose hc lacks it, as the released 0.1.23 does, the last
view to resize sets the size, as in herdr-app with such a core
(`tests/e2e/iwa.ts`). A machine added while the window is open joins the
sidebar on its next `hc machine ls`, at most 15 seconds later, as in
herdr-app. Where the window does not match herdr-app yet:

| Where | herdr-app | The app now | Why |
| --- | --- | --- | --- |
| First run | Opens the welcome frame (`src/window.rs:926`), whose second page has Add a machine | Opens Add machine when no machine is saved | The welcome frame is not ported yet |
| `terminal.search`, `terminal.adjust_selection`, `terminal.select` of cells | Its own find bar and selection | Reply with an error; `terminal.select` takes `mode: "word"` and `"line"` | `@wterm/dom` has no linear cell selection or find bar to drive from outside |
| `terminal.paste_image` | Pastes an image | Pastes text, as `terminal.paste` | No image upload to a machine yet |
| Terminals of tabs not yet shown | Every tab's terminals are attached | A terminal attaches once its pane is first drawn, and stays attached while its pane is in a tab | Fewer streams at start; status comes from the core's listing either way |
| `pane.go` into a mod block | Also goes to a focusable mod block, and out of a zoomed pane | Goes between the shown tab's panes | No mod in `main.json` is focusable |
| Pane header in the program's color (`program_background`) | The header and rim take the program's background | The header keeps the theme's background | The terminal's background is not read back from the renderer yet |
| Corners (`corners.outside`) | Cuts corners and paints outside them in the named color | CSS border radius; what is behind shows outside | Same look on `main.json`'s colors |
| Dragging panes (`pane_grip`), floats | Drag a pane to move it; floating mods | Not drawn | Not used by `main.json`'s mods; a later step |

## Status of each mod

| Mod or frame | Placed by `main.json` | Status |
| --- | --- | --- |
| `sheet-side` | Yes: the sidebar | Runs in the main layout (`src/workspace/`) on `src/kit/` and the herdr module (`src/herdr/`) over the in-app core (`tests/herdr/`), with deviation 1's machines menu, patch 0001 for deviation 2, patch 0002 for deviation 13 and patch 0003 for deviation 3 (`tests/e2e/iwa.ts`) |
| `sheet-tabs` | Yes: the tab row | Runs unchanged in the main layout over the in-app core with two machines (`tests/herdr/`), and against a fake model (`tests/kit/`) |
| `sheet-pane` | Yes: pane headers | Runs unchanged on each pane's frame (`tests/herdr/`) |
| `confirm` | Opened by others | Runs unchanged (`tests/herdr/`, `tests/kit/`) |
| `menu`, `toast`, `peek`, `picker`, `prompt`, `help` | Opened by others | Run unchanged but for patch 0002 (deviation 13) in `menu` and `help` and patch 0003 (deviation 3) in `toast`, opened by right-click, keys, failed commands and `terminal.peek` (`tests/herdr/`) |
| `agents`, `new-menu` | Opened by others | Load and render with no errors; the e2e tests start no agent, so `agents` is seen empty. `new-menu` carries patch 0002 |
| `machine-add` | Opened by others | Runs unchanged in the app (`tests/e2e/iwa.ts`), from the sidebar's machine menu, `mod.open machine-add`, and at start with no machine; 4 and 5 are met in `hc machine add`. Not yet: 6, so a machine without hc fails to add with the core's error |
| `changes`, `files`, `worktree` | `panel`, dialogs | Not started |
| Settings, palette, welcome frames | Opened by commands | Not started (3, 8, 10, 11) |
| whatsnew | Opened by commands | This project's notes (10) |
| feedback | Opened by commands | Not supported (11) |
| `workspace-chrome` | No (it holds the shared icons) | Its icons used by the others |
| `spaces`, `tabs`, `pane`, `workspace-status`, `terminals-bar`, `terminals-pane` | No (other layouts) | Not supported (14) |
| `win98` | Herdr 98 only | Not supported (14) |
