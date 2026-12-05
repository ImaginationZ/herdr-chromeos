// Port of herdr-app src/keys.rs at a5b0c75000d0, the parts mods see:
// `current` (0.1.0's command names), `listing` (keys() for the keybind
// help) over the app home's keys.json, with Linux's defaults/keys.json when
// it is missing or unreadable. Binding keys to the keyboard is the window's.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import DEFAULTS from "../../upstream/herdr-app/defaults/keys.json" with { type: "json" };
import { find } from "./commands.ts";

export const ESCAPE_HATCH = "ctrl-alt-shift-escape";
export const DEFAULT_KEYS = JSON.stringify(DEFAULTS, null, 2) + "\n";

const sortedEntries = <T>(o: Record<string, T>) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const isCommand = (a: string) => find(a.includes(":") ? a.slice(0, a.indexOf(":")) : a) !== undefined;

/** 0.1.0's words: projects became spaces, contexts tabs, the start popup the new tab. */
export function current(action: string): string {
  if (action === "mod.open:start") return "tab.new";
  for (const [old, now] of [["project.", "space."], ["context.", "tab."]] as const) {
    if (action.startsWith(old)) {
      const renamed = now + action.slice(old.length);
      if (isCommand(renamed) && !isCommand(action)) return renamed;
    }
  }
  return action;
}

/** A mod's command whose mod is gone: bound to nothing. `hasMod` says whether mods/<name> exists. */
function goneMod(action: string, hasMod: (name: string) => boolean): boolean {
  const name = action.includes(":") ? action.slice(0, action.indexOf(":")) : action;
  if (find(name)) return false;
  const dot = name.indexOf(".");
  if (dot < 0) return false;
  const m = name.slice(0, dot);
  return !m.startsWith("frame-") && !hasMod(m);
}

/** Every binding as { section, keys, action }, for the keybind help. */
export function listing(text: string | null, hasMod: (name: string) => boolean): { section: string; keys: string; action: string }[] {
  let sections: Record<string, Record<string, unknown>>;
  try {
    sections = JSON.parse(text ?? "");
    if (typeof sections !== "object" || sections === null || Array.isArray(sections)) throw new Error();
  } catch {
    sections = DEFAULTS as Record<string, Record<string, unknown>>;
  }
  const out: { section: string; keys: string; action: string }[] = [];
  for (const [s, keys] of sortedEntries(sections)) {
    for (const [k, a] of sortedEntries(keys ?? {})) {
      if (typeof a === "string") {
        const action = current(a);
        if (!goneMod(action, hasMod)) out.push({ section: s, keys: k, action });
      } else if (typeof a === "object" && a !== null && !Array.isArray(a)) {
        out.push({ section: s, keys: k, action: JSON.stringify(a) });
      }
    }
  }
  out.push({ section: "global", keys: ESCAPE_HATCH, action: "app.reset" });
  return out;
}
