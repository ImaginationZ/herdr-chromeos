// gpui-kit's `NativeElement` for the DOM: the fluent builder the mods chain,
// and materialize(), which turns one render's description into DOM nodes.
// Implements, as api/gpui-kit.d.ts declares them at herdr-app a5b0c75000d0:
// `div`, `svg`, `image`; children (`child`, `children`, `map`, `when`, `id`);
// the style methods the target mods call (sizes, padding, margin, position,
// flex, colors, text, borders, corners, opacity, overflow, cursor); state
// styles (`hover`, `focus`); `spin`; `tooltip`, `accessibility_label`;
// `track_focus`, `track_scroll`; a scrollbar's `mode`; `frames`; and the
// handlers `on_click`, `on_mouse_down`, `on_mouse_up`, `on_mouse_move`,
// `on_hover`, `on_key_down`, `on_scroll_wheel`, `on_size_change`,
// `on_window_mouse_move`, `on_mouse_down_out`, `on_action`; `role`,
// `aria_selected`; a Popup's `content`. gpui-base's `Input` draws an InputState's
// retained <input> (gpui-base.js).
//
// How GPUI's layout maps (vendor/gpui-pre/src/style.rs `Style::default`,
// crates/herdr-shell/src/style.rs):
// - every element is `display: block`, `position: relative`, border-box
//   (taffy), flex-direction row once `flex()`, flex-shrink 1, min-size auto;
// - a bare number is px; a string is "auto", "50%", "12px" or "1rem", where
//   1 rem is the window's rem (herdr-app: ui_font_size, 13 px), not CSS's;
// - a color is "#rrggbb", "#rrggbbaa" or a Base token name;
// - a string child is a text node of its own (a taffy leaf), so it is a block
//   span here, and the text style (`text_overflow` included) is inherited, as
//   GPUI's TextStyleRefinement is; CSS does not inherit text-overflow, so the
//   span that holds the text gets the ellipsis;
// - text keeps its spaces and line breaks, as GPUI shapes it (CSS's
//   `pre-wrap`; `pre` under truncate() or whitespace_nowrap(), which don't wrap);
// - a border has no color until `border_color` (CSS would use currentColor).

import { currentCopy, within } from "./host.js";

export const config = {
  rem: 13, // herdr-app src/window.rs:6148 window.set_rem_size(ui_font_size), settings.rs:577
  assets: "/", // where paths like "mods/pane/close.svg" resolve (the app home)
  tokens: {}, // Base color tokens, set by the host from the theme
  zoom: 1, // settings.zoom, set by the host (src/workspace/frame.ts setZoom)
};

const len = (v) => {
  if (typeof v === "number") return `${v}px`;
  if (v === "auto") return "auto";
  const rem = /^(-?[\d.]+)rem$/.exec(v);
  if (rem) return `${Number(rem[1]) * config.rem}px`;
  if (/^-?[\d.]+(px|%)$/.test(v)) return v;
  throw new Error(`not a length: ${JSON.stringify(v)}`);
};
const color = (v) => {
  if (/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return v;
  if (v in config.tokens) return config.tokens[v];
  throw new Error(`not a color: ${JSON.stringify(v)}`);
};

// A font family: quoted, unless CSS's generic one ("monospace" is in fonts(), herdr.ts).
const family = (v) => (/^(monospace|ui-monospace|sans-serif|serif|system-ui)$/.test(v) ? v : `"${v.replace(/"/g, "")}"`);

// Style methods: name -> CSS declarations. One argument unless noted.
const one = (...props) => (v) => Object.fromEntries(props.map((p) => [p, len(v)]));
const fixed = (decls) => () => decls;
const STYLES = {
  w: one("width"), h: one("height"), size: one("width", "height"),
  min_w: one("minWidth"), min_h: one("minHeight"), max_w: one("maxWidth"), max_h: one("maxHeight"),
  p: one("padding"), px: one("paddingLeft", "paddingRight"), py: one("paddingTop", "paddingBottom"),
  pt: one("paddingTop"), pb: one("paddingBottom"), pl: one("paddingLeft"), pr: one("paddingRight"),
  m: one("margin"), mx: one("marginLeft", "marginRight"), my: one("marginTop", "marginBottom"),
  mt: one("marginTop"), mb: one("marginBottom"), ml: one("marginLeft"), mr: one("marginRight"),
  top: one("top"), bottom: one("bottom"), left: one("left"), right: one("right"), inset: one("inset"),
  gap: one("gap"), gap_x: one("columnGap"), gap_y: one("rowGap"),
  flex_grow: (v) => ({ flexGrow: String(v) }), flex_shrink: (v) => ({ flexShrink: String(v) }),
  flex_basis: one("flexBasis"),
  bg: (v) => ({ backgroundColor: color(v) }),
  text_color: (v) => ({ color: color(v) }),
  text_size: one("fontSize"),
  font_weight: (v) => ({ fontWeight: String(v) }),
  line_height: (v) => ({ lineHeight: typeof v === "number" ? String(v) : len(v) }),
  opacity: (v) => ({ opacity: String(v) }),
  border: one("borderWidth"), border_t: one("borderTopWidth"), border_b: one("borderBottomWidth"),
  border_l: one("borderLeftWidth"), border_r: one("borderRightWidth"),
  border_color: (v) => ({ borderColor: color(v) }),
  rounded: one("borderRadius"),
  rounded_t: one("borderTopLeftRadius", "borderTopRightRadius"),
  rounded_b: one("borderBottomLeftRadius", "borderBottomRightRadius"),
  rounded_bl: one("borderBottomLeftRadius"),
  // No argument (GPUI's reflected Styled methods, vendor/gpui-pre/src/styled.rs).
  flex: fixed({ display: "flex" }),
  flex_row: fixed({ display: "flex", flexDirection: "row" }),
  flex_col: fixed({ display: "flex", flexDirection: "column" }),
  flex_1: fixed({ flexGrow: "1", flexShrink: "1", flexBasis: "0%" }),
  flex_initial: fixed({ flexGrow: "0", flexShrink: "1", flexBasis: "auto" }),
  flex_none: fixed({ flexGrow: "0", flexShrink: "0", flexBasis: "auto" }),
  flex_auto: fixed({ flexGrow: "1", flexShrink: "1", flexBasis: "auto" }),
  rounded_full: fixed({ borderRadius: "9999px" }),
  text_right: fixed({ textAlign: "right" }),
  text_center: fixed({ textAlign: "center" }),
  size_full: fixed({ width: "100%", height: "100%" }),
  w_full: fixed({ width: "100%" }), h_full: fixed({ height: "100%" }),
  items_center: fixed({ alignItems: "center" }), items_start: fixed({ alignItems: "flex-start" }),
  items_end: fixed({ alignItems: "flex-end" }),
  self_end: fixed({ alignSelf: "flex-end" }), self_start: fixed({ alignSelf: "flex-start" }),
  justify_center: fixed({ justifyContent: "center" }), justify_end: fixed({ justifyContent: "flex-end" }),
  justify_between: fixed({ justifyContent: "space-between" }),
  absolute: fixed({ position: "absolute" }), relative: fixed({ position: "relative" }),
  border_1: fixed({ borderWidth: "1px" }),
  overflow_hidden: fixed({ overflow: "hidden" }),
  // GPUI's plain scroll areas paint no bar; overflow_*_scrollbar paints Base's.
  overflow_x_scroll: fixed({ overflowX: "auto", overflowY: "hidden", scrollbarWidth: "none" }),
  overflow_y_scroll: fixed({ overflowY: "auto", overflowX: "hidden", scrollbarWidth: "none" }),
  overflow_y_scrollbar: fixed({ overflowY: "auto", overflowX: "hidden", scrollbarWidth: "thin" }),
  overflow_x_scrollbar: fixed({ overflowX: "auto", overflowY: "hidden", scrollbarWidth: "thin" }),
  cursor_pointer: fixed({ cursor: "pointer" }),
  cursor_text: fixed({ cursor: "text" }),
  font_medium: fixed({ fontWeight: "500" }), font_semibold: fixed({ fontWeight: "600" }),
  font_bold: fixed({ fontWeight: "700" }),
  whitespace_nowrap: fixed({ whiteSpace: "nowrap" }),
  flex_wrap: fixed({ flexWrap: "wrap" }),
  self_center: fixed({ alignSelf: "center" }),
  inset_0: fixed({ inset: "0" }),
  max_w_full: fixed({ maxWidth: "100%" }),
  min_h_full: fixed({ minHeight: "100%" }),
  border_2: fixed({ borderWidth: "2px" }),
  cursor_grab: fixed({ cursor: "grab" }),
  // Tailwind's, as gpui's styled.rs has them.
  shadow_sm: fixed({ boxShadow: "0 1px 2px 0 #0000000d" }),
  shadow_md: fixed({ boxShadow: "0 4px 6px -1px #0000001a, 0 2px 4px -2px #0000001a" }),
  font_family: (v) => ({ fontFamily: family(String(v)) }),
  truncate: fixed({ overflow: "hidden", whiteSpace: "nowrap", gkEllipsis: true }),
};

/** Names a mod called that this subset lacks: the test reads it to list what is missing. */
export const missing = new Set();

class NativeElement {
  constructor(kind, arg) {
    this.kind = kind; // "div", "svg", "image", "button", "scrollbar", "popup", "input", "textview", "editor", "vlist"
    this.arg = arg;
    this.css = {};
    this.kids = [];
    this.handlers = [];
    this.attrs = {};
    this.used = false;
    // Every field read later is set here: a missing one would reach the Proxy below.
    this.gkId = null;
    this.hoverCss = this.focusCss = this.focusHandle = this.scrollHandle = null;
    this.spinMs = 0;
    this.barMode = null;
    this.frameList = null;
    this.popupContent = null;
    this.barAxis = null;
  }
  child(c) {
    if (c instanceof NativeElement) {
      if (c.used) throw new Error("an element is used once");
      c.used = true;
    }
    this.kids.push(c);
    return this;
  }
  children(list) {
    for (const c of list) this.child(c);
    return this;
  }
  map(f) { return f(this); }
  when(cond, branch) { return cond ? branch(this) : this; }
  id(name) { this.gkId = String(name); return this; }
  tooltip(text) { this.attrs.title = text; return this; }
  accessibility_label(text) { this.attrs["aria-label"] = text; return this; }
  role(name) { this.attrs.role = String(name); return this; }
  aria_selected(on) { this.attrs["aria-selected"] = String(Boolean(on)); return this; }
  /** gpui-base `Popup`: what it shows anchored under its trigger, while it is set. */
  content(el) {
    if (this.kind !== "popup") throw new Error("content(): only a Popup has a content slot");
    if (el instanceof NativeElement) el.used = true;
    this.popupContent = el;
    return this;
  }
  hover(declare) { this.hoverCss = stateStyle(declare); return this; }
  focus(declare) { this.focusCss = stateStyle(declare); return this; }
  spin(ms) { this.spinMs = Math.max(100, ms); return this; }
  /** Shows each string in turn as the element's text, `ms` apart, on one clock for every view. */
  frames(list, ms) {
    if (!Array.isArray(list) || !list.length) throw new Error("frames: a list of strings");
    this.frameList = { list: list.map(String), ms: Math.max(16, Number(ms) || 16) };
    return this;
  }
  track_focus(handle) { this.focusHandle = handle; return this; }
  track_scroll(handle) { this.scrollHandle = handle; return this; }
  /** "always" keeps the bar; "hover" and "scrolling" show it while the pointer is over the area. */
  mode(value) {
    if (!["scrolling", "hover", "always"].includes(value)) throw new Error(`mode: not a scrollbar mode: ${JSON.stringify(value)}`);
    this.barMode = value;
    return this;
  }
  /** TextView: the text can be selected and copied. */
  selectable(on = true) { this.css.userSelect = on ? "text" : "none"; this.css.cursor ??= on ? "text" : undefined; return this; }
  viewport_from_layout() { return this; } // the bar measures its own box anyway (gpui-base.js Scrollbar)
  on_click(h) { return this.on("click", h); }
  on_mouse_down(button, h) { return this.on("mousedown", h, button); }
  on_mouse_up(button, h) { return this.on("mouseup", h, button); }
  on_mouse_move(h) { return this.on("mousemove", h); }
  /** Reports the pointer's entry (true) and exit (false), once per change. */
  on_hover(h) { return this.on("hover", h); }
  on_key_down(h) { return this.on("keydown", h); }
  on_scroll_wheel(h) { return this.on("wheel", h); }
  on_size_change(h) { return this.on("size", h); }
  on_window_mouse_move(h) { return this.on("windowmove", h); }
  /** A press anywhere outside this element (capture phase, as GPUI's). */
  on_mouse_down_out(h) { return this.on("downout", h); }
  /** An action the keys bind, while focus is in this element (frame.ts dispatches "gk-action"). */
  on_action(action, h) { this.handlers.push({ type: "action", handler: h, action: String(action) }); return this; }
  on(type, handler, button) {
    this.handlers.push({ type, handler, button });
    return this;
  }
}
for (const [name, f] of Object.entries(STYLES)) {
  NativeElement.prototype[name] = function (...args) {
    Object.assign(this.css, f(...args));
    return this;
  };
}
// A method this subset lacks fails loudly, as herdr-shell's suggest() does for a typo.
Object.setPrototypeOf(NativeElement.prototype, new Proxy({}, {
  get(_, name) {
    if (typeof name === "symbol" || name === "then" || name === "toJSON") return undefined;
    missing.add(name);
    throw new Error(`gpui-kit (DOM subset): ${String(name)}() is not implemented`);
  },
}));

function stateStyle(declare) {
  const el = new NativeElement("div");
  declare(el);
  return el.css;
}

export const element = (kind, arg) => new NativeElement(kind, arg);
export const isElement = (v) => v instanceof NativeElement;

// ---- materialize ---------------------------------------------------------

const BUTTONS = { 0: "left", 1: "middle", 2: "right", 3: "back", 4: "forward" };
const KEYS = { Enter: "enter", Escape: "escape", " ": "space", Tab: "tab", Backspace: "backspace", Delete: "delete",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Home: "home", End: "end",
  PageUp: "pageup", PageDown: "pagedown" };
const modifiers = (e) => ({ shift: e.shiftKey, control: e.ctrlKey, alt: e.altKey, platform: e.metaKey, function: false });
const point = (x, y) => ({ x, y });

function keyEvent(e) {
  const key = KEYS[e.key] ?? e.key.toLowerCase();
  const mods = [e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift", e.metaKey && "cmd"].filter(Boolean);
  return { key, keystroke: [...mods, key].join("-"), key_char: e.key.length === 1 ? e.key : undefined,
    modifiers: modifiers(e), is_held: e.repeat };
}

// Positions in the mods' own pixels: the window's divided by settings.zoom
// (the layers are zoomed with CSS, frame.ts setZoom).
function mouseEvent(e, node) {
  const r = node.getBoundingClientRect();
  const z = config.zoom;
  return { button: BUTTONS[e.button], click_count: e.detail || 1, position: point(e.clientX / z, e.clientY / z),
    local_position: point((e.clientX - r.left) / z, (e.clientY - r.top) / z),
    bounds: { x: r.left / z, y: r.top / z, width: r.width / z, height: r.height / z }, modifiers: modifiers(e) };
}

const held = (e) => e.buttons & 1 ? "left" : e.buttons & 2 ? "right" : e.buttons & 4 ? "middle" : undefined;

// GPUI's scroll delta is positive towards the start (wheel up): the opposite of the DOM's deltaY.
function wheelEvent(e) {
  const lines = e.deltaMode === 1;
  const px = lines ? 16 : 1;
  const delta = point(-e.deltaX * px, -e.deltaY * px);
  return { delta, delta_lines: lines ? point(-e.deltaX, -e.deltaY) : undefined, touch_phase: "moved",
    position: point(e.clientX / config.zoom, e.clientY / config.zoom), modifiers: modifiers(e) };
}

// A click is a press and a release on the same element id, as GPUI's on_click; the DOM's
// own click would be lost when a render between the two replaces the node.
let pressed = null;
addEventListener("mouseup", () => setTimeout(() => (pressed = null)), true);

function listen(node, el, h, copy, path) {
  const run = (e, ...args) => within(copy, "event", () => h.handler(...args, copy.cx), e);
  const forButton = (e) => h.button === undefined || BUTTONS[e.button] === h.button;
  switch (h.type) {
    case "mousedown":
    case "mouseup":
      if (h.button === "right") node.addEventListener("contextmenu", (e) => e.preventDefault());
      node.addEventListener(h.type, (e) => forButton(e) && run(e, mouseEvent(e, node)));
      break;
    case "click":
      node.addEventListener("mousedown", (e) => { if (e.button === 0 && !pressed) pressed = path; });
      node.addEventListener("mouseup", (e) => {
        if (e.button === 0 && pressed === path) run(e, { click_count: e.detail || 1, modifiers: modifiers(e) });
      });
      break;
    case "mousemove":
      node.addEventListener("mousemove", (e) => {
        const { position, local_position, bounds, modifiers: mods } = mouseEvent(e, node);
        run(e, { position, local_position, bounds, modifiers: mods, pressed_button: held(e) });
      });
      break;
    case "keydown":
      node.addEventListener("keydown", (e) => run(e, keyEvent(e)));
      break;
    case "hover": {
      // Keyed by element path and order, so a render that replaces the node doesn't report again.
      const key = `hover:${path}:${copy.mounted.hover.length}`;
      const set = (e, on) => {
        if (Boolean(copy.state.get(key)) === on) return;
        copy.state.set(key, on);
        run(e, on);
      };
      node.addEventListener("pointerenter", (e) => set(e, true));
      node.addEventListener("pointerleave", (e) => set(e, false));
      copy.mounted.hover.push({ node, key, set });
      break;
    }
    case "wheel":
      node.addEventListener("wheel", (e) => run(e, wheelEvent(e)), { passive: true });
      break;
    case "size":
      copy.mounted.observe.push({ node, path, h });
      break;
    case "downout": {
      const f = (e) => {
        if (node.isConnected && !node.contains(e.target)) run(e, mouseEvent(e, node));
      };
      addEventListener("mousedown", f, true);
      copy.mounted.cleanup.push(() => removeEventListener("mousedown", f, true));
      break;
    }
    case "action":
      node.addEventListener("gk-action", (e) => {
        if (e.detail?.action === h.action) run(e, { action: h.action, args: e.detail.args ?? null });
      });
      break;
    case "windowmove": {
      const f = (e) => run(null, { position: point(e.clientX / config.zoom, e.clientY / config.zoom), modifiers: modifiers(e),
        pressed_button: held(e) });
      addEventListener("mousemove", f);
      copy.mounted.cleanup.push(() => removeEventListener("mousemove", f));
      break;
    }
  }
}

function applyState(node, css, on) {
  if (!on) {
    for (const [k, v] of Object.entries(node.gkSaved?.get(css) ?? {})) node.style[k] = v;
    return;
  }
  const saved = {};
  for (const k of Object.keys(css)) saved[k] = node.style[k];
  (node.gkSaved ??= new Map()).set(css, saved);
  Object.assign(node.style, css);
}

const BASE = { boxSizing: "border-box", position: "relative", display: "block", borderStyle: "solid",
  borderWidth: "0", borderColor: "transparent", minWidth: "auto", minHeight: "auto", flexShrink: "1" };

/** Builds DOM for one render's tree. `copy.mounted` gathers what runs after the nodes are in the page. */
export function materialize(tree, copy) {
  copy.mounted = { observe: [], cleanup: [], focus: [], scroll: [], bars: [], hover: [], hoverCss: [], inputs: [], popups: [], lists: [] };
  return build(tree, copy, { path: "", ellipsis: false, nowrap: false });
}

function build(el, copy, ctx) {
  if (!(el instanceof NativeElement)) {
    const span = document.createElement("span");
    Object.assign(span.style, { display: "block", position: "relative" });
    span.style.whiteSpace = ctx.nowrap ? "pre" : "pre-wrap";
    if (ctx.ellipsis) Object.assign(span.style, { overflow: "hidden", textOverflow: "ellipsis" });
    span.textContent = String(el);
    return span;
  }
  const { gkEllipsis, ...css } = el.css;
  const path = el.gkId ? `${ctx.path}/${el.gkId}` : ctx.path;
  const tag = el.kind === "image" ? "img" : el.kind === "svg" ? "span" : "div";
  const node = document.createElement(tag);
  Object.assign(node.style, BASE, css);
  if (el.gkId) node.dataset.gkId = el.gkId;
  if (el.gkId) node.dataset.gkPath = path;
  for (const [k, v] of Object.entries(el.attrs)) node.setAttribute(k, v);
  if (el.kind === "svg") {
    // Drawn as a mask in the text color, as GPUI draws an svg (currentColor glyphs).
    const url = `url("${config.assets}${el.arg}")`;
    Object.assign(node.style, { backgroundColor: "currentColor", maskImage: url, maskSize: "100% 100%",
      maskRepeat: "no-repeat", flexShrink: css.flexShrink ?? "0" });
    if (!css.width) node.style.width = node.style.height = "1em";
  }
  if (el.kind === "image") node.src = `${config.assets}${el.arg}`;
  if (el.kind === "textview") node.append(...htmlNodes(String(el.arg ?? "")));
  if (el.kind === "button") { node.setAttribute("role", "button"); node.tabIndex = 0; }
  if (el.kind === "input") {
    if (!css.display) Object.assign(node.style, { display: "flex", alignItems: "center" });
    node.append(el.arg.mount(copy));
    copy.mounted.inputs.push(el.arg);
  }
  if (el.kind === "editor") {
    if (!css.display) Object.assign(node.style, { display: "flex", alignItems: "flex-start" });
    node.append(el.arg.mount(copy));
    copy.mounted.inputs.push(el.arg);
  }
  const nowrap = css.whiteSpace === "nowrap" || ctx.nowrap;
  if (el.kind === "vlist") virtualList(node, el, copy, { path, ellipsis: gkEllipsis ?? ctx.ellipsis, nowrap });
  if (el.frameList) copy.mounted.cleanup.push(frames(node, el.frameList));
  if (el.spinMs) copy.mounted.cleanup.push(spinner(node, el.spinMs));
  if (el.hoverCss) {
    node.addEventListener("pointerenter", () => applyState(node, el.hoverCss, true));
    node.addEventListener("pointerleave", () => applyState(node, el.hoverCss, false));
    copy.mounted.hoverCss.push({ node, css: el.hoverCss });
  }
  if (el.focusHandle) {
    node.tabIndex = -1;
    node.style.outline = "none";
    el.focusHandle.element = node;
    copy.mounted.focus.push(el.focusHandle);
  }
  if (el.focusCss) {
    node.addEventListener("focus", () => applyState(node, el.focusCss, true));
    node.addEventListener("blur", () => applyState(node, el.focusCss, false));
  }
  if (el.scrollHandle) el.scrollHandle.attach(node);
  if (el.barMode && el.barMode !== "always" && css.scrollbarWidth === "thin") {
    node.style.scrollbarWidth = "none";
    node.addEventListener("pointerenter", () => (node.style.scrollbarWidth = "thin"));
    node.addEventListener("pointerleave", () => (node.style.scrollbarWidth = "none"));
  }
  if (/auto|scroll/.test(`${css.overflowX ?? ""}${css.overflowY ?? ""}`) && el.gkId) copy.mounted.scroll.push({ node, path });
  if (el.kind === "scrollbar" && el.barMode) node.dataset.gkMode = el.barMode;
  if (el.kind === "scrollbar") copy.mounted.bars.push({ node, target: String(el.arg), axis: el.barAxis ?? "x" });
  for (const h of el.handlers) listen(node, el, h, copy, path);
  const inner = { path, ellipsis: gkEllipsis ?? ctx.ellipsis, nowrap };
  for (const kid of el.kids) node.append(build(kid, copy, inner));
  if (el.kind === "popup") {
    node.append(build(el.arg, copy, inner));
    if (el.popupContent) {
      // Drawn over everything, as GPUI defers a popup: fixed, placed after mount.
      const box = document.createElement("div");
      Object.assign(box.style, { position: "fixed", left: "0", top: "0", zIndex: "1000", visibility: "hidden" });
      box.append(build(el.popupContent, copy, inner));
      node.append(box);
      copy.mounted.popups.push({ anchor: node, box });
    }
  }
  return node;
}

// gpui-base's v_virtual_list (api/gpui-kit.d.ts: `v_virtual_list(id, item_count,
// item_sizes, get_key, render)`): the list is its own vertical scroll area,
// as tall as its items, and builds only the items on screen, calling
// `render(range, cx)` as a render (no state, no notify). It paints no bar of
// its own; a Scrollbar of its id drives it. The rows are built again on
// scroll and on resize, without a render of the mod.
function virtualList(node, el, copy, ctx) {
  const { count, sizes, key, render } = el.arg;
  const n = Math.max(0, Math.floor(count));
  const uniform = typeof sizes === "number";
  if (!uniform && (!Array.isArray(sizes) || sizes.length !== n)) throw new Error("v_virtual_list: item_sizes is one number or one per item");
  const at = uniform ? null : sizes.reduce((acc, h) => (acc.push(acc.at(-1) + h), acc), [0]);
  const top = (i) => (uniform ? i * sizes : at[i]);
  const total = top(n);
  const first = (y) => {
    if (uniform) return Math.max(0, Math.min(n, Math.floor(y / Math.max(1, sizes))));
    let lo = 0, hi = n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid + 1] <= y) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const spacer = document.createElement("div");
  Object.assign(spacer.style, { position: "relative", width: "100%", height: `${total}px` });
  node.append(spacer);
  let drawn = "";
  const fill = () => {
    if (!node.isConnected) return;
    const y = node.scrollTop;
    const start = first(y);
    const end = Math.min(n, first(y + node.clientHeight) + 1);
    if (`${start}:${end}` === drawn) return;
    drawn = `${start}:${end}`;
    const items = within(copy, "render", () => render({ start, end }, copy.cx)) ?? [];
    const rows = [];
    items.forEach((item, k) => {
      const i = start + k;
      if (i >= end) return;
      const box = document.createElement("div");
      Object.assign(box.style, { position: "absolute", left: "0", right: "0", top: `${top(i)}px`, height: `${top(i + 1) - top(i)}px`, display: "flex" });
      if (item instanceof NativeElement) item.used = true;
      box.append(build(item, copy, { ...ctx, path: `${ctx.path}/${key(i)}` }));
      box.firstChild.style.flex ||= "1 1 0%";
      rows.push(box);
    });
    spacer.replaceChildren(...rows);
  };
  node.addEventListener("scroll", fill, { passive: true });
  const ro = new ResizeObserver(fill);
  ro.observe(node);
  copy.mounted.cleanup.push(() => ro.disconnect());
  copy.mounted.lists.push(fill);
}

// TextView.html's markup, built node by node (Trusted Types admits no HTML
// string): inline tags as they are, entities decoded, any other tag's text
// kept without the tag. GPUI's TextView renders a small HTML subset too.
const INLINE = new Set(["span", "b", "strong", "i", "em", "code", "u", "s", "small", "p", "div"]);
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
const decode = (t) => t.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (all, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? all);
function htmlNodes(html) {
  const top = document.createDocumentFragment();
  const stack = [top];
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)[^>]*?(\/?)>|([^<]+)|</gi)) {
    const parent = stack.at(-1);
    if (m[4] !== undefined || m[0] === "<") parent.append(decode(m[4] ?? "<"));
    else if (m[2].toLowerCase() === "br") parent.append(document.createElement("br"));
    else if (!INLINE.has(m[2].toLowerCase())) continue;
    else if (m[1]) { if (stack.length > 1) stack.pop(); }
    else if (!m[3]) { const n = document.createElement(m[2].toLowerCase()); parent.append(n); stack.push(n); }
  }
  return [...top.childNodes];
}

// The text frame of a shared clock, set again at each step.
function frames(node, { list, ms }) {
  const show = () => (node.textContent = list[Math.floor(performance.now() / ms) % list.length]);
  show();
  const id = setInterval(show, ms);
  return () => clearInterval(id);
}

// Turns at a steady clock shared by every spinner, so a re-render doesn't restart one.
function spinner(node, ms) {
  const anim = node.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
    { duration: ms, iterations: Infinity });
  anim.currentTime = (document.timeline.currentTime ?? 0) % ms;
  return () => anim.cancel();
}

// gpui-base's `Popup` (popup.rs, positioner.rs `Strategy::Corner`, `clamp`):
// its top-left corner on the trigger's bottom-left, no gap (`offset` 0), then
// moved back inside the window to keep 8 px (WINDOW_MARGIN) from each edge;
// it never flips above the trigger. Fixed boxes measure in the window's pixels
// and are placed in the zoomed layer's, so the place is corrected by what the
// box reports.
export function popupCorner(trigger, size, viewport, margin = 8) {
  const axis = (p, len, full) => {
    let v = p;
    const limit = Math.max(margin, full - margin);
    if (v + len > limit) v -= v + len - limit;
    if (v < margin) v = margin;
    return v;
  };
  return { x: axis(trigger.left, size.width, viewport.width), y: axis(trigger.bottom, size.height, viewport.height) };
}

function placePopup({ anchor, box }) {
  const a = anchor.getBoundingClientRect();
  const z = config.zoom;
  const r0 = box.getBoundingClientRect();
  const { x, y } = popupCorner(a, r0, { width: innerWidth, height: innerHeight });
  box.style.left = `${x / z}px`;
  box.style.top = `${y / z}px`;
  const r = box.getBoundingClientRect();
  box.style.left = `${(x + (x - r.left)) / z}px`;
  box.style.top = `${(y + (y - r.top)) / z}px`;
  box.style.visibility = "";
}

/** Before a render replaces the nodes: keep scroll offsets by element id path, drop listeners. */
export function beforeUnmount(copy) {
  for (const { node, path } of copy.mounted?.scroll ?? []) copy.state.set(`scroll:${path}`, [node.scrollLeft, node.scrollTop]);
  for (const input of copy.mounted?.inputs ?? []) input.detach();
  for (const f of copy.mounted?.cleanup ?? []) f();
  copy.observer?.disconnect();
}

/** After the nodes are in the page: focus, hover, scroll offsets, bars, sizes. */
export function afterMount(copy) {
  const m = copy.mounted;
  for (const { node, path } of m.scroll) {
    const [x, y] = copy.state.get(`scroll:${path}`) ?? [0, 0];
    node.scrollLeft = x;
    node.scrollTop = y;
  }
  for (const fill of m.lists) fill();
  for (const handle of m.focus) if (handle.wanted && document.activeElement !== handle.element) handle.focus();
  for (const { node, css } of m.hoverCss) if (node.matches(":hover")) applyState(node, css, true);
  for (const { node, set } of m.hover) set(null, node.matches(":hover"));
  for (const input of m.inputs) input.attached();
  for (const bar of m.bars) config.wireBar?.(bar.node, copy.container, bar.target, bar.axis);
  for (const p of m.popups) placePopup(p);
  for (const handle of copy.scrollHandles ?? []) handle.flush();
  if (m.observe.length) {
    copy.observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const o = m.observe.find((o) => o.node === entry.target);
        if (!o) continue;
        const width = Math.round(entry.borderBoxSize[0].inlineSize * 100) / 100;
        const height = Math.round(entry.borderBoxSize[0].blockSize * 100) / 100;
        const key = `size:${o.path}:${m.observe.indexOf(o)}`;
        const last = copy.state.get(key);
        if (last && last.width === width && last.height === height) continue;
        copy.state.set(key, { width, height });
        within(copy, "event", () => o.h.handler({ width, height }, copy.cx));
      }
    });
    for (const { node } of m.observe) copy.observer.observe(node);
  }
}

export { currentCopy };
