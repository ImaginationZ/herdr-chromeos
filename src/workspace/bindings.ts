// keys.json bound to the keyboard, as herdr-app binds it with GPUI: herdr-app
// src/keys.rs at a5b0c75000d0 (`tab`, `parse`, `install`) and the key
// dispatch of vendor/gpui (Keystroke matching, `KeyBindingContextPredicate`
// depth). Each section applies in a key context: "global" in Herdr (the
// window), "terminal" in Terminal, `mod:<name>` where mod == name,
// `layout:<name>` where layout == name. Of the bindings for a keystroke, the
// one whose context matches deepest in the focused element's path wins, and
// at equal depth the later one. "terminal" as an action unbinds the key where
// its section applies (NoAction), so the key goes to the program. After the
// file come ctrl-alt-shift-escape (app.reset, everywhere) and escape in
// Overlay (overlay.close).
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { ESCAPE_HATCH, current } from "../herdr/keys.ts";

export interface Keystroke {
  control: boolean;
  alt: boolean;
  shift: boolean;
  platform: boolean;
  /** The key without shift: "t", "/", "enter", "f2". */
  key: string;
}

/** A context in the focused element's path, outermost first: `{ Herdr: true, layout: "main" }`. */
export type KeyContext = Record<string, string | true>;

export type Predicate = { identifier: string } | { equal: [string, string] };

export type BindingAction =
  | { kind: "command"; name: string; args: unknown }
  | { kind: "send"; text: string }
  | { kind: "none" };

export interface Binding {
  keystroke: Keystroke;
  predicate: Predicate | null;
  action: BindingAction;
  /** Where it came from, as keys.json writes it. */
  section: string;
  keys: string;
}

const MODIFIERS: Record<string, keyof Omit<Keystroke, "key">> = {
  ctrl: "control", control: "control", alt: "alt", option: "alt", shift: "shift",
  cmd: "platform", super: "platform", win: "platform", platform: "platform",
};

/** One keystroke in GPUI's grammar (`ctrl-shift-t`, `ctrl--`, `-`), or null for a chord of several. */
export function parseKeystroke(text: string): Keystroke | null {
  if (/\s/.test(text.trim())) return null;
  const k: Keystroke = { control: false, alt: false, shift: false, platform: false, key: "" };
  let rest = text.trim();
  for (;;) {
    const dash = rest.indexOf("-");
    if (dash <= 0 || dash === rest.length - 1) break;
    const m = MODIFIERS[rest.slice(0, dash).toLowerCase()];
    if (!m) break;
    k[m] = true;
    rest = rest.slice(dash + 1);
  }
  // GPUI's `->ä` form names the character a key types; the key is what counts here.
  const arrow = rest.indexOf("->");
  if (arrow > 0) rest = rest.slice(0, arrow);
  k.key = rest.toLowerCase();
  return k.key ? k : null;
}

/** The DOM's key names as GPUI's. */
const NAMED: Record<string, string> = {
  Enter: "enter", Escape: "escape", " ": "space", Tab: "tab", Backspace: "backspace", Delete: "delete", Insert: "insert",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Home: "home", End: "end",
  PageUp: "pageup", PageDown: "pagedown",
};
/** The key a code types without shift on a US layout (GPUI's Linux keymap reads the unshifted keysym). */
const CODES: Record<string, string> = {
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'",
  Backquote: "`", Comma: ",", Period: ".", Slash: "/", Space: "space", NumpadAdd: "+", NumpadSubtract: "-",
  NumpadMultiply: "*", NumpadDivide: "/", NumpadDecimal: ".", NumpadEnter: "enter",
};

export interface KeyEventLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

/** The keystroke a key event is, and the character it types (`key_char`), as GPUI gives them. */
export function eventKeystroke(e: KeyEventLike): { stroke: Keystroke; char: string | null } | null {
  if (["Control", "Shift", "Alt", "Meta", "OS", "AltGraph", "CapsLock"].includes(e.key)) return null;
  let key = NAMED[e.key];
  if (!key) {
    if (/^F\d{1,2}$/.test(e.key)) key = e.key.toLowerCase();
    else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3).toLowerCase();
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
    else if (/^Numpad\d$/.test(e.code)) key = e.code.slice(6);
    else key = CODES[e.code] ?? e.key.toLowerCase();
  }
  const stroke = { control: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, platform: e.metaKey, key };
  return { stroke, char: e.key.length === 1 ? e.key : null };
}

const sameMods = (a: Keystroke, b: Keystroke, ignoreShift = false) =>
  a.control === b.control && a.alt === b.alt && a.platform === b.platform && (ignoreShift || a.shift === b.shift);

/**
 * GPUI's match: the key itself with exactly the binding's modifiers, or the
 * character it typed with them, shift aside (`ctrl-?` is ctrl-shift-/).
 */
export function strokeMatches(binding: Keystroke, typed: Keystroke, char: string | null): boolean {
  if (binding.key === typed.key && sameMods(binding, typed)) return true;
  // A shifted letter types its own capital: that is the letter's key, not another character.
  if (char !== null && char === binding.key && char.toLowerCase() !== typed.key) {
    return sameMods(binding, typed, true) && (binding.shift ? typed.shift : true);
  }
  return false;
}

/** The section's key context (keys.rs `tab`). */
export function sectionPredicate(section: string): Predicate {
  if (section === "global") return { identifier: "Herdr" };
  if (section === "terminal") return { identifier: "Terminal" };
  const mod = section.startsWith("mod:") ? section.slice(4) : null;
  if (mod) return { equal: ["mod", mod] };
  const layout = section.startsWith("layout:") ? section.slice(7) : null;
  if (layout) return { equal: ["layout", layout] };
  throw new Error(`unknown section ${JSON.stringify(section)}: use "global", "terminal", "layout:<name>" or "mod:<name>"`);
}

/** keys.json's bindings, in order, then the reserved two (keys.rs `parse`, `install`). Problems are listed, not thrown. */
export function parseBindings(text: string): { bindings: Binding[]; problems: string[] } {
  const bindings: Binding[] = [];
  const problems: string[] = [];
  let sections: Record<string, Record<string, unknown>>;
  try {
    sections = JSON.parse(text);
  } catch (e) {
    return { bindings: reserved(), problems: [(e as Error).message] };
  }
  for (const [section, keys] of Object.entries(sections ?? {})) {
    let predicate: Predicate;
    try {
      predicate = sectionPredicate(section);
    } catch (e) {
      problems.push((e as Error).message);
      continue;
    }
    for (const [keysText, raw] of Object.entries(keys ?? {})) {
      if (keysText === ESCAPE_HATCH) {
        problems.push(`${ESCAPE_HATCH} is reserved for resetting Herdr`);
        continue;
      }
      const keystroke = parseKeystroke(keysText);
      if (!keystroke) {
        problems.push(`${section}.${keysText}: only single keystrokes are bound here`);
        continue;
      }
      let action: BindingAction;
      if (typeof raw === "string") {
        const a = current(raw);
        if (a === "terminal") {
          if (section === "global") continue;
          action = { kind: "none" };
        } else if (a.startsWith("send:")) action = { kind: "send", text: a.slice(5) };
        else action = { kind: "command", name: a, args: null };
      } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const o = raw as { command?: unknown; args?: unknown };
        if (typeof o.command !== "string") {
          problems.push(`${section}.${keysText}: key binding command must be a string`);
          continue;
        }
        action = { kind: "command", name: current(o.command), args: o.args ?? {} };
      } else {
        problems.push(`${section}.${keysText}: unknown action ${JSON.stringify(raw)}`);
        continue;
      }
      bindings.push({ keystroke, predicate, action, section, keys: keysText });
    }
  }
  return { bindings: [...bindings, ...reserved()], problems };
}

function reserved(): Binding[] {
  return [
    { keystroke: parseKeystroke(ESCAPE_HATCH)!, predicate: null, action: { kind: "command", name: "app.reset", args: null }, section: "", keys: ESCAPE_HATCH },
    { keystroke: parseKeystroke("escape")!, predicate: { identifier: "Overlay" }, action: { kind: "command", name: "overlay.close", args: null }, section: "", keys: "escape" },
  ];
}

const satisfies = (c: KeyContext, p: Predicate) =>
  "identifier" in p ? c[p.identifier] === true : c[p.equal[0]] === p.equal[1];

/** How deep in `path` the predicate matches: the innermost context's depth, -1 for none; a binding without a context matches everywhere, deepest. */
function depth(path: KeyContext[], p: Predicate | null): number {
  if (p === null) return path.length;
  for (let i = path.length - 1; i >= 0; i--) if (satisfies(path[i]!, p)) return i;
  return -1;
}

/** The binding a keystroke runs in this context path, or null (the key goes on to the element). */
export function resolve(bindings: Binding[], path: KeyContext[], stroke: Keystroke, char: string | null): Binding | null {
  let best: Binding | null = null;
  let bestDepth = -1;
  for (const b of bindings) {
    if (!strokeMatches(b.keystroke, stroke, char)) continue;
    const d = depth(path, b.predicate);
    if (d < 0) continue;
    if (d >= bestDepth) {
      best = b;
      bestDepth = d;
    }
  }
  return best;
}

/** keys.rs `shortcut_label` on Linux, with ChromeOS's Search for the platform key (deviation 13). */
export function label(binding: string): string {
  return binding.split(/\s+/).map((stroke) => {
    const k = parseKeystroke(stroke);
    if (!k) return stroke;
    const names: Record<string, string> = { escape: "Esc", pageup: "Page Up", pagedown: "Page Down" };
    const key = names[k.key] ?? k.key.charAt(0).toUpperCase() + k.key.slice(1);
    return [k.control && "Ctrl", k.alt && "Alt", k.shift && "⇧", k.platform && "Search", key].filter(Boolean).join(" ");
  }).join(", ");
}
