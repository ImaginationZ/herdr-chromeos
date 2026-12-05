// A layout's options as drawn: herdr-app src/layout/option_sets.rs at
// a5b0c75000d0 (`project_options`, `Patch::apply`, `put`). Each option of the
// layout's root may name, per value, fields to set on nodes (`set`); the
// window draws the layout with the selected values' fields applied over the
// person's clicks. The layout itself (what mods read, what is saved) keeps
// the clicks only. Mod dependencies a set could reveal are not checked here:
// the shipped layout's sets show and hide nothing.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import * as L from "../herdr/layout.ts";
import type { Node } from "../herdr/layout.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

/** The fields under which a set goes one level deeper instead of replacing the value. */
const BRANCHES = new Set(["content", "content.pane", "content.pane.header"]);

function put(target: Json, fields: Json, path: string[]): void {
  for (const [name, value] of Object.entries(fields ?? {})) {
    const at = [...path, name];
    if (BRANCHES.has(at.join(".")) && value && typeof value === "object" && !Array.isArray(value)) {
      if (!target[name] || typeof target[name] !== "object") continue; // validated in herdr-app: the branch exists
      put(target[name], value, at);
    } else if (value === null) delete target[name];
    else target[name] = structuredClone(value);
  }
}

/** The value an option has as a set key: a switch's `on`/`off`, a choice's value. */
function selected(value: unknown): string | null {
  if (value === true) return "on";
  if (value === false) return "off";
  return typeof value === "string" ? value : null;
}

/** True when some option of `root` sets fields for one of its values. */
export function hasOptionSets(root: Node): boolean {
  return Object.values((root.options ?? {}) as Record<string, Json>).some((o) => o?.set && Object.values(o.set).some((nodes) => nodes && Object.keys(nodes as object).length > 0));
}

/**
 * `chrome` (the layout with this screen's clicks) with the sets of the
 * selected `values` applied, or null when the layout has no sets. `values`
 * is what layoutOptions() gives: each option's resolved value.
 */
export function projectOptions(chrome: Node, values: Record<string, unknown>): Node | null {
  if (!hasOptionSets(chrome)) return null;
  const tree = structuredClone(chrome);
  for (const [key, option] of Object.entries((chrome.options ?? {}) as Record<string, Json>)) {
    if (!option?.set) continue;
    const value = selected(values[key]);
    if (value === null) continue;
    for (const [id, fields] of Object.entries((option.set[value] ?? {}) as Record<string, Json>)) {
      const target = L.find(tree, id);
      if (!target) continue;
      // A patch edits the node's own fields: its children and options stay as they are.
      const { children, options, ...own } = target;
      put(own, fields, []);
      for (const k of Object.keys(target)) delete target[k];
      Object.assign(target, own);
      if (children !== undefined) target.children = children;
      if (options !== undefined) target.options = options;
    }
  }
  return tree;
}
