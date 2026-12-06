// gpui-base's `EditorState` and `Editor` for the DOM, read-only: the code
// viewer herdr-app's `files` mod opens (`EditorState.new({ language,
// readonly: true, value, syntax })`, `Editor.new(state).font_family(…)
// .text_size(…)`; api/gpui-kit.d.ts at herdr-app a5b0c75000d0). As GPUI's
// Editor draws it (vendor/gpui-kit/crates/base/src/input/base/element.rs):
// line numbers right-aligned in a gutter in the muted color, the cursor's
// line number in the foreground, a 6 px gap after them (LINE_NUMBER_RIGHT_MARGIN)
// and room for the fold marks (FOLD_ICON_HITBOX_WIDTH, 18 px); lines a
// golden ratio of the font size high; no soft wrap, so long lines scroll
// sideways; the text colored by semantic names (src/kit/syntax.js). The text
// can be selected and copied, as herdr-app's read-only state allows; Ctrl+A
// selects it all.
//
// What differs: only read-only states (a state that is not read-only throws,
// so a mod that edits fails loudly); no folding (the gutter keeps the fold
// marks' room, without the marks); no find. Only the rows on screen are in
// the page, so a drag selection covers what was drawn, and Ctrl+A with Copy
// copies the whole text.

import { config } from "./element.js";
import { currentCopy, currentPhase, within } from "./host.js";
import { highlight, language, styleOf, whenReady } from "./syntax.js";

const GUTTER_GAP = 6; // element.rs LINE_NUMBER_RIGHT_MARGIN
const FOLD = 18; // element.rs FOLD_ICON_HITBOX_WIDTH
const PAD = 8; // the input frame's own left padding before the numbers
const OVERSCAN = 4;

const expandTabs = (s, n) => s.replace(/[^\t\n]*\t/g, (m) => m.slice(0, -1).padEnd((m.length - 1) - ((m.length - 1) % n) + n));

export class EditorView {
  constructor(copy, options) {
    if (options?.readonly !== true) throw new Error("EditorState: this DOM kit has the read-only viewer only (readonly: true)");
    this.copy = copy;
    this.handlers = { change: [], submit: [], focus: [], blur: [], paste_other: [] };
    this.options = options ?? {};
    this.tab = Math.max(1, Math.min(16, Math.round(options?.tab_size ?? 2)));
    this.lineNumbers = options?.line_numbers !== false;
    this.folding = options?.folding !== false;
    this.released = false;
    this.cursor = 0; // the cursor's line
    this.all = false; // Ctrl+A: the whole text is selected
    this.el = document.createElement("div");
    this.el.className = "gk-editor";
    this.el.tabIndex = 0;
    Object.assign(this.el.style, { position: "relative", flex: "1 1 0%", minWidth: "0", minHeight: "0", width: "100%", height: "100%",
      overflow: "hidden", outline: "none", fontFamily: "inherit", fontSize: "inherit", color: "inherit", cursor: "text" });
    this.scroller = document.createElement("div");
    Object.assign(this.scroller.style, { position: "absolute", inset: "0", overflow: "auto", scrollbarWidth: "thin" });
    this.sizer = document.createElement("div");
    Object.assign(this.sizer.style, { position: "relative", display: "flex", minWidth: "100%" });
    this.gutter = document.createElement("div");
    Object.assign(this.gutter.style, { position: "sticky", left: "0", flex: "none", zIndex: "1", userSelect: "none", textAlign: "right" });
    this.body = document.createElement("div");
    Object.assign(this.body.style, { position: "relative", flex: "1 0 auto", whiteSpace: "pre", tabSize: String(this.tab) });
    this.sizer.append(this.gutter, this.body);
    this.scroller.append(this.sizer);
    this.el.append(this.scroller);
    this.scroller.addEventListener("scroll", () => this.fill());
    new ResizeObserver(() => this.fill(true)).observe(this.el);
    const emit = (name) => {
      if (this.released || !this.copy) return;
      for (const h of this.handlers[name]) within(this.copy, "event", () => h({}, this.copy.cx));
    };
    this.el.addEventListener("focus", () => emit("focus"));
    this.el.addEventListener("blur", () => emit("blur"));
    this.el.addEventListener("mousedown", (e) => {
      this.all = false;
      const row = e.target.closest?.("[data-gk-line]");
      if (row) {
        this.cursor = Number(row.dataset.gkLine);
        this.fill(true);
      }
    });
    this.el.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        this.all = true;
        const range = document.createRange();
        range.selectNodeContents(this.body);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    });
    this.el.addEventListener("copy", (e) => {
      if (!this.all) return;
      e.preventDefault();
      e.clipboardData?.setData("text/plain", this.text);
    });
    this.set_value(options?.value ?? "");
    // syntect's module loads once per page: until then the text is plain, then drawn again.
    whenReady(() => {
      if (this.released) return;
      this.tokens = highlight(this.text, language(this.options.language));
      this.fill(true);
    });
  }

  /** The frame (element.js build) takes the node; detach and attached bracket a render, keeping the scroll. */
  mount() {
    return this.el;
  }
  detach() {
    this.saved = [this.scroller.scrollLeft, this.scroller.scrollTop, document.activeElement === this.el];
  }
  attached() {
    if (!this.el.isConnected) return void setTimeout(() => this.el.isConnected && this.attached());
    if (this.saved) {
      [this.scroller.scrollLeft, this.scroller.scrollTop] = this.saved;
      if (this.saved[2]) this.el.focus({ preventScroll: true });
      this.saved = null;
    }
    this.fill(true);
  }

  // The rows on screen, at the font's line height; the gutter as wide as the most digits.
  fill(force = false) {
    if (this.released || !this.el.isConnected) return;
    const style = getComputedStyle(this.el);
    const size = parseFloat(style.fontSize) || 14;
    const lh = Math.round(size * 1.618);
    const n = this.lines.length;
    const top = this.scroller.scrollTop;
    const view = this.scroller.clientHeight || 0;
    const start = Math.max(0, Math.floor(top / lh) - OVERSCAN);
    const end = Math.min(n, Math.ceil((top + view) / lh) + OVERSCAN);
    const key = `${start}:${end}:${lh}:${this.cursor}:${style.fontFamily}`;
    if (!force && key === this.drawn) return;
    this.drawn = key;
    const digits = this.lineNumbers ? String(n).length : 0;
    const gutterWidth = this.lineNumbers ? `calc(${PAD}px + ${digits}ch + ${GUTTER_GAP + (this.folding ? FOLD : 0)}px)` : `${PAD}px`;
    this.gutter.style.width = gutterWidth;
    this.gutter.style.background = config.tokens.background ?? "transparent";
    this.sizer.style.height = `${n * lh}px`;
    this.body.style.width = `calc(${this.longest}ch + 16px)`;
    const muted = config.tokens.muted ?? config.tokens.muted_foreground ?? "inherit";
    const numbers = [];
    const rows = [];
    for (let i = start; i < end; i++) {
      if (this.lineNumbers) {
        const num = document.createElement("div");
        Object.assign(num.style, { position: "absolute", top: `${i * lh}px`, height: `${lh}px`, lineHeight: `${lh}px`,
          left: `${PAD}px`, width: `${digits}ch`, color: i === this.cursor ? "inherit" : muted });
        num.textContent = String(i + 1);
        numbers.push(num);
      }
      const row = document.createElement("div");
      row.dataset.gkLine = String(i);
      Object.assign(row.style, { position: "absolute", top: `${i * lh}px`, left: "0", right: "0", height: `${lh}px`, lineHeight: `${lh}px` });
      row.append(...this.spans(i));
      rows.push(row);
    }
    this.gutter.replaceChildren(...numbers);
    this.body.replaceChildren(...rows);
    if (this.all) {
      const range = document.createRange();
      range.selectNodeContents(this.body);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }
  }

  spans(i) {
    const line = this.lines[i];
    const toks = this.tokens[i] ?? [];
    const out = [];
    let at = 0;
    const plain = (a, b) => b > a && out.push(document.createTextNode(line.slice(a, b)));
    for (const [a, b, name] of toks) {
      if (a < at) continue;
      plain(at, a);
      const css = styleOf(name, this.options.syntax);
      if (css) {
        const s = document.createElement("span");
        Object.assign(s.style, css);
        s.textContent = line.slice(a, b);
        out.push(s);
      } else plain(a, b);
      at = b;
    }
    plain(at, line.length);
    if (!out.length) out.push(document.createTextNode("​"));
    return out;
  }

  value() { return this.text; }
  set_value(value) {
    this.text = String(value ?? "");
    this.lines = this.text.split("\n");
    this.tokens = highlight(this.text, language(this.options.language));
    this.longest = this.lines.reduce((m, l) => Math.max(m, expandTabs(l, this.tab).length), 0);
    this.cursor = Math.min(this.cursor, this.lines.length - 1);
    this.fill(true);
  }
  /** The whole text after Ctrl+A; otherwise the cursor's line start (a drag selection is the page's own). */
  selected_range() {
    if (this.all) return { start: 0, end: this.text.length };
    const at = this.lines.slice(0, this.cursor).reduce((n, l) => n + l.length + 1, 0);
    return { start: at, end: at };
  }
  set_selected_range(_r) { this.all = false; }
  replace(_text) { throw new Error("EditorState.replace: the DOM Editor is read-only"); }
  on(event, handler) {
    if (!(event in this.handlers)) throw new Error(`EditorState.on: no event ${JSON.stringify(event)}`);
    this.handlers[event].push(handler);
    return true;
  }
  set_tab_size(n) { this.tab = Math.max(1, Math.min(16, Math.round(n))); this.body.style.tabSize = String(this.tab); this.set_value(this.text); }
  set_soft_wrap(wrap) { if (wrap) throw new Error("EditorState.set_soft_wrap: the DOM Editor does not wrap"); }
  focus() { this.el.focus({ preventScroll: true }); }
  blur() { this.el.blur(); }
  release() {
    this.released = true;
    this.el.remove();
    return true;
  }
}

/** `EditorState.new(options)`: in `init`, a handler or a task, never in `render`. */
export const EditorState = {
  new(options) {
    // After an await in a task no copy is current (files makes its state there): its events then go nowhere.
    if (currentPhase() === "render") throw new Error("EditorState.new in render: create it in init or a task");
    return new EditorView(currentCopy(), options);
  },
};
