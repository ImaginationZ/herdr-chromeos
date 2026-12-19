# Herdr app API parity: herdr.d.ts → ChromeOS IWA port

Sources (read-only, never built or run):

- herdr-app `a5b0c75000d0`, called "app" below. Paths are relative to its `src/`, unless they start with `defaults/`.
- herdr-core `0b968a2f4218`, called "core" below. Paths start with `core:`.

Verdict key:

- **TS over hc**: reimplement in TypeScript on the hc client. The hub, an in-app core, must route the named RPCs to `machine/…`.
- **TS app state**: pure browser state. Persist it in IndexedDB or a virtual app home, not on a filesystem.
- **local-only: cut**: it needs this computer's OS, filesystem, processes or Herdr's own update and telemetry. The browser has none of these, so stub it or reject it.

Conventions in the app that the port must keep:

- `machine` is `null` for "this computer". In the port there is no local machine, so every `on: null` or local path either goes to the in-app core or is rejected.
- Remote space, tab and pane ids are `machine/<id>`, built by `mirror::qualify` (mirror.rs:67). Ids are stored without the prefix in that machine's document and in labels (`mirror::local`, mirror.rs:71).
- `herdr.run()` validates arguments synchronously and throws on unknown arguments (mods.rs:1508-1510, commands.rs:135). Everything else is queued through `Request::Run` (mods.rs:1517) and runs on the next UI turn, in order (window.rs:4437). It always returns `null`. Failures become an error toast, `"<name> failed"` (window.rs:3267-3278).

---

## 1. Functions and types in `defaults/herdr.d.ts`

All functions are registered in `mods::module` (mods.rs:1353-1634). Every "Live" reader goes through `reader()`/`read()` (mods.rs:909-976). A mod copy re-renders only when a snapshot key it read changes revision (`LiveReads`, mods.rs:892-907, `snapshot_changed` mods.rs:978).

| API (d.ts line) | What it does | Implemented in | Backed by | Port verdict | Notes |
|---|---|---|---|---|---|
| `ExecResult` type (4) | `{code, stdout, stderr}` | mods.rs:1345 (`exec_future` builds it) | — | TS app state (type) | `code` is -1 when there is no exit code (mods.rs:1176, 1151). |
| `exec(command, args?, {cwd?, on?, timeout?})` (14) | Runs a program, here or on a machine | mods.rs:1370-1374; `exec_limit` 1077; `run_blocking` 1100; `run_remote_with_limit` 1158; `exec_future` 1328 | `on` set: subprocess `hc exec --json --on M --timeout S [--cwd C] -- cmd args` (mods.rs:1160-1166). That is core RPC **`machine.exec`** (core: cli.rs:881). stdout and stderr come back base64 (mods.rs:1174). `on` null: local `std::process` with `HOME`/`PATH` | `on` set: **TS over hc** (`machine.exec {argv, cwd, on, timeout}`). `on` null: **local-only: cut** (reject) | Timeout is in ms, default 30 000, capped at 600 000, rejects ≤0 or non-number (mods.rs:1073-1084). The remote wrapper waits limit+5 s (mods.rs:1167). `timed_out:true` becomes a rejection (mods.rs:1171-1173). `{error:{message}}` becomes a rejection. Output is capped at 8 MiB locally (mods.rs:1075); the core caps stdout at 8 MB and stderr at 1 MB (schema ExecResult). Shipped mods `changes`, `files`, `spaces`, `sheet-side`, `worktree` and `menu` use it with `on` for git and for opening files. |
| `hc(args)` (17) | Runs the `hc` CLI | mods.rs:1393-1396; `run_blocking` resolves `hc` to the core binary (mods.rs:1104) | Subprocess `hc <args>`, which is any CLI verb → RPC (core: cli.rs:866-901) | **TS over hc** for a small argv→RPC translator; anything else: reject | Shipped mods call only `machine ls --json` (→`machine.list`), `machine add <target> [--via] [--name] [--session] [--temp] --json` (→`machine.add`), `machine rm <name> --json` (→`machine.rm`), and `label <addr> herdr.pinned=…` (→`terminal.label`) (defaults/mods/spaces/main.js:172,192-209; sheet-side/spaces.js:102,241-249; sheet-side/agents.js:147; machine-add/main.js:98,127; picker/main.js:64; frame/settings/main.js:717; frame/welcome/main.js:114; win98/dialog.js:68). Mods read `{code, stdout}` and parse the `--json` stdout, so the translator must fake `ExecResult` with JSON stdout and `code≠0` on an RPC error. |
| `home()` (20) | This computer's home folder | mods.rs:1398 → `home()` mods.rs:37 (WSL home, else OS home) | OS | **local-only: cut** (stub) | Mods use it to show `~` and to read `~/.ssh/config` (machine-add/main.js:79). In the port, return a fixed placeholder. Per-machine homes need `machine.exec` (for example `sh -c 'echo $HOME'`). |
| `appHome()` (22) | The app's folder | mods.rs:1399 → `app_dir()` mods.rs:66 (`$HERDR_APP_HOME`, else `$XDG_CONFIG_HOME/herdr-app`, else `~/.config/herdr-app`) | OS path | **TS app state** (a virtual root such as `/app`) | Mods build `${appHome()}/settings.json` and `${appHome()}/layouts/<n>.json` and pass them to `readTextFile`/`writeTextFile` (frame/settings/main.js:97,112,148; frame/welcome/main.js:98,137,147; worktree/main.js:17). So the port needs a virtual file store under that root. |
| `checking()` (25) | True during `herdr-app check` | mods.rs:1397 → mods.rs:48; set by `install_check_policy` mods.rs:1692 | app state | **TS app state** (always `false`) | — |
| `readTextFile(path, {on?})` (29) | UTF-8 text up to 1 MiB, or `null` when absent | mods.rs:1375-1386; `mod_files::read_with` mod_files.rs:101 (merges concurrent reads of the same `(on, path)`); `read_local` mods.rs:1206; `mod_files::read` mod_files.rs:14; `read_remote` mods.rs:1211 → `read_remote_with` mods.rs:1265 | `on` set: `machine.exec` of `sh -c 'test -f "$1" … exec head -c "$2" -- "$1"'` with `max = 1 MiB+1`, with a PowerShell fallback for Windows hosts (mods.rs:1290-1318). `on` null: local fs | `on` set: **TS over hc** (keep the `machine.exec` script; core `file.read {on,path,limit}` exists but is line-based and unused by the app). `on` null under `appHome()`: **TS app state** (virtual store). Other local paths: **cut** | Not a regular file means `null`. Over 1 MiB rejects with "Text file exceeds 1 MiB" (mod_files.rs:41-43, mods.rs:1322-1324). A remote non-zero exit means `null` (mods.rs:1319-1321). |
| `writeTextFile(path, text, expected)` (32) | CAS write: only if the current content equals `expected`; `null` creates | mods.rs:1387-1392; `mod_files::write_text` mod_files.rs:136; `write` mod_files.rs:47-97 | Local fs only. There is **no `on`** in the API | **TS app state** for `appHome()` paths (CAS on the virtual store); others **cut** | A mismatch rejects with "The file changed outside Herdr. Reload before saving; your draft is still here." (mod_files.rs:52-57). `expected:null` uses `create_new` and fails if the file exists (mod_files.rs:60-66). The replace is atomic through a temp file and rename, following symlinks (mod_files.rs:68-96). Limit 1 MiB. Writes are serialized by a global mutex (mod_files.rs:9). The settings frame writes `settings.json` through this (frame/settings/main.js:148), so the port's settings store must observe these writes the way the app does through mtime (window.rs:1100-1115). |
| `knownAgents({on?})` (38) | `programs.json` entries with `run`, sorted most-picked first, plus `installed` | mods.rs:1441-1453; `known_agents` mods.rs:1182; `programs::startable` programs.rs:69; `programs::installed` programs.rs:87 | `on` set: `machine.exec` of `remote_shell::check(commands)` (remote_shell.rs:3; programs.rs:97). If sh is missing, PowerShell (programs.rs:98-100). `on` null: local login shell `-ic`/`-lic` (programs.rs:117-126) | `on` set: **TS over hc**. `on` null: **cut** | Cached 60 s per `on`, keyed also on the exact command list. Failures are not cached (mods.rs:1185-1193). The answer is a marked line `herdr-check-complete` (programs.rs:129-130). Shipped user: new-menu/main.js. |
| `pickFolder({prompt?})` (42) | OS folder picker | mods.rs:1454-1467 | OS dialog | **local-only: cut** (resolve `null`, or a remote folder browser mod) | The resolved path goes through WSL conversion (mods.rs:1462-1465). |
| `pickFiles({prompt?, multiple?})` (49) | OS file picker → absolute paths | mods.rs:1468-1480; `picked_files` mods.rs:1786 | OS dialog | **local-only: cut** (a browser `File` has no path; uploads would need `terminal.put`) | An empty pick resolves `null`. A non-UTF-8 path rejects (mods.rs:1786-1795). |
| `playSound(sound)` (53) | Plays `done`/`blocked` (bundled or a settings file), or an MP3 path | mods.rs:1501-1504 → `sound::play` sound.rs:30 | OS audio and local files | **TS app state** (HTMLAudio with bundled MP3s; custom paths: cut) | A relative path resolves against the app home (sound.rs:52-55). `HERDR_APP_NO_SOUND` mutes it. A custom attention sound falls back to the bundled one (sound.rs:45-48). |
| `run(name, args?)` (102) | Runs a command; see section 1b | mods.rs:1505-1520 → window.rs:4437 → `run` 3267 → `run_as` 3281 → `dispatch` 3391 | Per command | Per command | Unknown `name`: tries `<mod>.<command>` through `mods::send_command` (mods.rs:987; window.rs:3304-3312), else an error. `name:value` shorthand fills the first argument, or `index` for a number (commands.rs:124; window.rs:3287-3302). During final cleanup, `terminal.kill` goes straight to `core.call_timeout` (mods.rs:1511-1515). |
| `Status` type (104) | `"working" \| "blocked" \| "done" \| "idle"` | `Model::status` model.rs:598-606 | Core status word plus attention | TS app state | `blocked` also covers `error`. `done` means a finished turn that nobody has seen: `seen_turn` compared with `turn` (shared `herdr.seen` label), else the local `seen` flag (model.rs:603). |
| `TabInfo` type (109) | Tab as mods see it | `model::space_json` model.rs:668-689 | Doc (`id`, `name`, `root`) plus view (`active`, `zoomed`, `settled`) plus agents | TS app state | `name` is the tab's name or its 1-based position (model.rs:283-288). `status` is a rollup by priority blocked>done>working>idle (model.rs:98-107, 624-627). `changed_at` is the max agent `since` (model.rs:609). `working_since` is the min (model.rs:614). |
| `SpaceInfo` type (134) | Space as mods see it | model.rs:690-702; built in window.rs:2143-2153 | Doc plus view plus `folder_info` (git) | TS app state | `name`: the given name, else the folder name of the first terminal's git top, else the pane folder, else the space folder; `~` at home (model.rs:271-281, 636-649). In the port, "home" is per machine and unknown, so see `home()`. `branch` is the git branch of the shown tab's focused pane, from `folder_info` (window.rs:2149-2151, 5779-5800; it runs `git -C cwd rev-parse --show-toplevel --abbrev-ref HEAD` through `machine.exec` for remote). `machine` is null for local. |
| `machines()` (157) | Machines with a layout doc: `{name, layout: loading\|ready\|unavailable}` | mods.rs:1522; built in window.rs:2207-2209; `Slot::layout` mirror_sync.rs:26-30 | `machine.list` (window.rs:847) and the `doc.get` outcome per machine | **TS over hc** | The `""` slot (this core) is always present, `name:null` (window.rs:653-657). Temporary machines are dropped (window.rs:2408). A slot exists per listed machine; a machine that disappears removes its slot and its spaces (window.rs:2426-2429). `loading` means connected and no read attempted yet. Any read result, failure included, ends loading. |
| `spaces()` (160) | Spaces in order | mods.rs:1521; publish window.rs:2140-2153 | Model built from **`doc.get "herdr-app"`** per machine plus view | **TS over hc** | Order: machine blocks are sorted by machine name with `None` first (`order_spaces` model.rs:184-186). Within a block, the order comes from that machine's doc. |
| `Program` type (166) | How a terminal shows (`programs.json`) | `program_of` window.rs:6090; programs.rs | `programs.json` (built-in defaults/programs.json plus `<appHome>/programs.json`, programs.rs:13,163) | TS app state | It uses the agent's report, else the foreground argv, else argv (`running_argv` window.rs:6028). |
| `AgentInfo` type (180) | One agent pane | window.rs:2183-2193 | Model plus live records | TS over hc | `since`: `agent_since` (app-inferred) or the core's `status_ms` (hc.rs:42-44). `pinned` reads label `herdr.pinned` ≠ "" (window.rs:2189). `seq` is model change order (model.rs:546-548). `focused` follows the active space and focused pane. |
| `agents()` (210) | Terminals that report a status, in space, tab, pane order | mods.rs:1523; window.rs:2159-2193 | **`events.subscribe`** records via `EventLines` (hc.rs:122-222) | **TS over hc** | Only terminals placed in panes. Sub-agents without a pane are not listed here; they appear in `terminals()`. |
| `PaneScroll` type (217) | History scroll of a view | `ScrollMetrics::json` (terminal.rs:1292) | Local VT view | TS app state | It refreshes mods only on transitions (mods.rs:789, 909-937). |
| `PaneInfo` type (224) | Pane record | window.rs:2166-2181; `read()` adds `program_background` and `scroll` (mods.rs:915-935) | Model plus view | TS app state | Mod pane: only `pane, terminal:null, mod, tab, title, name, focused, zoomed, movable` (window.rs:2167-2169). `title` is the live view title, else the record title. |
| `panes()` (255) | Every pane in every tab | mods.rs:1524 | As above | **TS app state** (over hc data) | `scroll` prefers the `<pane>#swap` view (mods.rs:927-929). |
| `setAgentOrder(addresses)` (261) | Order for agent.next/prev/select | mods.rs:1525-1528; `agent_order` mods.rs:582; window.rs:1626 | Memory only | **TS app state** | Missing agents drop out; unlisted agents follow in model order. It does not survive a restart. |
| `terminals()` (270) | Every live core terminal | mods.rs:1545; `terminals_listed` window.rs:2514-2540; `publish_terminals` mods.rs:836; `publish_selection` mods.rs:847 | **`events.subscribe`** snapshot plus events (hc.rs:546-559, 122-222); **`machine.list`** to map `parent` prefixes (`live_for` hc.rs:96-120) | **TS over hc** | `status` becomes the plain word, the full report moves to `report`, and `program` is added (window.rs:2518-2523). The title is passed through `shown_title` so spinners don't churn it (window.rs:2525-2527). `agent_since` is stripped (window.rs:2531). Only `state=="live"` records (hc.rs:89-92). Parents on this core become bare `tN`; remote parents become `<machine name>/tN`, matched by name, then id, then a unique host (hc.rs:101-117). `selection` is kept across refreshes (mods.rs:837-844). |
| `terminalRows(terminal, from, count)` (277) | Text of up to 128 rows from an attached view | mods.rs:939-971 → `TerminalView::text_rows` terminal.rs:1287 | Local VT (vt.rs) | **TS app state** (browser VT) | It picks the view with keyboard focus, then one on screen this frame, then the terminal's own pane (mods.rs:955-957). `null` without a view. |
| `TerminalCell`, `TerminalSelectionState` (284-288) | Selection endpoints | terminal.rs:1042 (selection commands) | Local VT | TS app state | Inclusive endpoints; `end` is the moving end. |
| `focused()` (302) | Focus context | mods.rs:1547; window.rs:2196-2206; `publish_focused` mods.rs:881 | App state | **TS app state** | A layout terminal block or a window terminal gives `pane:null, shown:null` (window.rs:2199-2201). `shown` is the `terminal.show` swap (window.rs:2204). |
| `layout()` (313) | Shown layout tree with saved clicks | mods.rs:1548; `publish_layout` mods.rs:763-772 | `layouts/<name>.json` plus `layouts/.state/<name>.json` | **TS app state** | Option-set projection is not applied (d.ts:304). |
| `layoutOptions()` (318) | Declared options with `settings.json` choices | mods.rs:1549; window.rs:2126-2130; `Node::resolve_options` layout.rs:679 | `settings.json` `layouts.<name>` | **TS app state** | — |
| `layouts()` (321) | Layout names, main first | mods.rs:1550 → `layout_names` window.rs:195-205 | Directory listing of `layouts/` | **TS app state** | It hides layouts whose mods are missing (window.rs:201). |
| `commands()` (325) | Static command list | mods.rs:1551-1560; `COMMANDS` commands.rs:30-116 | Static | **TS app state** | The same data as `herdr-app commands` (control.rs:74; commands.rs:165). |
| `window()` (338) | Window state | mods.rs:1561; `window_json` window/titlebar.rs:76; visibility window.rs:697-700 | OS window | **TS app state** (`document.visibilityState`, `matchMedia`, and the IWA `window-controls-overlay`) | `platform` has no `"chromeos"`; use `"linux"`. `null` only during check. |
| `setWindowTitle(title\|null)` (351) | OS window title | mods.rs:1529-1536 → window.rs:4440 | OS | **TS app state** (`document.title`) | `null` restores `"Herdr"`. Last call wins. |
| `setBadge(text\|null)` (357) | Dock badge | mods.rs:1537-1544 → badge.rs:12 (macOS only) | OS | **TS app state** (`navigator.setAppBadge`, which takes a number or nothing: a number shows as itself, other text as a dot, null or blank clears it; `src/herdr/badge.ts`) | — |
| `systemNotify({tag, title, body?})` (b0e6d7d) | A system notification, tagged by the mod; the same tag replaces it | Backport of herdr-app b0e6d7d (after the pin): mods.rs `systemNotify` → alert.rs `notification` | OS notifications | **TS app state** (the browser's Notification API, `src/herdr/system-notify.ts`) | Throws without `tag` and `title`, as mods.rs does. |
| `withdrawSystemNotification(tag)` (b0e6d7d) | Takes the mod's notification down | b0e6d7d: mods.rs → `dismiss_system_notification` | OS notifications | **TS app state** (`src/herdr/system-notify.ts`) | — |
| `nextSystemNotificationClick()` (b0e6d7d) | The next click on the mod's notifications | b0e6d7d: mods.rs → alert.rs `listen`; clicks for a mod with no listener are held | OS notifications | **TS app state** (`src/herdr/system-notify.ts`) | A click on one from an earlier run never comes: ChromeOS does not start the app for it. |
| `placement()` (362) | A floating mod's edge, alignment and hover | mods.rs:1592-1596; `float_placements` window/floats.rs:100 | App state | **TS app state** | `null` unless the props have `float`. |
| `theme()` (375) | Resolved colors | mods.rs:1562 → settings.rs:715; `resolve` settings.rs:306 | Presets plus `themes/*.json` | **TS app state** | — |
| `themes()` (379) | Every theme | mods.rs:1497-1500 → settings.rs:272 | Presets settings.rs:80 plus `themes/` | **TS app state** | — |
| `fonts()` (382) | Font family names | mods.rs:1400; `note_fonts` mods.rs:56 | OS font list | **TS app state** (bundled fonts; optional Local Font Access) | — |
| `updates()` (390) | App and core versions and updates | mods.rs:1401 → update.rs:132 | Download and replace of binaries; core version from **`server.status`** (window.rs:985; update.rs:602) | **local-only: cut** (stub: `updates:false`, `checks:false`) | IWA updates come from its update manifest. `core.version` could come from the hub's `hello`/`server.status`. |
| `presentUpdateNotes(versions)` (400) | Records spotlights shown | mods.rs:1402-1405 → update_notes.rs:264 (writes `update-notes.json`) | Local file | **TS app state** or **cut** | — |
| `telemetry()` (407) | Usage-report state | mods.rs:1406 → telemetry.rs:158 | Local files `telemetry/` plus HTTPS | **local-only: cut** (return `null`) | — |
| `feedbackPreview`, `feedbackPasteImage`, `feedbackPickImages`, `feedbackAttachImages`, `feedbackClearImages`, `sendFeedback` (419-428) | The feedback form, frame-only (`frame-feedback`) | mods.rs:1407-1496; feedback.rs:113 | Clipboard, files under `data/frame-feedback`, HTTPS | **local-only: cut** | Frame-only guards: mods.rs:1413,1426,1431,1486. |
| `settings()` (436) | Effective look | mods.rs:1563 → `settings::get` settings.rs:710; `Settings::compose` settings.rs:598-641 | `settings.json` plus the layout look plus system dark | **TS app state** | Layout look beats the person's settings, which beat defaults. Line height and cell width are clamped to 0.8–2 and scroll speed to 0.1–5 (settings.rs:618-620). |
| `keys()` (439) | `{section, keys, action}` | mods.rs:1564-1567 → `keys::listing` keys.rs:90-110 | `keys.json` | **TS app state** | It reads the file fresh on every call. Defaults apply when the file doesn't parse. It always appends `ctrl-alt-shift-escape → app.reset` (keys.rs:108). |
| `OverlaySpec` type (441) | Overlay spec | window.rs:4235 (`open_overlay`) | App state | TS app state | `key`/`keep` persist to `windows.json` (window/movable.rs:24-45). |
| `openOverlay(spec)` (474) | Opens a mod or layout overlay, returns its id | mods.rs:1568-1581 → window.rs:4235 | App state | **TS app state** | The id is `o<N>` (mods.rs:1020-1025). It needs `mod` (legacy `piece`) or a `layout` object, else it throws. |
| `closeOverlay(id)` (478) | Closes an overlay | mods.rs:1582-1585 → window.rs:4374 | App state | **TS app state** | — |
| `notify(n)` (482) | Toast | mods.rs:1586-1591 (an overlay of `kind:"toast"`) | App state | **TS app state** | The app posts its own toasts for agent alerts (window.rs:2585-2626). With Settings > Alerts > Show notifications on System (b0e6d7d), a toast is a system notification instead (`src/herdr/window.ts` openOverlay). |
| `LinkClick`, `HandleLink` types (492-515) | Link-handler contract (`link.js`) | `mods::handle_link` mods.rs:1750 (30 s timeout); `links::dispatch` links.rs:446; source built in window.rs:2449-2458 | App state | **TS app state** | `source.machine` is the address prefix. |
| `props()` (523) | The copy's props | mods.rs:1597 | App state | **TS app state** | A per-props `localStorage` file lives at `data/<mod>/store[-<hash>].json` (mods.rs:1738-1748). |
| `shared(key)` (526) | Shared, persisted value | mods.rs:1598-1601 | `shared.json` (mods.rs:606, `SharedStore` 618-692) | **TS app state** (IndexedDB) | — |
| `setShared(key, value)` (529) | Sets one and re-renders every mod | mods.rs:1602-1605 → mods.rs:599-603 | `shared.json`, written atomically off-thread, newest snapshot wins (mods.rs:678-692) | **TS app state** | An equal value is a no-op (mods.rs:655-657). A corrupt file is set aside (mods.rs:631-641). |
| `nextCommand()` (538) | Next key command for this copy | mods.rs:1623-1626; `send_command` mods.rs:987; `send_command_to` 1004 | App state | **TS app state** | Only copies on screen get commands (mods.rs:988-997, `SHOWN_COPIES`). |
| `watchFolder(path)` (554), `FolderWatch` (557) | Batches of changed paths | mods.rs:1606-1622 → `files::next_change` files.rs:173 | Local fs watcher (inotify and so on) | **local-only: cut** (no hc watch RPC; `cancel()` resolves `[]`) | Shipped users `files`, `changes`, `spaces` and `sheet-side` watch remote folders too and already poll on a timer (d.ts:543, 550). A port could poll with `machine.exec` instead. |
| `unavailableLayoutOptions()` (settings frame only) | Options the projection could not apply | mods.rs:1628-1631 | App state | **TS app state** | Declared only for `frame-settings` (mods.rs:1349-1351). |

### 1b. Commands (`run` doc comment, d.ts:55-101, and `herdr-app commands` = `COMMANDS` commands.rs:30-116, 80 entries)

Every command in the d.ts list is in `COMMANDS`. `COMMANDS` also has `tab.settle`, `tab.unsettle`, `terminal.pin`, `terminal.paste_image`, `terminal.search`, `app.welcome`, `app.whats_new`, `app.feedback`, `app.palette`, `app.settings`, `app.check_updates`, `app.update_core`, `app.update`, `app.restart`, `app.quit`, `app.hide`, `app.hide_others`, `app.show_all`, `window.close`, `window.minimize` and `window.maximize`.

Common pre-checks in `run_as` (window.rs:3281-3354):

- Validates arguments: unknown keys are refused, and `id`, `pane`, `space`, `terminal` and `target` must be strings (commands.rs:135-153).
- Refuses implicit-pane commands while a layout terminal block is focused (window.rs:3316-3321, `needs_model_pane` 5849).
- A person's rename without a name opens a prompt (3322-3325, `ask_name` 3357).
- A missing required argument is refused; an empty string counts as missing (commands.rs:156-162).
- `space.new` fills in the machine (3332-3336, `new_space_machine` 5883).
- **Structural commands need their machine's layout doc to be `available`** (3337-3344, `require_document` 2853): `space.new/close/rename/move`, `tab.new/close/rename/move`, `pane.split/close/swap/rename/resize`, `terminal.keep/park`, and `layout.resize` on a model node (3345-3348).
- After `dispatch`, `flush_documents(false)` runs (3351), so a shared change becomes a `doc.set` in the same turn.

"Doc" below means the change is in the machine's `herdr-app` document. It is sent by the latest-state CAS flush (section 2), not by the command itself.

| Command (commands.rs line) | What it does | Dispatch (window.rs) | Backed by | Port verdict | Notes |
|---|---|---|---|---|---|
| `space.new {name?, folder?, tab?, argv?, task?, machine?, focus?}` (32) | New space, first tab, terminal | 3395-3400; `new_space` 2920-2939; `spawn` 2865-2888 | **`terminal.run`** (hc.rs:530-543) with `on`, `labels {herdr.space, herdr.tab (local ids), herdr.seen:"0"}`, `keep:true`, `env TERM/COLORTERM/TERM_PROGRAM`, `display`, `size`; then doc | **TS over hc** | Machine default: the focused space's machine for a person, `null` for scripts; `""` means this computer (5883-5887). **In the port, `null` has no terminals: require a machine.** Folder default: the focused pane's cwd if on the same machine, else that machine's home (`""`) (2922-2927). Ids are `sp`/`tb`/`p` plus 32 hex, qualified per machine (model.rs:173-182). Agent argv on a remote machine is wrapped by `remote_shell::launch` (2904-2906). A PowerShell retry happens on "not found" (2876-2879). `focus:false` with no space shown still shows it (model.rs:300-308). Returns `{space, tab, terminal}`. |
| `space.close {id?, confirmed?}` (34) | Close a space and kill its terminals | 3401-3415 | Doc plus **`terminal.kill`** per terminal and sub-agent (`close_terminals` 3179, `kill_targets` 6008, `kill` 3185-3206) | **TS over hc** | Without `confirmed:true`: a person gets a confirm dialog (4196); a script gets an error. Kills run one by one off-thread. On older cores (`legacy_child_lifetime`, hc.rs:281; core <0.1.13) it walks sub-agents itself. |
| `space.rename {id?, name}` (35) | Rename; `""` means automatic | 3416-3421 | Doc | **TS over hc** (doc) | The name is trimmed. |
| `space.move {id, index}` (36) | Reorder | 3422-3425; `move_space` model.rs:188-198 | Doc | **TS over hc** (doc) | Clamped inside the space's machine block. Only the order within one machine is shared. |
| `space.select {index\|id}` (51) | Show a space | 3426-3435 | View (`view.json`) | **TS app state** | `index` is 1-based over all spaces. |
| `space.next` / `space.prev` (52-53) | Cycle spaces | 3436-3443 | View | **TS app state** | Wraps. |
| `tab.new {name?, space?, folder?, argv?, task?, focus?}` or `{name?, space?, mod, props?, focus?}` (37) | New tab with a terminal or a mod pane | 3444-3456; `new_tab` 2941-2955; `new_mod_tab` 2967-2980; `add_new_tab` 2958-2965 | **`terminal.run`** plus doc; a mod tab: doc only | **TS over hc** | A person's `tab.new` with no space becomes `space.new` (3450-3452). `focus:true` inserts after the selected tab (model.rs:325-330). `focus:false` appends and keeps the selection (model.rs:320-323). Folder default: `folder_for` (2846-2850). Mod props are stored unqualified (d.ts:58). |
| `tab.close {id?, confirmed?}` (39) | Close a tab | 3457-3468 | Doc plus `terminal.kill` | **TS over hc** | The last tab becomes `space.close` (with its confirm). |
| `tab.rename {id?, name}` (40) | Rename | 3469-3474 | Doc | **TS over hc** (doc) | `""` means its number. |
| `tab.move {id?, index\|by}` (41) | Reorder | 3475-3483; `move_tab` model.rs:202-208; `shift_tab` 212-219 | Doc | **TS over hc** (doc) | `by` skips settled tabs and wraps. |
| `tab.select {index\|id}` (54) | Show a tab | 3501-3510; `select_tab` model.rs:463-469 | View | **TS app state** | `index` counts only unsettled tabs. Selecting unsettles. |
| `tab.settle` / `tab.unsettle {id?}` (55-56) | Put a tab away on this screen | 3494-3500; model.rs:473-489 | View (`settled` ms in `view.json`) | **TS app state** | An agent alert unsettles (window.rs:2578-2583). |
| `tab.next` / `tab.prev` (57-58) | Cycle tabs | 3511-3521 | View | **TS app state** | Skips settled tabs. |
| `pane.split {direction, pane?, argv?, mod?, props?}` (42) | Split with a terminal or a mod | 3523-3534; `split` 2982-3000; `split_mod` 3002-3016 | **`terminal.run`** plus doc | **TS over hc** | The new terminal stays on the machine of the target pane's terminal, else the space's machine (2989-2990). cwd: the target's cwd, else the space folder. |
| `pane.close {pane?}` (43) | Close a pane and kill its terminal | 3535-3548 | Doc plus `terminal.kill` | **TS over hc** | A non-closable node does nothing. The last pane becomes `tab.close`. |
| `pane.zoom {pane?}` (59) | Toggle zoom | 3549-3553; model.rs:494-506 | View | **TS app state** | Needs at least 2 panes. Zooming focuses the pane. |
| `pane.rename {pane?, name}` (60) | Pane name (node `title`) | 3484-3493 | Doc (node title in the root) | **TS over hc** (doc) | — |
| `pane.focus {pane\|terminal}` (61) | Focus | 3554-3577 | View | **TS app state** | `terminal` prefers a visible layout block (3555-3569). |
| `pane.go {direction}` (62) | Spatial focus move | 3578-3584; `go` 4080; `neighbor` 4066 | Layout bounds | **TS app state** | Uses the rendered bounds (`self.bounds`) and focus history. |
| `pane.resize {direction, pane?, px?}` (63) | Move a divider (default 40 px) | 3585-3595; `resize_pane` 4130 | Doc (sizes in the tab root) | **TS over hc** (doc) | Pixel math needs the rendered bounds. |
| `pane.swap {pane?, direction\|target}` (64) | Swap panes | 3596-3613; `swap_pane` 4189; `swap_panes` model.rs:383 | Doc | **TS over hc** (doc) | Exactly one of `direction` or `target`. |
| `terminal.open {argv?, folder?, place?, name?}` (44) | New terminal as a tab, or right/down | 3614-3627 | **`terminal.run`** plus doc | **TS over hc** | Default tab name: the basename of `argv[0]`, else `"shell"`. `right`/`down` need a model pane. |
| `terminal.keep {terminal, place?}` (45) | Give a pane-less terminal a pane | 3628-3631; `keep_terminal` 3068-3094; `start_terminal_change` 3103-3135; `apply_terminal_change` 3137-3171 | **`terminal.label {herdr.space, herdr.tab}`** then **`terminal.keep {keep:true}`**, then doc | **TS over hc** | Asynchronous: replies `{pending:true}`. The pane appears only after both RPCs succeed. Failure toasts "Could not change terminal pane". The pane must be on the terminal's own machine (3077-3079). One change per terminal at a time. |
| `terminal.park {terminal}` (46) | Remove the pane and keep the terminal running | 3632-3635; `park_terminal` 3096-3101 | **`terminal.label {herdr.space:"", herdr.tab:""}`** then **`terminal.keep {keep:false}`**, then doc | **TS over hc** | Asynchronous, as above. Its doc check uses the address prefix (3341). |
| `terminal.right_click {to, terminal?}` (47) | Where right-clicks go | 3636-3654 | **`terminal.label {herdr.right-click: "program"\|""}`** | **TS over hc** | Read back from the live record (window.rs:2505). |
| `terminal.pin {terminal, pinned}` (48) | Pin an agent on every client | 3655-3670 | **`terminal.label {herdr.pinned: "1"\|""}`** | **TS over hc** | — |
| `terminal.kill {terminal}` (49) | Kill a terminal and its pane-less sub-agents | 3671-3677; `kill_tree` 3174 | **`terminal.kill`** | **TS over hc** | It spares sub-agents that have a pane or a `herdr.space` label (6014-6022). |
| `terminal.peek {terminal}` (65) | Dialog with the terminal over the tab | 3678-3684; `peek_terminal` 4351-4365 | Overlay plus **`terminal.attach`** | **TS over hc** | Overlay id `terminal-peek`. |
| `terminal.show {terminal?, pane?}` (66) | Temporarily show a terminal in a pane | 3685-3705 | View (`swapped`) plus attach | **TS app state** (plus attach) | A terminal that has its own pane is focused there instead. |
| `terminal.select_all {terminal?}` (67) | Select all | 3733-3743; terminal.rs:1077 | Local VT | **TS app state** | Needs a shown view (`shown_terminal_view`). |
| `terminal.select {terminal?, at?, to?, mode?}` (68) | Set the selection | 3744-3753; terminal.rs:1042 | Local VT | **TS app state** | — |
| `terminal.adjust_selection {terminal?, direction}` (69) | Move the selection's end | same | Local VT | **TS app state** | Fails without a selection. |
| `terminal.clear_selection {terminal?}` (70) | Clear the selection | same | Local VT | **TS app state** | — |
| `terminal.copy` (71) | Copy the selection | 3722-3732; terminal.rs:1013 | Clipboard | **TS app state** (Clipboard API) | Keeps the selection. |
| `terminal.scroll {lines\|pages\|to, terminal?}` (72) | Scroll the view | 3754-3759; `scroll_terminal` 2027 | Local VT | **TS app state** | Exactly one of the three. |
| `terminal.send_key {keys, terminal?}` (73) | Encode one key, send it as input | 3706-3716; terminal.rs:1199 | Attach channel `DATA` frame (`Core::input` hc.rs:600) | **TS over hc** (attach stream) | Encoded in the program's keyboard mode by the VT. |
| `terminal.paste` (74) | Paste text, or files as if dropped | 3722-3732; terminal.rs:974-985 | `DATA` frames. Files and images on a remote terminal: subprocess `hc put --json <addr> <path>` → **`terminal.put`** (terminal.rs:944; core: cli.rs:880) | **TS over hc** (Clipboard API; `terminal.put {terminal, name, data}`) | — |
| `terminal.paste_image` (75) | The clipboard image as a file on the remote machine, then its path pasted | terminal.rs:987-1009, `put_there` 901-970 | **`terminal.put`** | **TS over hc** | Local terminal: the key itself (`paste_image_fallback`). |
| `terminal.search` (76) | Find bar | 3717-3721; terminal.rs:1092 | Local VT | **TS app state** | — |
| `agent.focus {terminal}` (77) | Show an agent | 3760-3766; `focus_agent` 1660-1666 | View | **TS app state** | The target must be live. |
| `agent.next` / `agent.prev` (78-79) | Cycle agents | 3767-3782 | View plus `setAgentOrder` | **TS app state** | The current agent is mapped to its root agent (`root_agent` 1669). |
| `agent.select {index}` (80) | Agent by 1-based position | 3783-3792 | View | **TS app state** | — |
| `layout.switch {name?}` (81) | Change the shown layout | 3793-3796; `switch_layout` 1254-1292 | `layouts/`; name in `shared("layout")` (1232) | **TS app state** | No name means the next one. Closes overlay windows. |
| `layout.clone {name, as?}` (82) | Duplicate a layout and switch to it | 3797-3821 | `layouts/` plus `settings.json` options copy (settings.rs:832) | **TS app state** | Default `<name>-copy`. An existing name is refused. |
| `mod.clone {name, as?}` (83) | Duplicate a mod folder | 3822-3829; `clone_mod` mods.rs:333 | `mods/` | **TS app state** (virtual mods store) or **cut** | Rewrites asset prefixes (mods.rs:337-392). |
| `layout.set {layout}` (84) | Replace a personal layout tree | 3830-3870 | Writes `layouts/<name>.json`, resets clicks | **TS app state** | Shipped layouts accept only click and look fields (3830-3848). |
| `layout.toggle` / `show` / `hide {id}` (85-87) | Node visibility | 3871-3885 | Clicks `layouts/.state/` | **TS app state** | Refused when an option binds `hidden`. |
| `layout.resize {id, px\|weight}` (88) | Node size | 3886-3897 | Clicks, or doc when `id` is a model node | **TS app state** / doc | Doc check at 3345. |
| `layout.select {stack, child}` (89) | Show a stack child | 3918-3923 | Clicks | **TS app state** | — |
| `layout.reset {name?}` (90) | Reset a shipped layout | 3898-3917 | Files: renames aside, rewrites, deletes `.state` | **TS app state** | — |
| `mod.open {name}` (91) | Toggle the mod's `mod.json` overlay | 3924-3936 | App state | **TS app state** | Id `mod-<name>`. |
| `overlay.close {id?}` (92) | Close an overlay | 3937-3944 | App state | **TS app state** | Default: the top dialog or popup. |
| `app.help` (94) | Keys dialog | 3994-4002 | App state | **TS app state** | Toggles. |
| `app.welcome` (95) | Welcome window | 3945-3948 | App state | **TS app state** | — |
| `app.whats_new` (96) | Release notes | 3949-3952 | Bundled notes | **TS app state** / cut | — |
| `app.feedback {message?, from?}` (97) | Feedback window | 3963-3973 | HTTPS | **local-only: cut** | — |
| `app.palette` (98) | Command palette | 3953-3962 | App state | **TS app state** | — |
| `app.settings {section?}` (99) | Settings dialog | 3974-3986 | App state | **TS app state** | — |
| `app.check_updates` (100) | Look for updates | 3987 | HTTPS | **local-only: cut** | — |
| `app.test_notification` (b0e6d7d) | A test system notification | Backport of b0e6d7d: window.rs → alert.rs `test_notification` | OS notifications | **TS app state** (`src/herdr/system-notify.ts`) | — |
| `app.update_core` (101) | Update the core binary | 3988-3993; update.rs:237 (`core_bin::update`) | Local binary | **local-only: cut** | — |
| `app.reset` (102) | Set the layout and keys aside | 4003; `reset` 4411 | Files | **TS app state** | — |
| `app.theme {name}` (103) | Theme on the shown layout's look | 4004-4019 | Clicks (`state.theme`) | **TS app state** | Fills only the light or dark half (`with_theme` 87-97). |
| `app.zoom_in` / `zoom_out` / `zoom_reset` (104-106) | UI zoom | 4020-4027; `write_person` 1021 | `settings.json` `zoom` | **TS app state** | — |
| `app.update`, `app.restart` (107-108) | Relaunch | 4029-4046 | OS | **local-only: cut** (`location.reload()` for restart) | Drains docs first (`drain_documents` 2314). |
| `app.quit`, `app.hide`, `app.hide_others`, `app.show_all` (109-112) | macOS app commands | 4028, 4049 | OS | **local-only: cut** | — |
| `window.close` / `window.minimize` / `window.maximize` (113-115) | Window controls | 4047 → window/titlebar.rs:209 | OS | close: **TS app state** (`window.close()`); others: **cut** | — |
| `<mod>.<command>` | Delivered to that mod's `nextCommand()` | window.rs:3304-3312; mods.rs:987 | App state | **TS app state** | Only shown copies get it. |

---

## 2. The model

### Sources the model joins

1. **One layout document per machine.** `doc.get {name:"herdr-app", on}` and `doc.set {name, on, version, value}` (mirror_sync.rs:75-112). The document is `Document {spaces: [SharedSpace {id, name, folder, tabs: [SharedTab {id, name, root: Node, …rest}], …rest}]}` (mirror.rs:9-38). Ids are machine-local. Unknown fields go to `rest` and are written back (mirror.rs:22-24, 35-37). `Document::capture` filters `model.spaces` by machine and strips the prefix (mirror.rs:96-120). `Document::replace` swaps that machine's spaces back in, qualified, at the position of the first old one, then `order_spaces`, then re-applies the screen's `View` (mirror.rs:122-147).
2. **Live terminals.** One `events.subscribe {}` on the local or hub core (hc.rs:546-559, window.rs:804, 829). It carries local and forwarded remote terminals (`machine/tN`) and doc events, including remote doc events tagged `machine` (core: events.rs:178-185; remote.rs:733-741). `EventLines` (hc.rs:46-223) applies `created`, `restarted`, `labels`, `removed`, `finished`, `lost`, `status`, `turn`, `title`, `keep`, `size` and `foreground`. It ignores events with `seq ≤` the snapshot's. `missed` replaces everything (hc.rs:139-145). `terminal.list` is in `USES` (hc.rs:241) but is **never called**: the subscription snapshot replaces it.
3. **Machines.** `machine.list {}` every 5th tick (2.5 s), or when terminals changed (window.rs:820-847). A slot's `connection` resets on a changed `since_ms` (mirror_sync.rs:36-49; window.rs:2410-2421).

### The loop (window.rs:785-871)

- Every 500 ms (window.rs:869): drain the event channel and return credit (`core.credit`, window.rs:841). Re-subscribe if the stream closed. Maybe list machines. Then call `documents_updated(machines)`, then `terminals_listed` or `tend_terminals`, then `flush_documents(refresh)`.
- Any doc event, for any machine, or `missed` sets `refresh`. That marks **every** slot dirty and re-reads (window.rs:2279). The app does not use the event's `machine` field to narrow it.
- On a new connection generation, for example a reconnect (window.rs:871-904, `reconnected` 992), it re-subscribes and reads the local doc right away (window.rs:797-818).

### Writing documents: latest-state CAS (`flush_documents` window.rs:2276-2307, mirror_sync.rs)

- At most one request in flight per machine (`Slot.pending`). No operation queue. The write is the current projection of the model.
- It writes when the slot is `available`, no divider drag is in progress, and the projection differs from the last known doc (window.rs:2282-2283). A `dirty` slot with no change only re-reads.
- `doc.set` with `version` equal to the last read or written version.
  - `conflict` (error kind `conflict`): re-read and **replace the model with the remote document**. If the local projection differed from it, toast "Layout changed elsewhere / The other screen's layout is shown." (mirror_sync.rs:100-103; window.rs:2375-2379, 2401-2403). The other screen wins; local edits are dropped.
  - A read during unsent local edits that brings a new version is also a conflict (window.rs:2366-2372).
- Error kinds `needs_update` and `needs_login` make the slot `Blocked`. It is retried only after an event (`dirty`) or a reconnect (mirror_sync.rs:67-73, 32-34). Other errors mean `Unavailable`. A notice is shown once per distinct error (window.rs:2380-2393).
- At quit, `drain_documents` (window.rs:2314-2351) waits for pending terminal changes (10 s local, 2 s remote) and doc writes (10 s local, 2 s remote), then writes the final projection.
- **Structural commands are refused while the machine's slot is not `available`** (`require_document` window.rs:2853-2862).

### Terminals into panes

- A pane is a layout `Node` block `{content:{terminal:"<addr>"}}` (model.rs:631). The address is `tN` or `machine/tN` (qualified by `map_node`, mirror.rs:75-93).
- New terminals get labels `herdr.space`, `herdr.tab` (local ids) and `herdr.seen:"0"` (window.rs:2874).
- **Adoption** (`reconcile` window.rs:2633-2665, `start_adoptions` 2667-2714, `adopt_layouts` 6034): a live terminal with a `herdr.space` label and no pane, on a machine whose doc is available, gets `terminal.get` and the `adoptable` check (6082). It then gets `terminal.keep {keep:true}` if needed, and is placed into the tab or space it names, in sorted address order so every screen derives the same document.
- **Closure** (`check_closed` 3018-3057): a pane whose terminal is missing from the live list (and not born less than 5 s ago, `just_born` 3061) gets `terminal.get`. It is removed only for reason `exited`/`killed`, or `not_found`. A failed lookup is not evidence that the program exited.
- **Labels the app writes:**
  - `where = "<space name> / <tab name>"` per terminal; sub-agents inherit it. Written on change (`write_where` window.rs:2227-2273).
  - `herdr.seen = <turn>` when the person looks at an agent in the active window, only ever raising it (`share_seen` 1906-1937; `written_seen` reconciled against events in window.rs:856-863).
  - `herdr.pinned` and `herdr.right-click` (commands above).
- **Attention** (`tend_terminals` 2547-2593; `Model::set_word` model.rs:531-551; `alert` 553-566): a status word change gives `seen` and `turn`. Blocked always alerts; done alerts only if the person isn't looking. Alerts happen only after the first listing and only for terminals in panes. A sound plays if enabled, a toast appears with the action `agent.focus`, and a settled tab comes back.
- **Folders:** cwd comes from `foreground.cwd`, else a local `/proc` pid read (local only, `process_cwd`), else the record `cwd` (window.rs:2734-2742). git top and branch come from `folder_info` (5779) through `machine.exec` for remote terminals.
- **Terminal streams** (terminal.rs): `terminal.attach {terminal, cols, rows, history:2000, display, size_control?, resumed?}` (hc.rs:562-598; terminal.rs:530). Frames on the channel: `DATA`, `CREDIT`, `CLOSE`, `RESIZE`, `FOCUS`, `FACTS`, `AUTOMATIC_INPUT` and `SIZE_CONTROL` (hc.rs:16-23). `input` (terminal.rs:844, 1251, 1262, 1342), `credit` (696), `resize` (364), `facts` (310), `focus` (587, 822, 3270), `detach` (571, 665).
- A failed launch toast uses `terminal.get` plus `terminal.read {lines:5}` (window.rs:2821-2840).

### Per-screen only (never in the document)

The `mirror::View` holds this; the test `focus_zoom_and_settle_are_private` is at mirror.rs:237-251.

- `active` (shown space)
- per space: the selected tab
- per tab: `focused`, `before` (focus history), `zoomed`, `settled` (ms)
- `recent` (closed spaces)
- `attention`: per address `{word, seen}`

Also per screen and in memory only:

- `swapped` (`terminal.show`)
- `agent` (shown agent)
- `focused_pane` and `focused_block` (layout blocks)
- overlays
- `setAgentOrder`
- `written_seen` and `looked`

### Where per-screen state persists (all under `appHome()` = `app_dir()`, mods.rs:66)

| File | Content | Read and write |
|---|---|---|
| `view.json` | `View`, pretty JSON | Read at start (window.rs:662). Written by `save_view` (1386-1395) only after some doc has loaded. Views of machines not loaded yet are preserved (`preserve_unloaded` mirror.rs:197). Applied per machine when its first doc arrives (`apply_machine` mirror.rs:163-195; window.rs:2400). |
| `seen.json` | JSON array of strings: mod ids already docked once (window.rs:4771), and `links:<id>` link-handler enrollment (1711) | window.rs:591, 1717, 4787 |
| `shared.json` | Every `setShared` value. Includes `"layout"` (shown layout name, window.rs:1164, 1232), `"frame.welcomed"`, `"space.colors"` (920-925) | mods.rs:606, 626-692 |
| `layouts/.state/<layout>.json` | Clicks `State {nodes, floats, theme, file}` (layout_sync.rs:11-23) | `read_state` window.rs:212; `write_state` 1407-1426 |
| `windows.json` | `{places:{key:[x,y]}, kept:{layout:{key:spec}}}` for overlay windows | window/movable.rs:24-45 |
| `window.json` | OS window bounds | place.rs:40-123 |
| `data/<mod>/store[-<hash>].json` | Each mod copy's `localStorage` | mods.rs:1738-1748 |
| `update-notes.json`, `telemetry/` | Update spotlights, usage reports | update_notes.rs:113-134; telemetry.rs:78 |

The port should keep these semantics in browser storage. IndexedDB `view` is per screen, so a browser profile counts as one screen.

---

## 3. Settings and keys storage

- **`settings.json`** (settings.rs:698-700): the `Person` struct (settings.rs:369-430). Fields:
  - `zoom`, `sounds {enabled, done?, blocked?}`
  - `core?`, `wsl?`
  - `font?`, `font_size?`, `font_weight?`, `font_weight_bold?`, `font_ligatures`, `terminal_rtl`, `terminal_line_height`, `terminal_cell_width`, `terminal_scroll_speed`, `ui_font?`
  - `telemetry`, `clipboard_write`, `copy_on_select`, `pane_scrollbars`, `minimum_contrast`
  - `option_as_alt`, `appearance (system|light|dark)`, `theme? (one name or {light, dark})`, `colors {name:"#hex"}`
  - `layouts {<layout name>: {<option key>: value}}`, the layout options (`resolve_options` layout.rs:679)

  Reading and writing:
  - Read through `load_person` (settings.rs:736) when the mtime changes, polled or file-watched (window.rs:1100-1115). A parse error writes `settings.error` and keeps the old values.
  - Written by `write_person` (settings.rs:787), which merges into the existing object (`person_text` 862) and keeps unknown keys.
  - The Settings frame and the welcome mod edit it directly with `readTextFile` plus CAS `writeTextFile` (frame/settings/main.js:112,148; frame/welcome/main.js:137-147).
  - Effective values: `Settings::compose(person, layout.look, system_dark)` (settings.rs:598).
- **`keys.json`** (keys.rs:156): `{ "<section>": { "<key>": "<action>" | {"command","args"} } }`.
  - Sections: `global`, `terminal`, `layout:<name>` and `mod:<name>` (keys.rs:164-178).
  - Actions: a command, `command:value` shorthand, `send:<text>`, `<mod>.<command>`, or `terminal` (unbind) (keys.rs:1-16, 204-211).
  - A missing file installs the defaults; an untouched shipped file auto-upgrades (keys.rs:221-235). Defaults: defaults/keys.json, or keys.macos.json on macOS.
  - Old names are migrated: `project.*`→`space.*`, `context.*`→`tab.*`, `mod.open:start`→`tab.new` (keys.rs:180-196).
  - Read on mtime change (window.rs:1116-1130). `keys()` re-reads the file on each call (keys.rs:91).
  - The reserved `ctrl-alt-shift-escape` maps to `app.reset`.
- **Layouts**: `layouts/<name>.json` is a `Node` tree (layout.rs:517; kinds 327; content 16; look 178).
  - Shipped: `main`, `terminals`, `win98` (window.rs:157-161). They are replaced at start, and edits move to `<name>-edited` (`sync_layouts` mods.rs:223).
  - The shown name is `shared("layout")`.
  - Clicks live in `layouts/.state/<name>.json`. A click is dropped when the file field changed since (`forget_since_saved`, layout_sync.rs:121).
  - `save_layout` writes the layout only when it changed structurally, never over an external edit (window.rs:1366-1384).
  - Option sets: layout/option_sets.rs.
- **`programs.json`**: built-in defaults/programs.json merged with `<appHome>/programs.json` (programs.rs:13, 163, 181).
- **Themes**: presets `graphite`, `ink`, `moss`, `paper` (settings.rs:80), shipped `themes/atom-one-dark.json` and `win98.json`, plus `themes/*.json` (settings.rs:98-117, 272-287).

---

## 4. hc calls inventory

The hc client is `Core` in hc.rs. Transport: the `hc connect` subprocess, then a hello line `{"method":"hello","params":{"framed":true}}` (hc.rs:360-365). After that come framed messages: 9-byte header with channel u32 LE, kind u8 and length u32 LE (hc.rs:321-339). JSON-RPC runs on channel 0. The default call timeout is 10 s (hc.rs:504-506). `check(hello)` requires `generation==1`, a version ≥ distribution/core-version, and every method in `USES` (hc.rs:241, 288-299).

| Method | Call sites (app) | Params used | Hub must route `machine/…` | How the core routes it (core: remote/route.rs:251-290) |
|---|---|---|---|---|
| `hello` | hc.rs:361 | `{framed:true}` | No (hub's own) | Local |
| `events.subscribe` | hc.rs:547 (from window.rs:804, 829) | `{}` | **Yes: aggregate** remote mirrors and remote doc events (`machine` field) | Local; the core mirrors machines (remote.rs:728-760) |
| `doc.get` | mirror_sync.rs:77 | `{name:"herdr-app", on}` | **Yes** (`on`) | `on` → machine (route.rs:255-263) |
| `doc.set` | mirror_sync.rs:95 | `{name, on, version, value}` | **Yes** (`on`); `conflict` error kind | as above |
| `machine.list` | window.rs:847 | `{}` | No (the hub's machines are the list) | Local |
| `terminal.run` | hc.rs:537 (from window.rs:2875-2878) | `{argv, cwd, env, labels, on, keep:true, display, size?}` | **Yes** (`on`) | `on` |
| `terminal.attach` | hc.rs:572, 579 (from terminal.rs:530) | `{terminal, cols, rows, history:2000, display, size_control?, resumed?}` | **Yes** (`machine/tN`), with stream frames proxied | prefix; special-cased `remote::attach` (core: server.rs:661-668) |
| `terminal.get` | window.rs:2678, 2829, 3025 | `{terminal}` | **Yes** (prefix) | `ON_A_TERMINAL` (route.rs:211-224) |
| `terminal.read` | window.rs:2831 | `{terminal, lines:5}` | **Yes** (prefix) | prefix |
| `terminal.label` | window.rs:1926, 2264, 3119, 3649, 3665; via mod `hc label` (sheet-side/agents.js:147) | `{terminal, labels}` | **Yes** (prefix) | prefix |
| `terminal.keep` | window.rs:2682, 3120 | `{terminal, keep}` | **Yes** (prefix) | prefix |
| `terminal.kill` | window.rs:3194; mods.rs:1512 (final cleanup) | `{terminal}` | **Yes** (prefix) | prefix |
| `server.status` | window.rs:985; update.rs:602 | `{}` | No | Local |
| `machine.exec` (through the `hc exec` CLI subprocess) | mods.rs:1160-1167 (`exec`, `readTextFile`, `knownAgents`, `folder_info` window.rs:5786, programs.rs:97-99); local Windows also uses `hc exec` (programs.rs:107-109) | `{argv, cwd?, on, timeout}` | **Yes** (`on`) | `on` |
| `terminal.put` (through the `hc put --json` CLI subprocess) | terminal.rs:944 (paste and drop of files and images onto remote terminals) | `{terminal, name, data}` | **Yes** (prefix) | prefix |
| `machine.list`, `machine.add`, `machine.rm`, `terminal.label` (through the mod `hc([...])` CLI) | see the `hc()` row | CLI args | `machine.*` local to the hub; label by prefix | — |
| `terminal.list` | **none** (only listed in `USES`, hc.rs:241) | — | (provide it for `check`) | — |

For the in-app core, the port must keep these points:

- The app always talks to one core and reads the `""` (no `on`) doc at startup (window.rs:805-808). The in-app core must therefore either serve `doc.get`/`doc.set "herdr-app"` for itself or reply empty. Its `hello.methods` must list everything in `USES`.
- `terminal.run` without `on` must fail cleanly, because there are no local terminals.
- `events.subscribe` must forward remote terminal events with `machine/` prefixes, and remote doc events. `missed` resync must work.
- Remote `parent` values must use the machine name the hub uses (hc.rs:96-120).
- Doc event bursts are cheap for the app: any doc event re-reads every machine's doc.

---

## 5. Size of the Rust involved (herdr-app `src/`)

"Non-test" counts lines before `mod tests`.

| File | Lines | Non-test | Role for the port |
|---|---:|---:|---|
| mods.rs | 2551 | 1795 | herdr module, snapshots, `shared` (core of the API) |
| commands.rs | 238 | 176 | command table and validation |
| model.rs | 1144 | 705 | spaces, tabs, attention |
| mirror.rs | 374 | 226 | Document and View |
| mirror_sync.rs | 192 | 113 | CAS rounds |
| hc.rs | 1010 | 676 | client, events |
| layout.rs | 1298 | 1004 | Node tree |
| layout/option_sets.rs | 845 | 622 | layout options |
| layout_sync.rs | 420 | 314 | clicks |
| settings.rs | 1296 | 1028 | `settings.json`, themes |
| keys.rs | 538 | 316 | `keys.json` |
| programs.rs | 517 | 381 | `programs.json`, installed check |
| remote_shell.rs | 212 | 34 | remote agent argv |
| mod_files.rs | 220 | 154 | read and CAS write |
| links.rs | 1119 | 518 | link detection and dispatch |
| window.rs | 10088 | 6333 | dispatch, sync, publish, reconcile (most of the behavior) |
| window/corners.rs, floats.rs, movable.rs, pane_drag.rs, pane_size.rs, titlebar.rs | 2177 | 1722 | chrome geometry, floats, windows |
| terminal.rs (+ terminal/drag_paths.rs) | 6790 | 3757 | terminal view (a browser VT replaces most of it) |
| vt.rs | 3307 | 2175 | Ghostty VT binding (replaced by a browser VT) |
| files.rs | 1033 | 515 | fs watch (cut) |
| persist.rs, place.rs, sound.rs, badge.rs, process_cwd.rs, sprites.rs | 1004 | 822 | small helpers |
| update.rs, update_notes.rs, telemetry.rs, feedback.rs, control.rs | 2516 | 1964 | mostly cut |
| **Total of the above** | **38 889** | **25 250** | |

Not in the table:

- defaults/herdr.d.ts is 560 lines.
- The mod runtime and UI kit that mods render through, `crates/herdr-shell` (QuickJS plus the gpui-kit host, `api/gpui-kit.d.ts`), is about 84.5k lines. A browser port must supply an equivalent for `import ... from "gpui-kit"`. That is outside herdr.d.ts, but it is the larger porting cost.
- The core-side only sets the hub's routing surface: core: remote/route.rs and the schema `schema/hc.openrpc.json`.
