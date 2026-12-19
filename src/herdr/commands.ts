// Port of herdr-app src/commands.rs at a5b0c75000d0: every command the app
// runs, defined once. Keys, menus, mods and `herdr-app do` all run these; key
// checks, `herdr-app commands` and the docs come from this list. Mods' own
// commands are `<mod>.<command>`. The table is copied from the Rust verbatim,
// including the commands this app answers with an error (see
// docs/herdr-parity.md).
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

export interface Arg {
  name: string;
  required: boolean;
}

export interface Command {
  name: string;
  args: Arg[];
  about: string;
}

const req = (name: string): Arg => ({ name, required: true });
const opt = (name: string): Arg => ({ name, required: false });
const cmd = (name: string, args: Arg[], about: string): Command => ({ name, args, about });

export const COMMANDS: Command[] = [
  // What exists.
    cmd("space.new", [opt("name"), opt("folder"), opt("tab"), opt("argv"), opt("task"), opt("machine"), opt("focus")],
    "Make a space: its name (default: none, so it's called after where its first terminal is), the folder its terminals start in (default: the focused terminal's), its first tab's name (default: none, so it's called by its number), optionally an agent (argv) and its first message (task), and the machine it lives on (`hc machine ls`; default the focused space's machine for keys and clicks, this computer for scripts; empty string: this computer; its terminals start in that machine's home unless folder). It is shown at once; focus false keeps the shown space and tab (with no space shown, the new space is shown)."),
    cmd("space.close", [opt("id"), opt("confirmed")], "Close a space and end its terminals (asks first unless confirmed)."),
    cmd("space.rename", [opt("id"), opt("name")], "Rename a space (asks the person when no name; an empty name: called after where its first terminal is again)."),
    cmd("space.move", [req("id"), req("index")], "Move a space to a position (1 = first)."),
    cmd("tab.new", [opt("name"), opt("space"), opt("folder"), opt("argv"), opt("task"), opt("mod"), opt("props"), opt("focus")],
    "Make a tab in a space (default: the selected one; name default: none, so it's called by its number) with a terminal in folder (default: the focused terminal's), optionally an agent (argv) and its first message (task); or with a mod as its only pane (`mod`, its `props`: a file, a board). It is shown at once; focus false adds it last in its space and keeps the shown space and the target space's selected tab. With no space open, a person's new tab starts a space (as space.new)."),
    cmd("tab.close", [opt("id"), opt("confirmed")], "Close a tab and end its terminals."),
    cmd("tab.rename", [opt("id"), opt("name")], "Rename a tab (asks the person when no name; an empty name: called by its number again)."),
    cmd("tab.move", [opt("id"), opt("index"), opt("by")], "Move a tab (the active one if no id) to a position in its space (1 = first), or `by` places left (-) or right (+), wrapping."),
    cmd("pane.split", [req("direction"), opt("pane"), opt("argv"), opt("mod"), opt("props")], "Split a pane (default: the focused one) \"right\" or \"down\" with a new terminal, or with a mod (`mod`, its `props`) beside it."),
    cmd("pane.close", [opt("pane")], "Close a pane and end its terminal."),
    cmd("terminal.open", [opt("argv"), opt("folder"), opt("place"), opt("name")], "Start a terminal: as a new tab (place \"tab\", default), or \"right\"/\"down\" of the focused pane."),
    cmd("terminal.keep", [req("terminal"), opt("place")], "Give a running terminal without a pane (a sub-agent) a pane: a new tab, or \"right\"/\"down\"."),
    cmd("terminal.park", [req("terminal")], "Take a terminal's pane away and disable core keep; it keeps running (a sub-agent shows under its parent again)."),
    cmd("terminal.right_click", [req("to"), opt("terminal")], "Where right-clicks in a terminal (default: the focused one) go when its program takes the mouse: \"program\" or \"menu\" (Herdr's, the default). Shift+right-click is always the menu."),
    cmd("terminal.pin", [req("terminal"), req("pinned")], "Pin an agent to the top of the agent lists (pinned true) or unpin it (false). Pins are kept with the terminal, so every Herdr client shows them, and end with it."),
    cmd("terminal.kill", [req("terminal")], "End a terminal and its sub-agents. Spare branches whose first sub-agent has a pane or a herdr.space label. Core still applies parent-lifetime rules."),
  // What you see.
    cmd("space.select", [opt("index"), opt("id")], "Show a space (by position or id)."),
    cmd("space.next", [], "Show the next space."),
    cmd("space.prev", [], "Show the previous space."),
    cmd("tab.select", [opt("index"), opt("id")], "Show a tab (by position in the space, or id)."),
    cmd("tab.settle", [opt("id")], "Put a tab away on this screen (default: the shown one): out of the lists, still running. It comes back when shown or when an agent in it needs you."),
    cmd("tab.unsettle", [opt("id")], "Bring a settled tab back to the lists."),
    cmd("tab.next", [], "Show the next tab."),
    cmd("tab.prev", [], "Show the previous tab."),
    cmd("pane.zoom", [opt("pane")], "Show only this pane of its tab, or all again."),
    cmd("pane.rename", [opt("pane"), opt("name")], "Name a pane (default: the focused one; asks the person when no name; an empty name: unnamed again)."),
    cmd("pane.focus", [opt("pane"), opt("terminal")], "Focus a pane (or the pane showing a terminal)."),
    cmd("pane.go", [req("direction")], "Focus the pane or focusable mod to the \"left\", \"right\", \"up\" or \"down\"."),
    cmd("pane.resize", [req("direction"), opt("pane"), opt("px")], "Move the border of a pane (default: the focused one) \"left\", \"right\", \"up\" or \"down\" by px (default 40), like dragging the divider."),
    cmd("pane.swap", [opt("direction"), opt("pane"), opt("target")], "Swap a pane (default: the focused one) with its neighbor in a direction, or with another pane of its tab (target). Give exactly one of direction or target."),
    cmd("terminal.peek", [req("terminal")], "Peek at a running terminal over the tab, with keep-as-tab and close controls."),
    cmd("terminal.show", [opt("terminal"), opt("pane")], "Show a terminal in a pane for now, in place of its own (no terminal: back)."),
    cmd("terminal.select_all", [opt("terminal")], "Select a terminal's whole screen and scrollback (default: the focused one), ready to copy. On the alternate screen, select only that screen."),
    cmd("terminal.select", [opt("terminal"), opt("at"), opt("to"), opt("mode")], "Start a terminal selection (default: the focused one), replacing the old selection. at defaults to \"cursor\" or takes {row, col}: zero-based cells, rows from the top of the history including the active screen. mode is \"cell\" (default), \"word\" or \"line\" (like double/triple click). With to: {row, col}, the endpoints are exact and the view follows to. Line mode with to selects whole screen rows. Mods read the inclusive endpoints from focused().selection or terminals(); selection.end is the moving end."),
    cmd("terminal.adjust_selection", [opt("terminal"), req("direction")], "Move the selection's moving end: left, right, up, down, page_up, page_down, home, end, line_start or line_end. The view follows the moving end. Fails if there is no selection. Defaults to the focused terminal."),
    cmd("terminal.clear_selection", [opt("terminal")], "Clear a terminal's selection (default: the focused one)."),
    cmd("terminal.copy", [], "Copy the focused terminal's selection. With nothing selected, that key goes to the program."),
    cmd("terminal.scroll", [opt("lines"), opt("pages"), opt("to"), opt("terminal")], "Scroll a terminal's view of its history (default: the focused one). Give exactly one of: lines (a whole number; negative goes up, toward history), pages (a number, fractions allowed; one page is the terminal's rows), to: \"top\" (oldest history) or \"bottom\" (the live screen). This scrolls Herdr's view, not the program."),
    cmd("terminal.send_key", [req("keys"), opt("terminal")], "Send one key in keys.json syntax, such as ctrl-b, to a terminal (default: the focused one). It uses the program's current keyboard mode and goes through the same connection as typing. The terminal must have a view."),
    cmd("terminal.paste", [], "Paste into the focused terminal (copied files as if dropped; an image alone as terminal.paste_image pastes it)."),
    cmd("terminal.paste_image", [], "Ctrl+V: the clipboard's image as a file on the focused terminal's machine, when that's another one; on Windows, paste clipboard text; otherwise Ctrl+V goes to the terminal."),
    cmd("terminal.search", [], "Search the focused terminal's screen and scrollback; the find bar and query stay with that terminal."),
    cmd("agent.focus", [req("terminal")], "Show an agent (sub-agents too)."),
    cmd("agent.next", [], "Show the next agent, in the order the agents list shows them."),
    cmd("agent.prev", [], "Show the previous agent."),
    cmd("agent.select", [req("index")], "Show an agent by position (1 = first), in the same navigation order as `agent.next`."),
    cmd("layout.switch", [opt("name")], "Show a layout (layouts/<name>.json), or the next one."),
    cmd("layout.clone", [req("name"), opt("as")], "Duplicate and show a layout, using the requested destination or the next available copy name."),
    cmd("mod.clone", [req("name"), opt("as")], "Duplicate a mod as <name>-copy (or as)."),
    cmd("layout.set", [req("layout")], "Replace a personal layout tree; shipped layouts accept only click/look fields (not structure)."),
    cmd("layout.toggle", [req("id")], "Hide or show a layout node."),
    cmd("layout.show", [req("id")], "Show a layout node."),
    cmd("layout.hide", [req("id")], "Hide a layout node."),
    cmd("layout.resize", [req("id"), opt("px"), opt("weight")], "Size a layout node."),
    cmd("layout.select", [req("stack"), req("child")], "Show one child of a stack."),
    cmd("layout.reset", [opt("name")], "Reset a shipped layout and its clicks (the old file is kept aside)."),
    cmd("mod.open", [req("name")], "Toggle a mod as the overlay its mod.json describes; calling again closes it."),
    cmd("overlay.close", [opt("id")], "Close an overlay (default: the top dialog or popup)."),
  // The app.
    cmd("app.help", [], "Toggle the keys dialog."),
    cmd("app.welcome", [], "Show the welcome again."),
    cmd("app.whats_new", [], "Show what this release brought (it opens once by itself after an update)."),
    cmd("app.feedback", [opt("message"), opt("from")], "Draft feedback for the person to review and send (from: person or agent)."),
    cmd("app.palette", [], "Toggle the command palette: every command by name, with its key; calling again closes it."),
    cmd("app.settings", [opt("section")], "Open Settings. Sections are look, machines, alerts, updates, privacy, and keyboard (macOS only)."),
    cmd("app.check_updates", [], "Look for a newer Herdr and herdr-core now."),
    cmd("app.test_notification", [], "Send a test system notification now (ChromeOS asks for permission the first time)."),
    cmd("app.update_core", [], "Update herdr-core to its latest release of this generation; terminals keep running."),
    cmd("app.reset", [], "The escape hatch: set the shown layout and keys aside, back to the default screen."),
    cmd("app.theme", [req("name")], "Use a theme (a preset or themes/<name>.json)."),
    cmd("app.zoom_in", [], "Make everything bigger."),
    cmd("app.zoom_out", [], "Make everything smaller."),
    cmd("app.zoom_reset", [], "Back to normal size."),
    cmd("app.update", [], "Restart into the update Herdr downloaded (your terminals keep running)."),
    cmd("app.restart", [], "Restart Herdr without requiring a downloaded update (your terminals keep running)."),
    cmd("app.quit", [], "Quit (macOS)."),
    cmd("app.hide", [], "Hide the app (macOS)."),
    cmd("app.hide_others", [], "Hide other apps (macOS)."),
    cmd("app.show_all", [], "Show all apps (macOS)."),
    cmd("window.close", [], "Close the window (on Linux, quits)."),
    cmd("window.minimize", [], "Minimize the window."),
    cmd("window.maximize", [], "Maximize the window, or back."),
];

export function find(name: string): Command | undefined {
  return COMMANDS.find((c) => c.name === name);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A key's `name:value` shorthand: the value fills the first argument (a number fills `index` when there is one). */
export function shorthand(c: Command, value: string): Record<string, unknown> | null {
  const index = /^\d+$/.test(value) && c.args.some((a) => a.name === "index") ? Number(value) : null;
  if (index !== null) return { index };
  const first = c.args[0];
  return first ? { [first.name]: value } : null;
}

/** Rejects misspelled arguments before a command can use its current-target default. Null is the argument-free form. */
export function validateArgs(c: Command, args: unknown): string | null {
  const valid = c.args.length === 0 ? "none" : c.args.map((a) => a.name).join(", ");
  if (args === null || args === undefined) return null;
  if (!isObject(args)) return `${c.name}: arguments must be an object; valid arguments: ${valid}`;
  const unknown = Object.keys(args).filter((k) => !c.args.some((a) => a.name === k));
  if (unknown.length) return `${c.name}: unknown argument(s): ${unknown.join(", ")}; valid arguments: ${valid}`;
  for (const [key, value] of Object.entries(args)) {
    if (["id", "pane", "space", "terminal", "target"].includes(key) && typeof value !== "string" && value !== null) {
      return `${c.name}: argument ${key} must be a string (or null to omit it)`;
    }
  }
  return null;
}

/** The first required argument that's missing (an empty string counts as missing). */
export function missing(c: Command, args: unknown): string | null {
  const a = isObject(args) ? args : {};
  for (const arg of c.args) {
    if (!arg.required) continue;
    const v = a[arg.name];
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) return arg.name;
  }
  return null;
}

/** The list as data, for `herdr-app commands` and mods. */
export function listing(): { name: string; args: Arg[]; about: string }[] {
  return COMMANDS.map((c) => ({ name: c.name, args: c.args.map((a) => ({ name: a.name, required: a.required })), about: c.about }));
}
