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
  `confirm`, `prompt`, `peek`, `changes`, `files` (its viewer is read-only
  in herdr-app too), `worktree` (its settings from `appHome()`, the app's
  store). Their calls on machines all take `on`, which the in-app core
  routes.
- **Settings and other files.** `settings.json`, `keys.json`, layouts and the
  per-screen files keep their formats in the app's own storage, behind a
  virtual `appHome()`, so the Settings frame and the mods read and write them
  as on a laptop.
- **`hc(args)`.** The shipped mods and frames run only `hc machine ls`,
  `machine add`, `machine rm`, `machine rename`, `machine login`,
  `machine update` and `hc label`, which the in-app core answers
  (`src/herdr/hc-cli.ts`; `machine update` as deviation 6 says).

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
| 9 | This computer's files: `home()`, `readTextFile`, `pickFolder`, `pickFiles` | The real home and the system's pickers | The app's own home (4) can be read, and of it only `~/.ssh/config` written, which Settings edits (4); no pickers for it. `appHome()` (settings, keys, layouts) stays writable |
| 10 | Updates (Settings > Updates, the update dot, whatsnew) | The app's and the core's own updater, release notes | This project's versions and release notes, from its own commits; no core row. Later, perhaps an IWA update manifest at a public URL (where it is hosted: the owner's decision) |
| 11 | Telemetry and feedback | Telemetry settings; feedback sent to Herdr's service | Not implemented: the app sends nothing |
| 12 | Window chrome | macOS traffic lights, window buttons, zoom | ChromeOS's own window frame; the app also works as an ordinary web app outside the IWA |
| 13 | Keys (help, Settings) | macOS and other desktop key names | ChromeOS key names (Search for Super) |
| 14 | Layouts | Herdr, Terminals, Herdr 98 (`win98`) | Herdr's default layout (`layouts/main.json`) only |
| 15 | Terminals of panes not shown (another tab or space) | Every tab's terminals stay attached while the window is open (`src/window.rs:1761`) | A terminal attaches when its pane is first drawn; one whose pane has not been drawn for 2 minutes lets go of its stream, and attaches again when its pane is drawn, the core repainting its screen and history. Its status and agent state come from the core's listing and events, so the sidebar and tab marks stay right; `terminalRows()` answers null meanwhile, as without a view. Agreed with the owner, 2026-12-05: a terminal printing in another space cost the main thread about 8% with nothing of it on screen, 3.5% once detached (docs/power.md) |

`watchFolder` runs in the Herdr app only for spaces on this computer, so it
never runs in the app, and remote spaces poll as they do on a laptop: no
deviation. `files`, `changes` and `worktree` need no patch: every call they
make on a machine already takes `on`, and `files` opens its viewer
read-only in herdr-app too.

## Proposed: This computer, terminal only

Agreed in outline with the owner, 2026-12-05 (PLAN.md, *After M5: This
computer, terminal only*). Each row replaces the deviation above once it is
built.

| # | Now | Proposed |
| --- | --- | --- |
| 2 | No This computer: patches 0001 and 0005 | As the Herdr app: This computer's group, menu row and footer label, with New space there. Its spaces open terminals only, in the app's own shell; no agents run there |
| 3 | The device key's line and Try again (patches 0003, 0006) | As the Herdr app: run `hc machine login <m>` in This computer's terminal, which the shell runs. The device key's line stays where the login fails for want of it |
| 5 | The app asks in the page (`app/questions.ts`) | As the Herdr app: `hc machine add` in This computer's terminal asks there, as ssh would |
| 9 | The app's home, readable only | This computer's files are the app's home; the shell's commands and Settings write it, mods read it |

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
| `0004-frames-search-key-name.patch` | 13 | `formatShortcut` in the palette and the welcome names the platform key Search |
| `0005-frames-no-this-computer.patch` | 2 | Settings > Machines has no This computer row (nor WSL's) and says "No machines yet." with none; the welcome's machine list has no This computer row |
| `0006-frames-device-key-line.patch` | 3 | Settings > Machines and the welcome's second page: for a machine in `needs_login`, the device key's line with Copy and Try again, as 0003 |
| `0007-settings-ssh-config.patch` | 4 | Settings > Machines gains an "ssh config" group: the app home's `~/.ssh/config` as it is, and Edit, with a text area, Cancel and Save. Save writes with compare-and-swap; when the file changed meanwhile, the error says so, the draft stays, and Reload reads it again |
| `0008-settings-own-updates.patch` | 6, 10 | Settings > Updates: no herdr-core group, and the app's row says it installs as an app rather than "a build from source"; a machine's Update says it updates hc there |
| `0009-frames-no-feedback-telemetry.patch` | 11 | Settings has no Privacy section and no Send feedback button; the welcome's last page and What's new drop their "Send feedback" lines |
| `0010-welcome-main-layout-only.patch` | 14 | The welcome's last page drops its card on more layouts (Herdr 98) in Settings |
| `0011-welcome-no-own-computer.patch` | 9, 14 | The welcome's first page says the terminals run in herdr-core on the machines added, not on this computer, and drops *Coming from herdr?*; the last page drops *Make it yours* (an agent editing `~/.config/herdr-app`) |

The palette and What's new carry no patch but 0004 and 0009: the commands the
app does not run (deviations 10, 11, 12 and 14) are left out of `commands()`
(`src/herdr/window.ts`, `CUT`), so the palette does not offer them.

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
herdr-app. A popup overlay (a menu, the machines menu, the agents' sort
menu) opens at the last mouse press, as herdr-app's `pointer`, and one
that would cross the window's right or bottom edge moves back to end 8 px
inside (`position_popup`; `placePopup` in `src/workspace/geometry.ts`); it
does not flip to the press's other side. A gpui-base `Popup` (Settings'
font list) hangs from its trigger's bottom-left corner, kept 8 px inside
the window (`popupCorner` in `src/kit/element.js`). Compared with the
Herdr app 0.1.20: `dist/reference/nf-ref-machines-menu.png` and
`dist/herdr-e2e-shots/machines-menu.png`. Where the window does not match
herdr-app yet:

| Where | herdr-app | The app now | Why |
| --- | --- | --- | --- |
| The welcome's text | Page 1 and 4 speak of herdr-core on this computer, "Coming from herdr?" with `herdr-app --skill`, and an agent reading `~/.config/herdr-app/AGENTS.md` | As herdr-app | Unchanged text; this computer and its config do not exist in the app; changing it is for the owner to decide |
| The welcome after an update from 0.3.0 or version 2 | Shown once on a first install (`frame.welcomed` unset) | Shown once on the first launch of this version, since no version before had it | As herdr-app's rule; those versions had no welcome to record |
| Settings > Look: terminal font weight, bold weight, cell width | The terminal draws with them | Written to `settings.json`; the terminal does not apply them yet | `@wterm/dom` takes a font family, size and line height only |
| Settings > Machines > Update | Copies this computer's hc | Runs `hc update` there, or hc's installer (deviation 6); shown, as in herdr-app, only for a machine whose hc is older than the in-app core's 0.1.23 | Not tried on a real machine with an older hc yet |
| What's new media | Pictures from release notes | None: the notes are text only | `CHANGELOG.md` has no pictures (deviation 10) |
| `terminal.search`, `terminal.adjust_selection`, `terminal.select` of cells | Its own find bar and selection | Reply with an error; `terminal.select` takes `mode: "word"` and `"line"` | `@wterm/dom` has no linear cell selection or find bar to drive from outside |
| `terminal.paste_image` | Pastes an image | Pastes text, as `terminal.paste` | No image upload to a machine yet |
| `pane.go` into a mod block | Also goes to a focusable mod block, and out of a zoomed pane | Goes between the shown tab's panes | No mod in `main.json` is focusable |
| Pane header in the program's color (`program_background`) | The header and rim take the program's background | The header keeps the theme's background | The terminal's background is not read back from the renderer yet |
| Corners (`corners.outside`) | Cuts corners and paints outside them in the named color | CSS border radius; what is behind shows outside | Same look on `main.json`'s colors |
| Dragging panes (`pane_grip`), floats | Drag a pane to move it; floating mods | Not drawn | Not used by `main.json`'s mods; a later step |

## The panels

`files` and `changes` run unchanged in the layout's `panel`, opened by the
tab row's Files and Changes buttons, `layout.select` and the welcome's page 3;
`worktree` runs unchanged from the space menu and `new-menu`. Each git, sh
and file read goes to the space's machine through the in-app core
(`tests/herdr/panels.test.ts`, `tests/e2e/iwa.ts`). They draw on two kit
pieces made for them, `src/kit/editor.js` (gpui-base's `Editor`, read-only)
and `v_virtual_list` (`src/kit/gpui-base.js`), and on three rules of
herdr-shell's runtime that the kit keeps (`src/kit/host.js`,
`src/kit/element.js`):

- `localeCompare` compares code points, as QuickJS does, so `README.md`
  sorts before `package.json`, as in herdr-app's tree.
- A host call that a mod awaits (`exec`, `readTextFile`, `hc`, `cx.sleep`
  and the rest) resumes as the copy that made it, so `props()` and live
  reads work after the await, as herdr-shell resumes a copy's task.
- Text keeps its spaces, as GPUI shapes them: a diff line's indent shows.

Compared by sight with the Herdr app 0.1.20 in the reference container on
the same repository with real git (2026-12-05, `tests/reference/panels.sh`:
`dist/reference/nf-ref-*.png` beside `dist/herdr-e2e-shots/s6-*.png`), the
panels match: the header, the tree with its git marks (`A`, `M`), the
gutter, the 23 px code rows, Changes' list with its counts (3 files, +7
−5; `old.txt` −2, `src/main.js` +7 −3), the diff's hunk header, numbers
and red and green rows, the commit box, the space menu's worktree rows,
and the worktree dialogs' text (New, Open with its two checkouts, Remove).
A line of a dialog can break a word later than GPUI breaks it (Remove's
"The branch stays."): DOM text is a little narrower. Where they do not:

| Where | herdr-app | The app now | Why |
| --- | --- | --- | --- |
| The viewer's colors | syntect's Sublime grammars name each scope (`syntax.rs`) | A tokenizer per language family (`src/kit/syntax.js`) that gives the names those grammars give on the reference's sample files (`tests/kit/syntax.test.ts`); a rare construct, an embedded language or a language it does not know is drawn differently or plain | No syntect in the browser |
| The viewer's reading aids | gpui-base's `Editor`: brace folding (`folding`, on by default), a selection the editor draws over the whole text | No folding; the browser's selection, which a drag extends over the rows drawn only (Ctrl+A then copy gives the whole file) | The kit's `Editor` is read-only and draws only the rows on screen; `files` asks for nothing more |
| The viewer's text | Drawn by GPUI in the terminal font | The same font and size in DOM text: the same rows, a glyph's antialiasing differs | DOM rendering |

## Status of each mod

| Mod or frame | Placed by `main.json` | Status |
| --- | --- | --- |
| `sheet-side` | Yes: the sidebar | Runs in the main layout (`src/workspace/`) on `src/kit/` and the herdr module (`src/herdr/`) over the in-app core (`tests/herdr/`), with deviation 1's machines menu, patch 0001 for deviation 2, patch 0002 for deviation 13 and patch 0003 for deviation 3 (`tests/e2e/iwa.ts`) |
| `sheet-tabs` | Yes: the tab row | Runs unchanged in the main layout over the in-app core with two machines (`tests/herdr/`), and against a fake model (`tests/kit/`) |
| `sheet-pane` | Yes: pane headers | Runs unchanged on each pane's frame (`tests/herdr/`) |
| `confirm` | Opened by others | Runs unchanged (`tests/herdr/`, `tests/kit/`) |
| `menu`, `toast`, `peek`, `picker`, `prompt`, `help` | Opened by others | Run unchanged but for patch 0002 (deviation 13) in `menu` and `help` and patch 0003 (deviation 3) in `toast`, opened by right-click, keys, failed commands and `terminal.peek` (`tests/herdr/`) |
| `agents`, `new-menu` | Opened by others | Run unchanged but for 0002 (13) in `new-menu`. `new-menu` lists the machine's agents (`knownAgents` over its login shell), and one started from it that reports over OSC 7501 shows as Working, then Needs you, in the sidebar, with its tab's spinner and dot; `agents` opens its sort menu (`tests/herdr/panels.test.ts`, with a stand-in for Claude Code). Not tried: a real coding agent, and the Done alert and sound |
| `machine-add` | Opened by others | Runs unchanged in the app (`tests/e2e/iwa.ts`), from the welcome, the sidebar's machine menu, `mod.open machine-add`, and at start with no machine once welcomed; 4 and 5 are met in `hc machine add`. Not yet: 6's install, so a machine without hc fails to add with the core's error |
| `changes`, `files` | Yes: `panel` | Run unchanged over the in-app core, opened from the tab row, `layout.select` and the welcome's page 3: Files' tree with git marks and its read-only viewer; Changes' list, diffs in `v_virtual_list`, and Commit (`tests/herdr/panels.test.ts`, `tests/e2e/iwa.ts`; *The panels*) |
| `worktree` | Opened by others | Runs unchanged from the space menu and `new-menu`: New, Open and Remove, with `worktrees.directory` from `appHome()`'s `settings.json` (`tests/herdr/panels.test.ts`, `tests/e2e/iwa.ts`) |
| Settings | Opened by `app.settings`, the sidebar's gear, the palette | Runs as herdr-app's `frame-settings` with patches 0005 to 0009 (2, 3, 4, 6, 10, 11); Look writes `settings.json` and applies at once; Machines renames, removes and updates over the in-app core and edits `~/.ssh/config`; fonts as 8 (`tests/herdr/`, `tests/e2e/iwa.ts`) |
| palette | Opened by `app.palette`, Search or run | Runs unchanged but for 0004 (13); offers only the commands the app runs (`tests/herdr/`) |
| welcome | Opened on a first install and by `app.welcome` | Runs with 0004, 0005, 0006, 0009, 0010 and 0011 (13, 2, 3, 11, 14, 9); its Add a machine opens Add machine (`tests/herdr/`, `tests/e2e/iwa.ts`) |
| whatsnew | Opened by `app.whats_new` and for a spotlight | Runs unchanged but for 0009 (11), with this project's notes, `CHANGELOG.md` (10) |
| feedback | Opened by commands | Not supported (11) |
| `workspace-chrome` | No (it holds the shared icons) | Its icons used by the others |
| `spaces`, `tabs`, `pane`, `workspace-status`, `terminals-bar`, `terminals-pane` | No (other layouts) | Not supported (14) |
| `win98` | Herdr 98 only | Not supported (14) |
