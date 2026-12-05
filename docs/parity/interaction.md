# Parity: interaction mods and frames (herdr-app a5b0c75000d0)

Scope: mods `agents`, `menu`, `new-menu`, `confirm`, `toast`, `peek`, `picker`, `prompt`, `help`;
frames `palette`, `welcome`, `whatsnew`, `feedback`. Paths are relative to
`herdr-app/defaults/` unless they start with `src/`. Sizes count `main.js` (plus helper files where
noted); every `mod.json` is one line.

A fact used in several rows: `space.new` without `machine` (or with `machine: ""`) makes the space on
this computer. `src/window.rs:3398` passes `machine` through `.filter(|m| !m.is_empty())`, so both
mean `None`, which is the local machine.

## Mods

| Mod/frame | What the person sees and can do | herdr.d.ts functions and commands | What it needs from this computer (file:line) | Chromebook verdict | Size (lines) |
|---|---|---|---|---|---|
| agents | Sidebar list of agents, sorted by **Priority** (sections Needs you / Done / Working / Idle) or **Grouped by space**; a sort button opens a popup (this mod with `props.sortMenu`). Each row: program icon, name, `· detail`, machine name for remote agents, time since its state changed, status (spinner, "Needs you" badge, dot, ring); hover shows a pin/unpin button. Sub-agents show as a tree under their parent, foldable; group headers fold too. In the narrow rail (sidebar < 160 px) rows are numbers plus status, and `»` widens the sidebar. | `agents`, `terminals`, `panes`, `focused`, `spaces`, `theme`, `shared`/`setShared` (`agents.sort`, `sidebar.width`, `sidebar.collapsed`), `setAgentOrder`, `openOverlay`, `closeOverlay`, `props`, `window`, `layout`. Commands: `pane.focus`, `terminal.peek`, `terminal.pin`, `layout.resize`. Also `localStorage` (`changed`, `pins`). | No local-only API. Local-machine assumption: `machine = a.address.includes("/") ? …split("/")[0] : null` (`mods/agents/main.js:307`) shows a machine label only for remote agents; on a Chromebook every address has a prefix, so every row gets the label (`:374`). `window()?.platform === "macos"` picks the rail width 76 vs 44 (`:25`). `localStorage` is the mod's own store (`:89-93`, `:112`, `:131-132`), not the OS. | deviation: every row shows its machine name. Suggest hiding the label when only one machine is connected, or when it equals the shown space's machine. Otherwise as is (`localStorage` maps to the web's). | 474 |
| menu | Keyboard-driven context menu popup (Up/Down, Enter, Esc) with an icon and the bound key per item. **Pane**: Rename, Split right, Split down, Zoom, Send right-clicks to pane / Use Herdr right-click menu, Send back to `<parent>`, Close pane. **Tab**: Rename, New tab, Close. **Space**: Rename, New worktree / Open worktree (in a git checkout), Remove worktree (linked worktree), Close. **Global**: New space, Keybinds, four Theme entries. | `run`, `props`, `closeOverlay`, `openOverlay` (`worktree` dialog), `theme`, `keys`, `window`, `terminals`, `spaces`, `panes`, `exec`. Commands: `pane.rename`, `pane.split`, `pane.zoom`, `pane.close`, `terminal.right_click`, `terminal.park`, `tab.rename`, `tab.new`, `tab.close`, `space.rename`, `space.close`, `space.new`, `app.help`, `app.theme`. | `exec("git", …, { cwd: folder, on })` with `on = space.machine` (`mods/menu/main.js:18-19`, `:154`): remote when the space is remote, so it works through the core. Global **New space** runs `space.new {}` with no machine (`:73`), which makes a space on this computer. Shortcut labels branch on macOS (`:140`). | deviation: global **New space** (`:73`) has no machine. Suggest passing the shown space's machine, or opening a machine choice (as the picker's "new space on X" rows). The git check and the rest are as is. | 208 |
| new-menu | The **+** popup: **Terminal** (new tab, with its key), "Start an agent" list (installed agents numbered 1-9, up to two "not installed" ones greyed; "Checking installed agents…" / "Could not check installed agents"), **New space**, **New worktree…**, **Open worktree…**. Digit keys 1-9 start that agent. Cached agent list per machine shows at once while it checks again. | `theme`, `spaces`, `panes`, `knownAgents`, `run`, `openOverlay` (`worktree`), `closeOverlay`, `props`, `window`, `keys`, `shared`/`setShared` (`new-menu.agents`). Commands: `tab.new` (with `argv` for agents), `space.new`. | `knownAgents({ on: machine })` with `machine = spaces().find(s => s.active)?.machine` (`mods/new-menu/main.js:62`, `:69`): with no shown space, `machine` is `undefined`, so it asks this computer; the cache key is `""` for local (`:63`). **New space** runs `space.new` with no args (`:105`): this computer. | deviation: with no space shown, `knownAgents` (`:69`) and **New space** (`:105`) target this computer. Suggest a default machine (last used or the only connected one), or disabling these rows until a space exists. | 109 |
| confirm | Dialog: title (default "Are you sure?"), detail text, **Cancel** and **Confirm**. Enter confirms (runs the given command), Esc cancels. | `run`, `props`, `closeOverlay`, `theme`. Runs `props.command` (for example the `space.close {confirmed: true}` the app sends). | None. | as is | 53 |
| toast | Notification card: icon or colored dot by level, title, first line of body; click runs its `action` and dismisses. A body "`<m>` needs login; run hc machine login `<m>`" turns into "`<m>` needs a login: run" plus the command and a **Copy** button. | `props`, `closeOverlay`, `run`, `theme`. Runs `props.action`. | Assumes a local shell: the login case tells the person to run `hc machine login <m>` in a terminal (`mods/toast/main.js:15-16`, `:39`, `:41-46`). A Chromebook has no local terminal or `hc`. | deviation: replace the copy-the-command login hint with an in-app action (for example a **Log in** button that runs the in-app core's machine login flow). The rest as is. | 49 |
| peek | Bar on top of a peeked terminal (overlay): status glyph (spinner frames), icon, name, status word, "from `<parent>`", **↗ go to** (it has a pane) or **↗ keep** (keep as a tab in a space on its machine), **✕**. | `agents`, `terminals`, `panes`, `spaces`, `run`, `theme`, `props`, `closeOverlay`. Commands: `space.select`, `pane.focus`, `terminal.keep`. | `keepSpace` treats an address without `/` as this computer and compares with `s.machine ?? null` (`mods/peek/main.js:34-38`). On a Chromebook every address has a prefix, so the `null` case never matches; nothing breaks. | as is (the in-app core must keep `machine/` prefixes on addresses and spaces' `machine` consistent). | 102 |
| picker | "Go to…" popup: filter field, spaces with something running first (blocked first) with their tabs (status glyph, "needs you"/"finished", agent names, `+N` helpers), quiet spaces folded under "earlier: N quiet spaces". Last rows: **new tab**, **new space** (this computer), **new space on `<m>`** per connected machine. Up/Down, Enter, Ctrl+D closes the selected tab, Esc. | `agents`, `spaces`, `terminals`, `run`, `hc` (`machine ls --json`), `theme`, `settings` (`zoom`), `props`, `closeOverlay`, `shared`/`setShared` (`space.colors`). Commands: `tab.select`, `tab.new`, `tab.close`, `space.new {machine}`. | Always adds a **new space** row with `machine: null` (`mods/picker/main.js:108`), which runs `space.new { machine: "" }` (`:125`), a space on this computer; its label is "new space" (`:196`). `hc(["machine","ls","--json"])` (`:64-65`) must be answered by the in-app core. | deviation: drop the `machine: null` row (`:108`) and keep only the per-machine rows (`:109`), served by the in-app core's `machine ls`. | 285 |
| prompt | Dialog: title, **Name** field (prefilled and selected), optional hint, **Cancel** / **Save**. Enter saves (runs the command with `name`), Esc cancels. | `run`, `props`, `closeOverlay`, `theme`. Runs `props.command` with `{ name }` (for example `tab.rename`, `mod.clone`). | None. | as is | 50 |
| help | "Keybinds" dialog: filter field, then every binding grouped as spaces, tabs, panes, agents, terminal, window, each "shortcut → action words" (section noted when not global). Esc closes. | `keys`, `props`, `closeOverlay`, `theme`, `window`. | No local-only API. Shortcut labels branch on `window()?.platform === "macos"` (`mods/help/main.js:84`); others show "Super". `keys()` comes from the app's `keys.json` (in `appHome()` on desktop). | as is, with two notes: the port must supply `keys()` from in-app storage, and should label `platform` keys as ChromeOS does (Search/Launcher) rather than "Super". | 140 |

## Frames

| Mod/frame | What the person sees and can do | herdr.d.ts functions and commands | What it needs from this computer (file:line) | Chromebook verdict | Size (lines) |
|---|---|---|---|---|---|
| palette | Command palette popup: search field, list grouped Recent, Tab, Pane, Space, Layout, Terminal, Agent, Window, Mod, App when empty; fuzzy-ranked with highlighted letters while typing; each row shows its bound key. Entries: named commands, one "Layout: X" per layout, one "Theme: X" per theme of the current lightness, any unnamed app command without required args, and mods' own `palette` entries from their `mod.json`. Enter runs (Duplicate mod asks a name with `prompt`), Up/Down, PageUp/PageDown, Esc. Remembers the last 20 picks. | `appHome`, `commands`, `layouts`, `keys`, `run`, `theme`, `themes`, `settings` (`dark`), `props`, `closeOverlay`, `openOverlay` (`prompt`), `shared` (`layout`), `window`. Commands: all of `NAMED` (`frame/palette/main.js:25-64`) incl. `mod.open {picker}`, `layout.switch`, `layout.reset`, `layout.clone`, `mod.clone`, `window.minimize/maximize/close`, `app.settings`, `app.help`, `app.welcome`, `app.whats_new`, `app.reset`, `app.zoom_*`, `app.quit`, `app.theme`. Also `fs/promises` (`exists`, `readdir`, `readFile`) and `localStorage` (`recent`). | Reads the person's mods folder from disk: `import { exists, readdir, readFile } from "fs/promises"` (`frame/palette/main.js:11`), `modPalettes(appHome())` (`:83-111`, `:292`). **New space** runs `space.new {}` (`:38`): this computer. `layout.clone` / `mod.clone` (`:45-46`, `:308-314`) write copies into `appHome()` on desktop. Window entries are hidden only on macOS (`:152`); `app.quit` (`:63`). | deviation: (1) read mods' `palette` lists from the port's mod registry instead of `fs/promises` + `appHome()`; (2) **New space** needs a machine (as in `menu`); (3) `layout.clone`/`mod.clone` must write to in-app storage, or be hidden; (4) map `window.*` and `app.quit` to the IWA window (or hide `window.minimize`/`maximize` where ChromeOS gives its own controls). | 473 (+ `command.svg`) |
| welcome | Movable 4-page window (dots, Back/Next, Esc skips, Left/Right/Enter). **1**: "Herdr runs your terminals in the background", three features, **Appearance** System/Light/Dark, **Size** −/+ zoom, "Coming from herdr?" with a copyable migration line. **2**: "Add your other machines": "This computer" row, each machine with state (needs-login shows a copyable `hc machine login` line), **Add a machine**. **3**: "Choose your panels" (Files, Changes toggles). **4**: palette key, "Make it yours" copyable agent line, `hc` tips, Settings hints. Finish: **Done** or **Open a space**. Records `frame.welcomed`. | `spaces`, `run`, `theme`, `props`, `closeOverlay`, `setShared`/`shared` (`frame.welcomed`, `workspace.panels`), `hc` (`machine ls --json`), `appHome`, `readTextFile`, `writeTextFile`, `settings` (`zoom`), `layout`, `keys`, `window`. Commands: `space.new`, `app.zoom_in/out`, `mod.open {machine-add}`, `layout.hide/show/select`. | Reads and writes `${appHome()}/settings.json` locally for Appearance (`frame/welcome/main.js:98`, `:135-147`). Shows a fixed "This computer … here" row (`:368`). Login hint is a local `hc machine login` command to copy (`:371-373`). Copy lines name local files and the CLI: `~/.config/herdr-app/AGENTS.md` (`:10`, `:487`), `herdr-app --skill` and `~/.config/herdr/config.toml` (`:11`, `:325`). Text says the core runs "on your computer" (`:333`), machines come "from your ssh config" (`:360`), and `hc ls` / `hc attach` work "in any terminal" (`:496`). **Open a space** runs `space.new` with no machine (`:129`). **Add a machine** opens `machine-add` (`:386`), which is out of scope here. | deviation: (1) Appearance must go through the port's settings store, not `readTextFile`/`writeTextFile` on `appHome()`; (2) drop the "This computer" row and say the Chromebook reaches machines through the in-app core; (3) replace copyable `hc machine login` with an in-app login action; (4) rewrite page 1 and page 4 text and the AGENTS.md/migration lines, which assume a local core, CLI and config folder (suggest pointing them at an agent on a remote machine, or dropping them); (5) **Open a space** needs a machine; (6) "from your ssh config" depends on what `machine-add` becomes. | 608 (+ 7 assets) |
| whatsnew | Movable window "What's new in Herdr": for each release in `props.notes`, "Herdr `<version>`" and date, highlight cards (media images, headline, detail), "Also fixed" list. Footer "Something off or missing? Settings › Send feedback." and **Got it**; Enter/Esc close. Marks shown spotlight versions as presented. | `theme`, `props`, `closeOverlay`, `presentUpdateNotes`, `updates` (`notes`), `settings` (`zoom`, in `release-notes.js`). Imports `./release-notes.js` (`versionHeader`, `releaseItems`). | No local-only API in the JS. Depends on the desktop updater: the app opens it with notes from `crate::update_notes` (`src/window.rs:961-971`), and media come as `image(media.path)` paths (`frame/whatsnew/release-notes.js:23`, `:36`) the app ships. | deviation: the port must supply `updates().notes`, media and `presentUpdateNotes` from its own release data (IWA updates replace the desktop updater). The view itself is as is. | 65 + 41 (`release-notes.js`) |
| feedback | Movable window "Send feedback": message box (up to 4000 characters; paste or drop screenshots), up to 3 screenshot thumbnails with ×, **Add screenshot**, optional email, the exact JSON that will be sent, **Cancel** / **Send** (Sending…, then "Sent. Thanks…"). Shows "This build was made from source and doesn't send feedback" when unavailable, and "Drafted by an agent" when `from: "agent"`. | `theme`, `props`, `closeOverlay`, `feedbackPreview`, `feedbackPasteImage`, `feedbackPickImages`, `feedbackAttachImages`, `feedbackClearImages`, `sendFeedback`. All are frame-only (gated on the instance name `frame-feedback`, `src/mods.rs:1360`). | Feedback service: `sendFeedback` (`frame/feedback/main.js:72`) posts to Herdr's feedback endpoint (`src/feedback.rs`). Screenshots are local files: `feedbackPickImages` opens this machine's file picker (`:42`), `on_drop` takes local `e.paths` (`:87-91`), pasted images are saved under `appHome()/data/frame-feedback/` (`src/feedback.rs:35`, `:61`), and thumbnails load by path (`:50`). | deviation: (1) decide whether the Chromebook app sends feedback at all, and to which service; if not, show the unavailable state (`preview.available = false`); (2) if it does, keep screenshots as in-memory blobs (clipboard paste, `<input type=file>`, DOM drop) instead of local paths. | 114 |

## Cross-cutting

**Shared helpers (copied, not imported).**

- `formatShortcut(keys, mac)` is the same 46-line function in five files:
  `mods/menu/main.js:88-133`, `mods/new-menu/main.js:8-53`, `mods/help/main.js:17-62`,
  `frame/palette/main.js:211-256`, `frame/welcome/main.js:23-68`. A DOM port can share one copy;
  it needs a ChromeOS label set (the `platform` key is Search/Launcher there).
- `icon(program, size, color)` (tinted `svg` or `image`) is copied in `mods/agents/main.js:79-82`
  and `mods/peek/main.js:13-16`.
- `find(node, id)` over the layout tree: `mods/agents/main.js:7-14`, `frame/welcome/main.js:75-83`.
- Space colors and avatars in `mods/picker/main.js:13-43` follow "the same rule" as the `spaces`
  mod, through shared `space.colors`.
- `release-notes.js` exists twice: `frame/whatsnew/` and `frame/settings/`, one line apart (the
  version header style).

**Imports between mods.** Only `frame/whatsnew/main.js:4` imports a file (`./release-notes.js`).
Mods reach each other at run time instead:

- overlays: `menu` and `new-menu` open `worktree`; `agents` opens itself as the sort popup;
  `palette` opens `prompt`; `welcome` runs `mod.open {machine-add}`; `palette` runs
  `mod.open {picker}`.
- app-opened: `confirm` (from `space.close` and similar, `src/window.rs:3409`), `toast` (from
  `notify`), `peek` (from `terminal.peek`), `menu` (the layout's `terminal_menu`, default "menu").
- shared keys: `agents.sort`, `sidebar.width`, `sidebar.collapsed`, `new-menu.agents`,
  `space.colors`, `frame.welcomed`, `workspace.panels`, `layout`.
- assets of another mod: `mods/workspace-chrome/*.svg` (spinner, chevrons, pin, check, x, plus,
  search, branch, layers, clock, panel icons) are used by agents, menu, new-menu, picker, palette,
  welcome and whatsnew; `icons/shell.svg` by new-menu; `frame/welcome/herdr.png` by whatsnew.

**How frames differ from mods.**

- Frames are the app's own: embedded in the binary (`build.rs:1-3`), rewritten into
  `appHome()/frame/` on every start (`src/mods.rs:25-30`, `:111-113`), and loaded as
  `frame-<name>` (`src/mods.rs:500`). People can't edit or clone them.
- Only the app opens them, through commands: `app.palette` (popup, id `palette`, toggles),
  `app.welcome` and `app.whats_new` (movable `kind: "window"`), `app.feedback` (window, key
  `feedback`) (`src/window.rs:961-978`, `:3945-3972`). Their overlays carry `frame: true`
  (`src/window.rs:4326`).
- They get APIs mods don't: the `feedback*`/`sendFeedback` functions (only `frame-feedback`,
  `src/mods.rs:1360`); `frame-settings` has its own gate (`:1361`). Telemetry and keys ignore
  `frame-*` names (`src/telemetry.rs:227`, `src/keys.rs:201`).
- Frames draw their own window header (drag by the header, `cursor_grab`, stop propagation on
  controls); mods here are popups and dialogs.

**gpui-kit and gpui-base pieces a DOM port must provide.**

- Elements: `View` (with `init(props, cx)`, `render(cx)`), `div`, `svg(path)` (one-color glyph,
  tinted with `text_color`), `image(path)`, `h_flex`, `v_flex`.
- Inputs: `InputState`/`Input` (`value`, `focus`, `set_selected_range`, events `change`,
  `submit`, `focus`, `blur`) and `TextareaState`/`Textarea` (with `paste_other`), `Scrollbar.vertical(id).mode("always")`.
- Style builders used heavily: flex and sizing (`size_full`, `flex_1`, `min_h(0)`, `w`/`h`),
  spacing, `rounded*`, borders, `bg`, `text_*`, `font_*`, `truncate`, `line_height`, `opacity`,
  `shadow_sm`, `absolute` with `top/left/right/bottom`, `inset_0`, `overflow_hidden`,
  `overflow_y_scroll(bar)`, `.when(cond, fn)`, `.hover(fn)`, `.cursor_pointer/grab`, `.tooltip`.
- Animation: `.spin(ms)` (agents, picker) and `.frames(list, ms)` (peek).
- Events: `on_click`, `on_hover`, `on_mouse_down("left")`, `on_key_down` (with `e.key` names like
  `down`, `enter`, `escape`, `pageup`, and `e.modifiers.control/alt/platform`), `on_scroll_wheel`
  (`e.delta.y` in px), `on_size_change`, `on_drop` (`e.paths`), `cx.stop_propagation()`.
- Context: `cx.notify()`, `cx.spawn(async)`, `cx.timer.every/after`, `cx.focus_handle()` with
  `.focus()` and `track_focus`, `cx.write_to_clipboard`.
- Per-mod `localStorage` (agents, palette).
- Overlay kinds `popup`, `dialog`, `window` (movable, keyed), with `props().overlay` and Esc
  handling.

Picker and palette also place rows absolutely from a height model and scroll by hand to keep the
selection visible (`mods/picker/main.js:144-162`, `frame/palette/main.js:363-392`), because GPUI
rounds heights. A DOM port can use a normal scrolling list with `scrollIntoView` instead.
