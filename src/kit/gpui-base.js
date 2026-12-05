// The "gpui-base" module the mods import, for the DOM: `h_flex`, `v_flex`,
// `Button`, `Scrollbar` (horizontal and vertical), `ScrollHandle`, `InputState`, `Input`, `TextareaState`, `Textarea`, `Popup`, `TextView`,
// `v_virtual_list`, and the read-only `EditorState` and `Editor` (src/kit/editor.js)
// (api/gpui-kit.d.ts at herdr-app a5b0c75000d0, `declare module "gpui-base"`).

import { config, element } from "./element.js";
import { currentCopy, currentPhase, within } from "./host.js";
import { EditorState, EditorView } from "./editor.js";

export { EditorState };

/** `Editor.new(state)`: the frame around an EditorState's code; style it like any element. */
export const Editor = { new: (state) => {
  if (!(state instanceof EditorView)) throw new Error("Editor.new(state): state is an EditorState");
  if (state.released) throw new Error("Editor.new(state): the state was released");
  return element("editor", state);
} };

/**
 * `v_virtual_list(id, item_count, item_sizes, get_key, render)`: a vertical
 * scroll area that builds only the items on screen (element.js virtualList).
 */
export function v_virtual_list(id, item_count, item_sizes, get_key, render) {
  if (typeof get_key !== "function" || typeof render !== "function") throw new Error("v_virtual_list(id, item_count, item_sizes, get_key, render)");
  return element("vlist", { count: item_count, sizes: item_sizes, key: get_key, render }).id(String(id)).overflow_y_scroll();
}

/** A row with its children centered on the cross axis (vendor/gpui-kit/crates/base/src/styled.rs:105). */
export const h_flex = () => element("div").flex().flex_row().items_center();

/** A column; children stretch across (no cross-axis alignment, styled.rs:113). */
export const v_flex = () => element("div").flex().flex_col();

/** `TextView.html(id, html)`: rich text from a small HTML subset (element.js htmlNodes); `.selectable(true)` to copy it. */
export const TextView = {
  html: (id, html) => element("textview", html).id(String(id)),
};

/** `Button.new(id)`: activation and focus, no styling of its own. */
export const Button = { new: (id) => element("button").id(String(id)) };

/**
 * `Scrollbar.horizontal(id)` and `Scrollbar.vertical(id)`: a bar for the
 * scroll area with the same id, filling the box it is put in. "hover" mode
 * shows it while the pointer is over the area's parent and the area
 * overflows; "always" keeps it while the area overflows. Dragged to scroll.
 */
export const Scrollbar = {
  horizontal(id) {
    return element("scrollbar", id);
  },
  vertical(id) {
    const bar = element("scrollbar", id);
    bar.barAxis = "y";
    return bar;
  },
};

// The bar is wired after mount, when the area it drives exists (element.js afterMount).
const wireBar = (bar, root, id, axis = "x") => {
  const area = root.querySelector(`[data-gk-id="${CSS.escape(id)}"]`);
  if (!area) return console.warn(`Scrollbar: no scroll area "${id}"`);
  const y = axis === "y";
  // The bar box fills its parent; only the thumb takes the pointer.
  bar.style.pointerEvents = "none";
  const thumb = document.createElement("div");
  Object.assign(thumb.style, { position: "absolute", borderRadius: "3px",
    transition: "opacity 120ms", pointerEvents: "auto" },
    y ? { right: "2px", width: "6px", background: "#80808066" } : { top: "2px", bottom: "2px", background: "#ffffff38" });
  bar.replaceChildren(thumb);
  const update = () => {
    const [size, view, pos, track] = y
      ? [area.scrollHeight, area.clientHeight, area.scrollTop, bar.clientHeight]
      : [area.scrollWidth, area.clientWidth, area.scrollLeft, bar.clientWidth];
    const over = size > view + 1;
    const len = Math.max(16, (track - 4) * (view / size));
    const at = 2 + (track - 4 - len) * (pos / Math.max(1, size - view));
    if (y) Object.assign(thumb.style, { height: `${len}px`, top: `${at}px` });
    else Object.assign(thumb.style, { width: `${len}px`, left: `${at}px` });
    bar.style.display = over ? "block" : "none";
  };
  const host = bar.parentElement;
  const always = bar.dataset.gkMode === "always";
  const show = (on) => (thumb.style.opacity = on || always ? "1" : "0");
  show(host.matches(":hover"));
  host.addEventListener("pointerenter", () => show(true));
  host.addEventListener("pointerleave", () => show(false));
  area.addEventListener("scroll", update);
  thumb.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    e.preventDefault();
    const [p0, s0] = y ? [e.clientY, area.scrollTop] : [e.clientX, area.scrollLeft];
    const move = (m) => {
      const d = (y ? m.clientY : m.clientX) - p0;
      const ratio = y ? area.scrollHeight / bar.clientHeight : area.scrollWidth / bar.clientWidth;
      if (y) area.scrollTop = s0 + d * ratio;
      else area.scrollLeft = s0 + d * ratio;
    };
    addEventListener("mousemove", move);
    addEventListener("mouseup", () => removeEventListener("mousemove", move), { once: true });
  });
  const ro = new ResizeObserver(update);
  ro.observe(area);
  for (const kid of area.children) ro.observe(kid);
  update();
};

config.wireBar = wireBar;

class Handle {
  constructor() {
    this.node = null;
    this.request = null;
  }
  attach(node) {
    this.node = node;
    const copy = currentCopy();
    if (copy) (copy.scrollHandles ??= new Set()).add(this);
  }
  /** Reveals the index-th direct child with the smallest scroll; consumed once, after layout. */
  scroll_to_item(index) {
    this.request = index;
    if (this.node?.isConnected) queueMicrotask(() => this.flush());
  }
  flush() {
    const i = this.request;
    const area = this.node;
    if (i === null || !area?.isConnected) return;
    this.request = null;
    const item = area.children[i];
    if (!item) return;
    const a = area.getBoundingClientRect();
    const r = item.getBoundingClientRect();
    if (r.left < a.left) area.scrollLeft -= a.left - r.left;
    else if (r.right > a.right) area.scrollLeft += r.right - a.right;
    if (r.top < a.top) area.scrollTop -= a.top - r.top;
    else if (r.bottom > a.bottom) area.scrollTop += r.bottom - a.bottom;
  }
  offset() { return { x: this.node?.scrollLeft ?? 0, y: this.node?.scrollTop ?? 0 }; }
  content_size() { return { width: this.node?.scrollWidth ?? 0, height: this.node?.scrollHeight ?? 0 }; }
  viewport_size() { return { width: this.node?.clientWidth ?? 0, height: this.node?.clientHeight ?? 0 }; }
  release() { this.node = null; return true; }
}

/** `ScrollHandle.new()`: a plain scroll area's position; attach with `track_scroll`. */
export const ScrollHandle = { new: () => new Handle() };

// ---- Input ----------------------------------------------------------------
//
// `InputState.new({placeholder, value})` is retained text state; `Input.new(state)`
// is the frame a render draws around it. The state keeps one <input> for its
// whole life: a render moves it into the new frame, so typing, the caret and
// the selection survive renders, as GPUI's retained InputState does. Events
// (`change`, `submit`, `focus`, `blur`) run as the copy that made the state,
// and none fire while a render moves the node.

let placeholderStyle = null;

class TextState {
  constructor(copy, options, multiline = false) {
    this.copy = copy;
    this.handlers = { change: [], submit: [], focus: [], blur: [], paste_other: [] };
    this.multiline = multiline;
    this.el = document.createElement(multiline ? "textarea" : "input");
    if (!multiline) this.el.type = "text";
    this.el.spellcheck = false;
    this.el.className = "gk-input";
    this.el.placeholder = options?.placeholder ?? "";
    this.el.value = options?.value ?? "";
    Object.assign(this.el.style, { all: "unset", flex: "1 1 0%", minWidth: "0", width: "100%", height: "100%",
      font: "inherit", color: "inherit", background: "transparent", caretColor: "currentColor" });
    this.moving = false;
    this.wanted = false;
    this.released = false;
    this.restore = null;
    const emit = (name, event) => {
      if (this.moving || this.released) return;
      for (const h of this.handlers[name]) within(this.copy, "event", () => h(event, this.copy.cx));
    };
    this.el.addEventListener("input", () => emit("change", {}));
    this.el.addEventListener("focus", () => emit("focus", {}));
    this.el.addEventListener("blur", () => emit("blur", {}));
    this.el.addEventListener("keydown", (e) => {
      // A textarea takes Enter as a new line; Ctrl+Enter submits it.
      if (e.key === "Enter" && !e.isComposing && (!this.multiline || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        emit("submit", { secondary: e.ctrlKey || e.metaKey, shift: e.shiftKey });
      }
    });
    this.el.addEventListener("paste", (e) => {
      if (!e.clipboardData?.types.includes("text/plain")) emit("paste_other", {});
    });
    if (!placeholderStyle && typeof document !== "undefined") {
      placeholderStyle = document.createElement("style");
      placeholderStyle.textContent = ".gk-input::placeholder { color: var(--gk-placeholder, currentColor); opacity: var(--gk-placeholder-opacity, 0.5); }";
      document.head.append(placeholderStyle);
    }
  }
  // The frame (element.js build) takes the node; detach/attached bracket a render.
  mount() {
    const tokens = config.tokens;
    if (tokens.muted_foreground) this.el.style.setProperty("--gk-placeholder", tokens.muted_foreground);
    if (tokens.muted_foreground) this.el.style.setProperty("--gk-placeholder-opacity", "1");
    return this.el;
  }
  detach() {
    this.moving = true;
    this.restore = document.activeElement === this.el ? [this.el.selectionStart, this.el.selectionEnd, this.el.selectionDirection] : null;
  }
  attached() {
    // A copy renders into its block before the block is in the page: focus once it is.
    if (!this.el.isConnected) {
      if (this.wanted || this.restore) setTimeout(() => this.el.isConnected && this.attached());
      queueMicrotask(() => (this.moving = false));
      return;
    }
    if (this.restore || this.wanted) {
      this.el.focus({ preventScroll: true });
      if (this.restore) this.el.setSelectionRange(...this.restore);
    }
    this.wanted = false;
    this.restore = null;
    // Focus events from the move are queued as tasks in some cases: let them pass first.
    queueMicrotask(() => (this.moving = false));
  }
  content() { return { text: this.el.value, tokens: [] }; }
  tokens() { return []; }
  set_selected_range(r) {
    const n = this.el.value.length;
    const [a, b] = [Math.max(0, Math.min(n, r?.start ?? 0)), Math.max(0, Math.min(n, r?.end ?? 0))];
    this.el.setSelectionRange(Math.min(a, b), Math.max(a, b), a > b ? "backward" : "forward");
  }
  selected_range() { return { start: this.el.selectionStart ?? 0, end: this.el.selectionEnd ?? 0 }; }
  replace(text) { this.el.setRangeText(String(text), this.el.selectionStart ?? 0, this.el.selectionEnd ?? 0, "end"); }
  value() { return this.el.value; }
  set_value(next) { this.el.value = typeof next === "string" ? next : String(next?.text ?? ""); }
  on(event, handler) {
    if (!(event in this.handlers)) throw new Error(`InputState.on: no event ${JSON.stringify(event)}`);
    this.handlers[event].push(handler);
    return true;
  }
  focus() {
    this.wanted = true;
    if (this.el.isConnected) {
      this.el.focus({ preventScroll: true });
      this.wanted = false;
    }
  }
  blur() { this.el.blur(); }
  set_masked(masked) { this.el.type = masked ? "password" : "text"; }
  set_loading() {}
  set_step() {}
  set_min() {}
  set_max() {}
  release() {
    this.released = true;
    this.el.remove();
    return true;
  }
}

/** `InputState.new(options)`: in `init` or a handler, never in `render` (a live host call). */
export const InputState = {
  new(options) {
    const copy = currentCopy();
    if (!copy) throw new Error("InputState.new needs a mod copy: call it in init or a handler");
    if (currentPhase() === "render") throw new Error("InputState.new in render: create it in init");
    return new TextState(copy, options);
  },
};

/** `Input.new(state)`: the frame around the state's text; style it like any element. */
export const Input = { new: (state) => {
  if (!(state instanceof TextState)) throw new Error("Input.new(state): state is an InputState");
  return element("input", state);
} };

/**
 * `TextareaState.new(options)` and `Textarea.new(state)`: InputState's
 * retained text, many lines: a <textarea> whose Enter is a new line and
 * whose Ctrl+Enter is `submit`.
 */
export const TextareaState = {
  new(options) {
    const copy = currentCopy();
    if (!copy) throw new Error("TextareaState.new needs a mod copy: call it in init or a handler");
    if (currentPhase() === "render") throw new Error("TextareaState.new in render: create it in init");
    const state = new TextState(copy, options, true);
    Object.assign(state.el.style, { whiteSpace: "pre", overflow: "auto", resize: "none", display: "block" });
    return state;
  },
};

export const Textarea = { new: (state) => {
  if (!(state instanceof TextState) || !state.multiline) throw new Error("Textarea.new(state): state is a TextareaState");
  return element("input", state);
} };

/**
 * `Popup.new(id, trigger)`: the trigger, and under it whatever its `content`
 * slot holds, drawn over everything (element.js placePopup); a popup is
 * opened with `.when(open, el => el.content(...))`.
 */
export const Popup = {
  new(id, trigger) {
    const popup = element("popup", trigger).id(String(id));
    trigger.used = true;
    return popup;
  },
};

// `globalThis.window.viewport_size()` (herdr-shell's window global): the window's size in pixels.
if (typeof window !== "undefined" && !window.viewport_size) {
  window.viewport_size = () => {
    const copy = currentCopy();
    if (copy) copy.readsViewport = true;
    return { width: innerWidth, height: innerHeight };
  };
}
