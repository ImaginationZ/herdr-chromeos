// keys.json bound to the keyboard (src/workspace/bindings.ts): GPUI's
// keystroke grammar and match, keys.rs's sections, NoAction, the reserved
// bindings, and which binding wins in a context path. keys.rs's own test
// (`shortcut_labels_follow_the_key_grammar`) covers labels, which the mods
// draw themselves; its key grammar cases are ported here as parses.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { eventKeystroke, label, parseBindings, parseKeystroke, resolve, sectionPredicate, strokeMatches, type KeyContext } from "../../src/workspace/bindings.ts";

const KEYS = readFileSync(new URL("../../upstream/herdr-app/defaults/keys.json", import.meta.url), "utf8");
const ev = (key: string, code: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {}) =>
  eventKeystroke({ key, code, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift, metaKey: !!mods.meta })!;
const HERDR: KeyContext = { Herdr: true, layout: "main" };
const TERMINAL: KeyContext = { Terminal: true };

describe("the keystroke grammar (keys.rs shortcut_labels_follow_the_key_grammar's cases)", () => {
  test("modifiers, a dash key, a typed character and plain keys", () => {
    expect(parseKeystroke("ctrl-shift-t")).toEqual({ control: true, alt: false, shift: true, platform: false, key: "t" });
    expect(parseKeystroke("sHiFt-cTrL->")).toMatchObject({ control: true, shift: true, key: ">" });
    expect(parseKeystroke("ctrl->")).toMatchObject({ control: true, shift: false, key: ">" });
    expect(parseKeystroke("ctrl-a->ä")).toMatchObject({ control: true, key: "a" });
    expect(parseKeystroke("ctrl--")).toMatchObject({ control: true, key: "-" });
    expect(parseKeystroke("-")).toMatchObject({ control: false, key: "-" });
    expect(parseKeystroke("f2")).toMatchObject({ key: "f2" });
    expect(parseKeystroke("ctrl-shift")).toMatchObject({ control: true, key: "shift" });
    expect(parseKeystroke("ctrl-a b")).toBeNull();
  });

  test("labels name the platform key Search (deviation 13)", () => {
    expect(label("ctrl-shift-t")).toBe("Ctrl ⇧ T");
    expect(label("super-k")).toBe("Search K");
    expect(label("ctrl-pagedown")).toBe("Ctrl Page Down");
  });
});

describe("GPUI's keystroke match", () => {
  test("the key without shift, or the character it types with shift aside", () => {
    expect(ev("T", "KeyT", { ctrl: true, shift: true }).stroke).toMatchObject({ key: "t", control: true, shift: true });
    expect(strokeMatches(parseKeystroke("ctrl-shift-t")!, ...pair(ev("T", "KeyT", { ctrl: true, shift: true })))).toBe(true);
    // A shifted letter is not the plain letter.
    expect(strokeMatches(parseKeystroke("ctrl-t")!, ...pair(ev("T", "KeyT", { ctrl: true, shift: true })))).toBe(false);
    // ctrl-? is ctrl-shift-/ on a US keyboard; both bindings match it.
    const q = ev("?", "Slash", { ctrl: true, shift: true });
    expect(strokeMatches(parseKeystroke("ctrl-?")!, ...pair(q))).toBe(true);
    expect(strokeMatches(parseKeystroke("ctrl-shift-/")!, ...pair(q))).toBe(true);
    expect(strokeMatches(parseKeystroke("ctrl-+")!, ...pair(ev("+", "Equal", { ctrl: true, shift: true })))).toBe(true);
    expect(strokeMatches(parseKeystroke("ctrl-=")!, ...pair(ev("=", "Equal", { ctrl: true })))).toBe(true);
    expect(strokeMatches(parseKeystroke("alt-1")!, ...pair(ev("¡", "Digit1", { alt: true })))).toBe(true);
    expect(eventKeystroke({ key: "Shift", code: "ShiftLeft", ctrlKey: false, altKey: false, shiftKey: true, metaKey: false })).toBeNull();
  });
});

const pair = (e: ReturnType<typeof ev>) => [e.stroke, e.char] as const;

describe("keys.rs sections and the window's dispatch", () => {
  const { bindings, problems } = parseBindings(KEYS);
  const run = (path: KeyContext[], e: ReturnType<typeof ev>) => resolve(bindings, path, e.stroke, e.char);

  test("herdr-app's keys.json parses whole; the reserved two come last", () => {
    expect(problems).toEqual([]);
    expect(bindings.length).toBe(Object.values(JSON.parse(KEYS)).reduce((n: number, s) => n + Object.keys(s as object).length, 0) + 2);
    expect(bindings.at(-2)).toMatchObject({ keys: "ctrl-alt-shift-escape", action: { name: "app.reset" } });
    expect(bindings.at(-1)).toMatchObject({ keys: "escape", predicate: { identifier: "Overlay" }, action: { name: "overlay.close" } });
    expect(() => sectionPredicate("elsewhere")).toThrow(/unknown section/);
    expect(sectionPredicate("mod:picker")).toEqual({ equal: ["mod", "picker"] });
    expect(sectionPredicate("layout:main")).toEqual({ equal: ["layout", "main"] });
  });

  test("global keys work everywhere in the window; terminal keys only in a terminal", () => {
    expect(run([HERDR], ev("T", "KeyT", { ctrl: true, shift: true }))?.action).toEqual({ kind: "command", name: "tab.new", args: null });
    expect(run([HERDR, TERMINAL], ev("1", "Digit1", { alt: true }))?.action).toMatchObject({ name: "space.select:1" });
    expect(run([HERDR], ev("V", "KeyV", { ctrl: true, shift: true }))).toBeNull();
    expect(run([HERDR, TERMINAL], ev("V", "KeyV", { ctrl: true, shift: true }))?.action).toMatchObject({ name: "terminal.paste" });
    expect(run([HERDR, TERMINAL], ev("Backspace", "Backspace", { ctrl: true }))?.action).toEqual({ kind: "send", text: "\u0017" });
    expect(run([HERDR, { Overlay: true }, { Mod: true, mod: "help" }], ev("Escape", "Escape"))?.action).toMatchObject({ name: "overlay.close" });
    expect(run([HERDR, TERMINAL], ev("Escape", "Escape"))).toBeNull();
    expect(run([HERDR, TERMINAL], ev("Escape", "Escape", { ctrl: true, alt: true, shift: true }))?.action).toMatchObject({ name: "app.reset" });
  });

  test("the deepest context wins, then the later binding; \"terminal\" unbinds a key there", () => {
    const own = parseBindings(JSON.stringify({
      global: { "ctrl-k": "tab.new", "alt-x": "pane.close" },
      "layout:main": { "ctrl-k": "space.new" },
      terminal: { "ctrl-k": "terminal", "alt-x": "send:x" },
      "mod:picker": { "ctrl-k": "picker.next" },
    }));
    expect(own.problems).toEqual([]);
    const k = ev("k", "KeyK", { ctrl: true });
    // layout:main matches the same context as global, and comes later.
    expect(resolve(own.bindings, [HERDR], k.stroke, k.char)?.action).toMatchObject({ name: "space.new" });
    expect(resolve(own.bindings, [HERDR, TERMINAL], k.stroke, k.char)?.action).toEqual({ kind: "none" });
    expect(resolve(own.bindings, [HERDR, { Mod: true, mod: "picker" }], k.stroke, k.char)?.action).toMatchObject({ name: "picker.next" });
    const x = ev("x", "KeyX", { alt: true });
    expect(resolve(own.bindings, [HERDR, TERMINAL], x.stroke, x.char)?.action).toEqual({ kind: "send", text: "x" });
    // "terminal" in global binds nothing; the reserved hatch can't be taken.
    const bad = parseBindings(JSON.stringify({ global: { "ctrl-j": "terminal", "ctrl-alt-shift-escape": "tab.new" } }));
    expect(bad.bindings.length).toBe(2);
    expect(bad.problems).toEqual(["ctrl-alt-shift-escape is reserved for resetting Herdr"]);
    expect(parseBindings(JSON.stringify({ global: { "ctrl-j": { command: "tab.new", args: { name: "x" } } } })).bindings[0]!.action).toEqual({ kind: "command", name: "tab.new", args: { name: "x" } });
  });
});
