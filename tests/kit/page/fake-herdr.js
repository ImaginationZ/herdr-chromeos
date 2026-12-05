// The mods spike's fake "herdr" module (the real one is src/herdr/herdr.ts):
// herdr-app's defaults/herdr.d.ts (a5b0c75000d0), only the functions
// confirm and sheet-tabs import, over a fixed model the page hands to
// configure(). It keeps the real module's rules that a mod can see:
// - readers return a copy of a snapshot value and record a live read, so a
//   copy re-renders when that value changes (src/mods.rs LiveReads);
// - run() returns null at once and the command lands after the caller
//   returns, in order, before the next render (mods.rs:1517, window.rs:4437;
//   here a microtask, while renders wait for a task); every call is logged
//   in `calls`;
// - setShared() re-renders every mod.
// The commands that change the model here are the ones sheet-tabs sends:
// tab.select/close/move/next/prev, layout.show/hide/select/resize.

import { currentCopy, invalidate } from "../../../src/kit/host.js";

let model = null;
let hooks = {};
export const calls = []; // [{ fn, name?, args? }] in call order

/** The page's fixed model: { spaces, panes, layout, layoutOptions, shared, window, settings, theme }. */
export function configure(m, h = {}) {
  model = m;
  hooks = h;
}

function read(key, value) {
  currentCopy()?.reads.add(key);
  return value === undefined ? undefined : structuredClone(value);
}

/** The model changed under `key`: copies that read it render again (and the page's frame, via hooks). */
export function changed(key) {
  invalidate((copy) => copy.reads.has(key));
  hooks.changed?.(key);
}

export const spaces = () => read("spaces", model.spaces);
export const panes = () => read("panes", model.panes);
export const layout = () => read("layout", model.layout);
export const layoutOptions = () => read("layout_options", model.layoutOptions);
export const window = () => read("window", model.window);
export const settings = () => read("settings", model.settings);
export const theme = () => read("theme", model.theme);
export const checking = () => false;
export const props = () => currentCopy()?.props;
export const shared = (key) => read("shared", model.shared[key]);

export function setShared(key, value) {
  calls.push({ fn: "setShared", key, value });
  model.shared[key] = structuredClone(value);
  invalidate();
  return null;
}

export function openOverlay(spec) {
  const id = `overlay-${calls.length}`;
  calls.push({ fn: "openOverlay", spec: structuredClone(spec), id });
  hooks.openOverlay?.(id, spec);
  return id;
}

export function closeOverlay(id) {
  calls.push({ fn: "closeOverlay", id });
  hooks.closeOverlay?.(id);
  return null;
}

export function run(name, args = {}) {
  if (typeof name !== "string") throw new TypeError("run(name, args): name is a string");
  calls.push({ fn: "run", name, args: structuredClone(args) });
  queueMicrotask(() => apply(name, args)); // lands before the next render, as on the UI turn after the call
  return null;
}

const find = (node, id) => node?.id === id ? node : (node?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null;
const shownSpace = () => model.spaces.find((s) => s.active);
const spaceOf = (tab) => model.spaces.find((s) => s.tabs.some((t) => t.id === tab));

function select(space, id) {
  for (const t of space.tabs) t.active = t.id === id;
  space.tabs.forEach((t, i) => (t.index = i + 1));
  changed("spaces");
  changed("panes");
}

function apply(name, args) {
  const node = args.id ? find(model.layout, args.id) : null;
  switch (name) {
    case "tab.select": {
      const space = spaceOf(args.id);
      if (space) select(space, args.id);
      return;
    }
    case "tab.next":
    case "tab.prev": {
      const space = shownSpace();
      const i = space.tabs.findIndex((t) => t.active);
      const step = name === "tab.next" ? 1 : -1;
      select(space, space.tabs[(i + step + space.tabs.length) % space.tabs.length].id);
      return;
    }
    case "tab.close": {
      const space = spaceOf(args.id);
      if (!space) return;
      const i = space.tabs.findIndex((t) => t.id === args.id);
      const wasActive = space.tabs[i].active;
      space.tabs.splice(i, 1);
      model.panes = model.panes.filter((p) => p.tab !== args.id);
      if (wasActive && space.tabs.length) select(space, space.tabs[Math.min(i, space.tabs.length - 1)].id);
      else select(space, space.tabs.find((t) => t.active)?.id);
      return;
    }
    case "tab.move": {
      const space = spaceOf(args.id);
      const i = space.tabs.findIndex((t) => t.id === args.id);
      const [tab] = space.tabs.splice(i, 1);
      space.tabs.splice(Math.max(0, args.index - 1), 0, tab);
      select(space, space.tabs.find((t) => t.active)?.id);
      return;
    }
    case "layout.show":
    case "layout.hide":
      if (node) node.hidden = name === "layout.hide";
      return changed("layout");
    case "layout.select": {
      const stack = find(model.layout, args.stack);
      if (stack) stack.active = args.child;
      return changed("layout");
    }
    case "layout.resize":
      if (node) node.size = { px: args.px };
      return changed("layout");
  }
}
