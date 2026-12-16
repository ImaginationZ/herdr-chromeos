// The window, drawn in the DOM: herdr-app src/window.rs at a5b0c75000d0
// (`render_node`, `render_block`, `frame_pane`, `separator`, `sized`,
// `apply_look`, `drag_to`, `resize_pane`, `go`, `render_overlays`,
// `open_menu`), over the herdr module's AppWindow (src/herdr/window.ts),
// which keeps the model. What it draws:
// - the shown layout (the layout with this screen's clicks, and its option
//   sets, src/workspace/options.ts): rows, columns and stacks of blocks,
//   each sized as `sized()` sizes it, with separators and draggable dividers;
// - mod blocks: the mod's copy (src/kit), one per slot, kept while shown;
// - the `tab: "active"` block: the active tab's panes, framed as the
//   layout's `pane` style says, with a header slot per pane (`<pane>#frame`,
//   sheet-pane in main.json), or "No space open";
// - each pane's terminal (src/workspace/terminal.ts);
// - overlays: dialogs over a scrim, popups at the pointer, toasts at the
//   bottom right, layouts (terminal.peek);
// - the keyboard: keys.json (src/workspace/bindings.ts) in the focused
//   element's key contexts, and the keyboard handed to the focused pane.
// It also runs the commands that need the drawn window (AppWindow's
// `drawn` hook) and delivers `<mod>.<command>` to shown copies.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

// deno-lint-ignore-file no-explicit-any
import { config } from "../kit/element.js";
import { mountCopy } from "../kit/host.js";
import * as L from "../herdr/layout.ts";
import type { Node } from "../herdr/layout.ts";
import type { AppWindow } from "../herdr/window.ts";
import { eventKeystroke, label, parseBindings, parseKeystroke, resolve, type Binding, type KeyContext } from "./bindings.ts";
import * as G from "./geometry.ts";
import { projectOptions } from "./options.ts";
import { fontFamily, IDLE_DETACH_MS, TerminalPane, type Attacher, type TerminalLook } from "./terminal.ts";

type Json = any;

export interface HerdrModule {
  layout(): Json;
  layoutOptions(): Record<string, unknown>;
  theme(): Record<string, string>;
  settings(): Json;
  keys(): Json;
  closeOverlay(id: string): null;
  deliverCommand(copy: object, command: string): boolean;
  forgetCopy(copy: object): boolean;
}

export interface WorkspaceOptions {
  root: HTMLElement;
  app: AppWindow;
  herdr: HerdrModule;
  /** The connection to the core the panes' terminals attach through. */
  connection: Attacher;
  /** The mods' default exports, loaded before the window draws. */
  views: Record<string, any>;
  modJson(name: string): Json | null;
  /** keys.json's text. */
  keysText(): string;
  /** How long an unshown pane's terminal stays attached (IDLE_DETACH_MS; shorter in a test build). */
  idleDetachMs?: number;
}

interface Copy {
  name: string;
  propsText: string;
  host: HTMLElement;
  copy: any;
}

interface OverlayView {
  id: string;
  spec: Json;
  kind: "dialog" | "popup" | "toast" | "window";
  layer: HTMLElement;
  body: HTMLElement;
  slot: string | null;
  layout: Node | null;
  modal: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  focusBefore: Element | null;
  at?: { x: number; y: number };
  /** A popup snaps back inside the window whenever its size changes, as GPUI places it each frame. */
  sized?: ResizeObserver;
  place?: () => void;
}

const HANDLE = 6;
const ROOT_TEXT = { fontSize: "16px", lineHeight: "1.618" };

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

function div(): HTMLElement {
  return document.createElement("div");
}

/** Sets the children only when they differ: a moved node loses its scroll offsets and focus. */
function setChildren(el: HTMLElement, kids: Node[] | HTMLElement[]): void {
  const want = kids as HTMLElement[];
  const have = el.children;
  if (have.length === want.length && want.every((k, i) => have[i] === k)) return;
  el.replaceChildren(...want);
}

/** An overlay's blocks get ids of their own, and its mods learn the overlay (window.rs `overlay_layout`). */
function overlayLayout(n: Json, overlay: string): Node {
  let seq = 0;
  const walk = (n: Json) => {
    seq++;
    n.id = n.id ? `ov${overlay}/${n.id}` : `ov${overlay}/${seq}`;
    if (n.type === "block" && isObject(n.content) && typeof n.content.mod === "string") {
      n.content.props = { ...(isObject(n.content.props) ? n.content.props : {}), overlay };
    }
    for (const c of n.children ?? []) walk(c);
  };
  const copy = structuredClone(n);
  walk(copy);
  return copy;
}

export class Workspace {
  readonly o: WorkspaceOptions;
  readonly app: AppWindow;
  readonly copies = new Map<string, Copy>();
  readonly terminals = new Map<string, TerminalPane>();
  readonly overlays = new Map<string, OverlayView>();
  /** Panes focused before, most recent last (window.rs `pane_history`). */
  readonly paneHistory: string[] = [];
  /** Every node element drawn this frame, by node id (window.rs `bounds`). */
  readonly nodes = new Map<string, HTMLElement>();
  readonly frameLayer = div();
  readonly overlayLayer = div();
  readonly toastStack = div();
  private els = new Map<string, HTMLElement>();
  private used = new Set<string>();
  private bindings: Binding[] = [];
  private keysSeen: string | null = null;
  private pointer = { x: 0, y: 0 };
  private drag: { container: string; index: number; axis: "row" | "column" } | null = null;
  private hoveredDivider: string | null = null;
  private focusedPane: string | null = null;
  private scheduled = false;
  private theme: Record<string, string> = {};
  private shown: Node | null = null;
  problems: string[] = [];
  /** How long an unshown pane's terminal stays attached (deviation 15); a test may change it. */
  idleDetachMs: number;

  constructor(o: WorkspaceOptions) {
    this.o = o;
    this.idleDetachMs = o.idleDetachMs ?? IDLE_DETACH_MS;
    this.app = o.app;
    Object.assign(o.root.style, { position: "absolute", inset: "0", overflow: "hidden", ...ROOT_TEXT });
    Object.assign(this.frameLayer.style, { position: "absolute", inset: "0", display: "flex" });
    Object.assign(this.overlayLayer.style, { position: "absolute", inset: "0", pointerEvents: "none" });
    Object.assign(this.toastStack.style, { position: "absolute", right: "16px", bottom: "16px", display: "flex", flexDirection: "column-reverse", alignItems: "flex-end", gap: "8px", pointerEvents: "none", maxHeight: "calc(100% - 32px)" });
    this.frameLayer.dataset.herdr = "frame";
    o.root.append(this.frameLayer, this.overlayLayer, this.toastStack);
    // A popup opens at the last press, as herdr-app's `pointer` (set by its
    // `capture_any_mouse_down` only): one opened from the keyboard opens there too.
    addEventListener("mousedown", (e) => (this.pointer = { x: e.clientX, y: e.clientY }), true);
    addEventListener("mousemove", (e) => {
      if (this.drag && e.buttons & 1) this.dragTo(e.clientX, e.clientY);
    });
    addEventListener("mouseup", () => this.finishDrag());
    addEventListener("keydown", (e) => this.onKey(e), true);
    addEventListener("resize", () => this.schedule());
  }

  // ---- the core's connection -------------------------------------------------------

  #holding = false;

  /** The core's connection came back (window.rs `reconnected`): every pane's terminal attaches again. */
  reconnected(): void {
    for (const t of this.terminals.values()) t.reattach();
    this.schedule();
  }

  /**
   * The core lists `address` as running (window.rs `tend_terminals`): its
   * views that lost their stream, or whose attach failed while the core or
   * the machine's line was down, attach again (terminal.rs `reattach_if_needed`).
   */
  terminalRunning(address: string): void {
    for (const t of this.terminals.values()) if (t.address === address) t.reattachIfNeeded();
  }

  /** Holds typing while the connection is checked (wake, a network change), or lets it go. */
  hold(on: boolean): void {
    this.#holding = on;
    for (const t of this.terminals.values()) t.hold(on);
  }

  // ---- what to draw ----------------------------------------------------------

  /** The shown layout: the layout with this screen's clicks, its option sets applied. */
  shownChrome(): Node {
    const chrome = this.app.chrome;
    return projectOptions(chrome, this.app.layoutOptions()) ?? chrome;
  }

  color(name: unknown): string | null {
    if (typeof name !== "string") return null;
    return this.theme[name] ?? (/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(name) ? name : null);
  }

  /** The layout's `pane` style: the `tab: "active"` block's (window.rs `pane_style`). */
  paneStyle(root: Node): G.PaneFrame | null {
    const ctx = L.visibleBlocks(root).find((n) => isObject(n.content) && n.content.tab === "active");
    return (ctx?.content as Json)?.pane ?? null;
  }

  terminalLook(): TerminalLook {
    const t = this.theme;
    const s = this.o.herdr.settings() ?? {};
    return {
      foreground: t.terminal_foreground ?? t.foreground ?? "#eeeeef",
      background: t.background ?? "#000000",
      cursor: t.cursor ?? t.foreground ?? "#ffffff",
      selection: t.selection ?? "#444444",
      raised: t.raised,
      palette: Array.from({ length: 16 }, (_, i) => t[`ansi${i}`] ?? "#888888"),
      fontFamily: s.font_family ?? "JetBrains Mono",
      fontSize: s.font_size ?? 14,
      lineHeight: s.terminal_line_height ?? 1,
      padding: Array.isArray(s.terminal_padding) ? s.terminal_padding : [10, 6],
      zoom: this.zoom,
      copyOnSelect: s.copy_on_select !== false,
      scrollbars: s.pane_scrollbars !== false,
      scrollSpeed: typeof s.terminal_scroll_speed === "number" ? Math.min(Math.max(s.terminal_scroll_speed, 0.1), 5) : 1,
      ui: {
        foreground: t.foreground ?? "#eeeeef", muted: t.muted ?? "#888888", popover: t.popover ?? "#222222", border: t.border ?? "#444444",
        input: t.input ?? "#ffffff24", hover: t.hover ?? "#ffffff0e", accent: t.accent ?? "#4d8fe0",
      },
    };
  }

  /**
   * settings.zoom (window.rs `set_zoom`): the frame, overlay and toast layers
   * are drawn that much larger with CSS `zoom`, so a mod's pixels and rems
   * stay its own; a terminal undoes it (TerminalLook.zoom), and pointer
   * positions are divided by it where they meet the layers' pixels.
   */
  zoom = 1;
  private setZoom(z: number): void {
    if (z === this.zoom && this.frameLayer.style.zoom !== "") return;
    this.zoom = z;
    config.zoom = z;
    for (const layer of [this.frameLayer, this.overlayLayer, this.toastStack]) layer.style.zoom = z === 1 ? "" : String(z);
  }

  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      this.render();
    });
  }

  // ---- render ------------------------------------------------------------------

  render(): void {
    this.theme = this.o.herdr.theme() ?? {};
    config.tokens = { ...this.theme };
    const s = this.o.herdr.settings() ?? {};
    this.setZoom(typeof s.zoom === "number" && s.zoom > 0 ? s.zoom : 1);
    const keys = this.o.keysText();
    if (keys !== this.keysSeen) {
      this.keysSeen = keys;
      const parsed = parseBindings(keys);
      this.bindings = parsed.bindings;
      this.problems = parsed.problems;
    }
    const root = this.shownChrome();
    this.shown = root;
    Object.assign(this.o.root.style, {
      background: this.color((root as Json).background ?? "background") ?? "",
      color: this.theme.foreground ?? "",
      fontFamily: `${fontFamily(s.ui_font_family ?? "Geist")}, sans-serif`,
    });
    this.used = new Set();
    this.nodes.clear();
    const focused = this.focusedSet();
    const el = this.renderNode(root, "c:", focused, null);
    setChildren(this.frameLayer, [el]);
    for (const o of this.overlays.values()) this.renderOverlay(o);
    this.sweep();
    this.handKeyboard();
  }

  /** The focused pane and its ancestors: what `focus` styles apply to. */
  private focusedSet(): Set<string> {
    const tab = this.app.model.activeTab();
    const p = tab?.focusedPane();
    return new Set(tab && p ? (L.pathTo(tab.root, p) ?? []) : []);
  }

  private el(key: string, make: () => HTMLElement = div): HTMLElement {
    this.used.add(key);
    let e = this.els.get(key);
    if (!e) this.els.set(key, (e = make()));
    return e;
  }

  /** Drops what this frame did not draw: elements, copies, terminals. */
  private sweep(): void {
    for (const k of [...this.els.keys()]) if (!this.used.has(k)) this.els.delete(k);
    for (const [slot, c] of [...this.copies]) {
      if (this.used.has(`copy:${slot}`)) continue;
      this.o.herdr.forgetCopy(c.copy);
      c.copy.close();
      this.copies.delete(slot);
    }
    // A pane's terminal is kept while its pane is in any tab, as herdr-app's sync() keeps them;
    // one not drawn lets go of its stream after a while (TerminalPane.setShown, deviation 15).
    const wanted = new Set<string>();
    for (const tab of this.app.model.tabs()) for (const n of L.visibleBlocks(tab.root)) if (L.isPane(n)) {
      const a = this.address(n.id);
      if (a) wanted.add(a);
    }
    for (const [key, t] of [...this.terminals]) {
      const overlay = key.startsWith("ov");
      if ((overlay && this.used.has(`term:${key}`)) || (!overlay && wanted.has(key))) {
        t.setShown(this.used.has(`term:${key}`));
        continue;
      }
      t.close();
      this.terminals.delete(key);
    }
  }

  /** The terminal a pane shows: its own, or one terminal.show put there. */
  address(pane: string): string | null {
    return this.app.swapped.get(pane) ?? this.app.model.addressOf(pane);
  }

  private renderNode(n: Node, prefix: string, focused: Set<string>, frame: G.TabFrame | null): HTMLElement {
    const el = this.el(`${prefix}${n.id}`);
    this.nodes.set(n.id, el);
    el.dataset.node = n.id;
    el.style.cssText = "";
    Object.assign(el.style, { position: "relative", overflow: "hidden", width: "100%", height: "100%", display: "flex", boxSizing: "border-box", minWidth: "0", minHeight: "0" });
    this.applyLook(el, n, focused.has(n.id));
    const kids: HTMLElement[] = [];
    if (n.type === "block") {
      const inner = this.renderBlock(n, prefix, focused);
      if (L.isPane(n) && frame) kids.push(this.framePane(n, prefix, frame, focused.has(n.id), inner));
      else kids.push(inner);
    } else if (n.type === "row" || n.type === "column") {
      const row = n.type === "row";
      el.style.flexDirection = row ? "row" : "column";
      const shown = L.children(n).filter((c) => !c.hidden);
      const gap = G.gap(n, frame?.style ?? null);
      const total = Math.max(shown.reduce((s, c) => s + G.weight(c), 0), Number.EPSILON);
      shown.forEach((child, i) => {
        if (i > 0) kids.push(this.separator(n, prefix, row, gap, i - 1));
        const slot = this.el(`${prefix}${n.id}/slot:${child.id}`);
        slot.style.cssText = "";
        Object.assign(slot.style, { position: "relative", display: "flex", minWidth: "0", minHeight: "0", boxSizing: "border-box" });
        this.sized(slot, child, row, total);
        setChildren(slot, [this.renderNode(child, prefix, focused, frame)]);
        kids.push(slot);
      });
    } else if (n.type === "stack") {
      el.style.flexDirection = "column";
      const shown = L.children(n).filter((c) => !c.hidden);
      const active = shown.find((c) => c.id === n.active) ?? shown[0];
      const body = this.el(`${prefix}${n.id}/body`);
      body.style.cssText = "flex: 1 1 0%; min-height: 0; display: flex; position: relative;";
      setChildren(body, active ? [this.renderNode(active, prefix, focused, frame)] : []);
      const h = n.header as G.Header | undefined;
      if (h) {
        const head = this.el(`${prefix}${n.id}/head`);
        head.style.cssText = `flex: none; height: ${G.headerHeight(h)}px; width: 100%; display: flex;`;
        const content = h.content;
        setChildren(head, typeof content === "object" && content?.mod ? [this.slot(`${n.id}#header`, content.mod, content.props ?? null)] : []);
        kids.push(...(G.headerBottom(h) ? [body, head] : [head, body]));
      } else kids.push(body);
    }
    setChildren(el, kids);
    return el;
  }

  /** `sized()`: a fixed size, or a share of what fixed siblings leave; min and max. */
  private sized(slot: HTMLElement, n: Node, row: boolean, total: number): void {
    const s = slot.style;
    if (n.size && typeof n.size.px === "number") {
      s.flex = "none";
      if (row) [s.width, s.height] = [`${n.size.px}px`, "100%"];
      else [s.height, s.width] = [`${n.size.px}px`, "100%"];
    } else {
      s.flexGrow = String(G.weight(n) / total);
      s.flexShrink = "1";
      s.flexBasis = "0%";
      if (row) s.height = "100%";
      else s.width = "100%";
    }
    if (typeof n.min === "number") (row ? (s.minWidth = `${n.min}px`) : (s.minHeight = `${n.min}px`));
    if (typeof n.max === "number") (row ? (s.maxWidth = `${n.max}px`) : (s.maxHeight = `${n.max}px`));
  }

  /** `apply_look`: background, border, radius, padding, shadow, and `corners`. */
  private applyLook(el: HTMLElement, n: Node, focused: boolean): void {
    const s = el.style;
    const focus = focused ? (n.focus as Json) : null;
    const bg = focus?.background ?? (n as Json).background;
    if (typeof bg === "string") s.background = this.color(bg) ?? "";
    else if (isObject(bg) && Array.isArray(bg.gradient)) s.background = `linear-gradient(${(bg.angle ?? 180)}deg, ${this.color(bg.gradient[0])}, ${this.color(bg.gradient[1])})`;
    const line = G.nodeBorder(n, focused);
    if (line) Object.assign(s, { border: `${line.width}px solid ${this.color(line.color) ?? "transparent"}` });
    if (typeof n.radius === "number") s.borderRadius = `${n.radius}px`;
    const corners = (n as Json).corners;
    if (isObject(corners) && Array.isArray(corners.radii)) s.borderRadius = corners.radii.map((r: number) => `${r}px`).join(" ");
    if (n.padding !== undefined) {
      const [y, x] = G.padding(n);
      s.padding = `${y}px ${x}px`;
    }
    const shadow = { sm: "0 1px 2px #0000000d", md: "0 4px 6px -1px #0000001a, 0 2px 4px -2px #0000001a", lg: "0 10px 15px -3px #0000001a, 0 4px 6px -4px #0000001a" }[(n as Json).shadow as string];
    if (shadow) s.boxShadow = shadow;
  }

  private separator(n: Node, prefix: string, row: boolean, gap: number, index: number): HTMLElement {
    const key = `${prefix}${n.id}/sep:${index}`;
    const sep = this.el(key);
    const width = G.separatorWidth(n, gap);
    sep.style.cssText = `flex: none; position: relative; display: flex; align-items: center; justify-content: center; ${row ? `width: ${width}px; height: 100%;` : `height: ${width}px; width: 100%;`}`;
    const kids: HTMLElement[] = [];
    const resizable = G.resizableDivider(n, index) !== null;
    const d = n.divider as Json;
    if (d) {
      const dragging = resizable && this.drag?.container === n.id && this.drag.index === index;
      const hovered = resizable && !this.drag && this.hoveredDivider === key;
      const color = (dragging && d.active) || ((hovered || dragging) && d.hover) || d.color;
      const lineEl = this.el(`${key}/line`);
      lineEl.style.cssText = `background: ${this.color(color) ?? "transparent"}; ${row ? `width: ${d.width}px; height: 100%;` : `height: ${d.width}px; width: 100%;`}`;
      kids.push(lineEl);
    }
    if (resizable) {
      const handle = this.el(`${key}/handle`, () => {
        const h = div();
        h.addEventListener("mousedown", (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          const [c, i, axis] = [h.dataset.container!, Number(h.dataset.index), h.dataset.axis as "row" | "column"];
          const space = this.app.model.spaceOf(c);
          if (space && this.app.requireDocument(space.machine)) return;
          this.drag = { container: c, index: i, axis };
          this.schedule();
        });
        h.addEventListener("pointerenter", () => ((this.hoveredDivider = h.dataset.key!), this.schedule()));
        h.addEventListener("pointerleave", () => (this.hoveredDivider === h.dataset.key && (this.hoveredDivider = null), this.schedule()));
        return h;
      });
      Object.assign(handle.dataset, { container: n.id, index: String(index), axis: row ? "row" : "column", key, divider: `${n.id}:${index}` });
      const hit = Math.max(HANDLE, width);
      handle.style.cssText = `position: absolute; z-index: 5; ${row ? `top: 0; bottom: 0; left: ${(width - hit) / 2}px; width: ${hit}px; cursor: col-resize;` : `left: 0; right: 0; top: ${(width - hit) / 2}px; height: ${hit}px; cursor: row-resize;`}`;
      kids.push(handle);
    }
    setChildren(sep, kids);
    return sep;
  }

  private renderBlock(n: Node, prefix: string, focused: Set<string>): HTMLElement {
    const content = (n.content ?? {}) as Json;
    if (typeof content.terminal === "string") {
      const holder = this.el(`${prefix}${n.id}/term`);
      holder.style.cssText = "width: 100%; height: 100%; position: relative;";
      const overlay = prefix.startsWith("o:");
      const address = overlay ? content.terminal : (this.address(n.id) ?? content.terminal);
      const key = overlay ? `ov${prefix}${address}` : address;
      const t = this.terminal(key, address, overlay ? null : n.id);
      setChildren(holder, [t.element, t.overlay, t.notice]);
      return holder;
    }
    if (typeof content.mod === "string") return this.slot(prefix.startsWith("o:") ? n.id : n.id, content.mod, content.props ?? null);
    if (content.tab === "active") return this.renderContext(n, prefix, focused);
    const empty = this.el(`${prefix}${n.id}/empty`);
    empty.style.cssText = "width: 100%; height: 100%;";
    return empty;
  }

  /** The `tab: "active"` block: the shown tab, or "No space open" (window.rs `render_block`, Context). */
  private renderContext(n: Node, prefix: string, focused: Set<string>): HTMLElement {
    const tab = this.app.model.activeTab();
    const style = (n.content as Json).pane as G.PaneFrame | undefined;
    if (tab) {
      const shown = tab.shown();
      const frame = style ? G.TabFrame.of(style, L.visibleBlocks(tab.root).filter((b) => L.isPane(b)).length, shown) : null;
      return this.renderNode(shown, `t:${tab.id}:`, focused, frame);
    }
    const box = this.el(`${prefix}${n.id}/none`);
    const radius = style?.radius ?? 0;
    box.style.cssText = `width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: ${this.theme.surface ?? ""}; border-radius: ${radius}px;`;
    const space = this.app.keys().find((k) => k.section === "global" && k.action === "space.new");
    const hint = space ? `Press ${label(space.keys)} to create a space.` : "A space keeps a folder, its terminals, and its agents together.";
    const card = this.el(`${prefix}${n.id}/none/card`);
    card.style.cssText = "width: 100%; max-width: 420px; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 12px; text-align: center;";
    const title = this.el(`${prefix}${n.id}/none/title`);
    title.style.cssText = `font-size: 16px; font-weight: 600; color: ${this.theme.foreground};`;
    title.textContent = "No space open";
    const sub = this.el(`${prefix}${n.id}/none/hint`);
    sub.style.cssText = `width: 100%; font-size: 13px; color: ${this.theme.muted};`;
    sub.textContent = hint;
    setChildren(card, [title, sub]);
    setChildren(box, [card]);
    box.dataset.empty = "no-space";
    return box;
  }

  /** `frame_pane`: the pane's frame, its header slot, its body and the veil. */
  private framePane(n: Node, prefix: string, frame: G.TabFrame, on: boolean, inner: HTMLElement): HTMLElement {
    const f = frame.style;
    const el = this.el(`${prefix}${n.id}/frame`);
    el.style.cssText = "width: 100%; height: 100%; position: relative; display: flex; flex-direction: column; overflow: hidden; box-sizing: border-box;";
    if (typeof f.radius === "number") el.style.borderRadius = `${f.radius}px`;
    if (f.corners?.radii) el.style.borderRadius = f.corners.radii.map((r) => `${r}px`).join(" ");
    if (typeof f.background === "string") el.style.background = this.color(f.background) ?? "";
    const line = frame.border(on);
    if (line) el.style.border = `${line.width}px solid ${this.color(line.color) ?? "transparent"}`;
    el.dataset.pane = n.id;
    el.dataset.focused = on ? "1" : "";
    const body = this.el(`${prefix}${n.id}/frame/body`);
    body.style.cssText = "flex: 1 1 0%; min-height: 0; display: flex; position: relative;";
    const kids: HTMLElement[] = [inner];
    const tab = this.app.model.activeTab();
    if (typeof f.veil === "number" && tab && !tab.zoomed && tab.focusedPane() !== n.id) {
      const veil = this.el(`${prefix}${n.id}/frame/veil`);
      veil.style.cssText = `position: absolute; inset: 0; pointer-events: none; background: ${this.theme.background}; opacity: ${Math.min(1, Math.max(0, f.veil))};`;
      kids.push(veil);
    }
    setChildren(body, kids);
    const h = f.header;
    if (!h) {
      setChildren(el, [body]);
      return el;
    }
    const head = this.el(`${prefix}${n.id}/frame/head`);
    head.style.cssText = `flex: none; height: ${G.headerHeight(h)}px; width: 100%; display: flex; position: relative;`;
    const content = h.content as Json;
    const props = { ...(isObject(content?.props) ? content.props : {}), pane: n.id, terminal: L.terminalOf(n) };
    setChildren(head, content?.mod ? [this.slot(`${n.id}#frame`, content.mod, props)] : []);
    if (G.headerHover(h)) {
      Object.assign(head.style, { position: "absolute", left: "0", right: "0", opacity: "0", [G.headerBottom(h) ? "bottom" : "top"]: "0" });
      el.onpointerenter = () => (head.style.opacity = "1");
      el.onpointerleave = () => (head.style.opacity = "0");
      setChildren(el, [body, head]);
    } else setChildren(el, G.headerBottom(h) ? [body, head] : [head, body]);
    return el;
  }

  /** A mod's slot: its copy, made once and kept while the slot is drawn with the same props. */
  slot(slot: string, name: string, props: Json): HTMLElement {
    this.used.add(`copy:${slot}`);
    const text = JSON.stringify(props ?? null);
    let c = this.copies.get(slot);
    if (c && (c.name !== name || c.propsText !== text)) {
      this.o.herdr.forgetCopy(c.copy);
      c.copy.close();
      this.copies.delete(slot);
      c = undefined;
    }
    if (!c) {
      const host = div();
      host.dataset.slot = slot;
      host.dataset.mod = name;
      host.style.cssText = "width: 100%; height: 100%; position: relative; min-width: 0; min-height: 0;";
      const View = this.o.views[name];
      if (!View) {
        host.textContent = `${name} is not part of this build`;
        host.style.color = this.theme.blocked ?? "";
        this.copies.set(slot, { name, propsText: text, host, copy: { close() {}, errors: [] } });
        return host;
      }
      // A click on a layout mod leaves the keyboard with the pane (window.rs `refocus_pane`), unless it takes it.
      if (!slot.startsWith("overlay:") && !slot.startsWith("ov") && !this.app.model.tabOf(slot)) {
        host.addEventListener("mousedown", () => setTimeout(() => this.refocusPane()), true);
      }
      const copy = mountCopy(host, View, { name, props: props ?? null });
      c = { name, propsText: text, host, copy };
      this.copies.set(slot, c);
    }
    return c.host;
  }

  private terminal(key: string, address: string, pane: string | null): TerminalPane {
    this.used.add(`term:${key}`);
    let t = this.terminals.get(key);
    if (!t) {
      t = new TerminalPane({
        connection: this.o.connection,
        address,
        look: this.terminalLook(),
        onPress: () => pane && this.focusPaneByClick(pane),
        idleDetachMs: () => this.idleDetachMs,
        onReady: () => {
          if (pane && pane === this.app.model.focusedPane() && !this.modalOpen() && !this.keyboardElsewhere()) t!.focus();
        },
        onContextMenu: (at) => pane && this.openMenu("pane", { pane, terminal: address }, at),
        onClipboardWrite: (text) => {
          if (this.o.herdr.settings()?.clipboard_write !== false) void navigator.clipboard?.writeText(text).catch(() => {});
        },
      });
      if (this.#holding) t.hold(true);
      this.terminals.set(key, t);
    } else t.setLook(this.terminalLook());
    t.programTakesRightClick = this.app.live.get(address)?.labels?.["herdr.right-click"] === "program";
    return t;
  }

  // ---- focus and the keyboard -------------------------------------------------------

  private modalOpen(): boolean {
    return [...this.overlays.values()].some((o) => o.kind !== "toast" && o.kind !== "window");
  }

  /** The focused pane's terminal view, if it is drawn. */
  focusedTerminal(): TerminalPane | null {
    const p = this.app.model.focusedPane();
    const a = p ? this.address(p) : null;
    const t = a ? this.terminals.get(a) : undefined;
    return t && this.used.has(`term:${a}`) ? t : null;
  }

  /** When the focused pane changes, it takes the keyboard (window.rs `sync`), unless a dialog holds it. */
  private handKeyboard(): void {
    const p = this.app.model.focusedPane();
    if (p !== this.focusedPane) {
      this.focusedPane = p;
      if (p) G.rememberPane(this.paneHistory, p);
      if (!this.modalOpen()) this.focusedTerminal()?.focus();
    }
  }

  /** An input or a focusable mod element holds the keyboard. */
  private keyboardElsewhere(): boolean {
    const a = document.activeElement;
    if (!a || a === document.body || a.closest(".herdr-terminal")) return false;
    return a.tagName === "INPUT" || a.tagName === "TEXTAREA" || (a.closest("[data-slot]") !== null && (a as HTMLElement).tabIndex >= 0);
  }

  /** After a click on a layout mod: the pane keeps the keyboard unless an input took it. */
  refocusPane(): void {
    if (this.modalOpen()) return;
    const a = document.activeElement;
    if (a && a !== document.body && (a.tagName === "INPUT" || a.tagName === "TEXTAREA") && !a.closest(".herdr-terminal")) return;
    if (a && a !== document.body && a.closest("[data-slot]") && (a as HTMLElement).tabIndex >= 0) return;
    this.focusedTerminal()?.focus();
  }

  private focusPaneByClick(pane: string): void {
    if (this.app.model.focusedPane() === pane || !this.app.model.tabOf(pane)) return;
    this.app.model.focusPane(pane);
    this.app.publish();
    this.app.save();
    this.schedule();
  }

  /** The key contexts from the window down to `target` (the focused element). */
  contextPath(target: Element | null): KeyContext[] {
    const path: KeyContext[] = [{ Herdr: true, layout: this.app.layoutName }];
    const inner: KeyContext[] = [];
    for (let e = target; e && e !== this.o.root; e = e.parentElement) {
      const h = e as HTMLElement;
      if (h.classList?.contains("herdr-terminal")) inner.unshift({ Terminal: true });
      else if (h.dataset?.slot && h.dataset.mod) inner.unshift({ Mod: true, mod: h.dataset.mod });
      else if (h.dataset?.overlayBody && h.dataset.keys === "Overlay") inner.unshift({ Overlay: true });
    }
    return [...path, ...inner];
  }

  private onKey(e: KeyboardEvent): void {
    if (e.isComposing || e.defaultPrevented) return;
    const typed = eventKeystroke(e);
    if (!typed) return;
    let target = (e.target instanceof Element ? e.target : document.activeElement) ?? null;
    // A dialog holds the keyboard (window.rs `restore_focus`): a key that lands
    // on the page itself, between one overlay closing and the next taking
    // focus, goes to the top one.
    if ((!target || target === document.body) && this.modalOpen()) {
      target = [...this.overlays.values()].reverse().find((o) => o.kind !== "toast" && o.kind !== "window")?.body ?? target;
    }
    const path = this.contextPath(target);
    const b = resolve(this.bindings, path, typed.stroke, typed.char);
    if (!b || b.action.kind === "none") return;
    const inTerminal = path.some((c) => c.Terminal);
    if (b.action.kind === "send") {
      // `send:` is only meaningful in a terminal (window.rs `run_action`).
      if (!inTerminal) return;
      e.preventDefault();
      e.stopPropagation();
      this.focusedTerminal()?.send(b.action.text);
      return;
    }
    const { name, args } = b.action;
    // Nothing selected: the copy chord goes to the program (#216).
    if (name === "terminal.copy" && !(this.focusedTerminal()?.copy() ?? false)) return;
    e.preventDefault();
    e.stopPropagation();
    if (name === "terminal.copy") return;
    // An element on the focus path that handles the action (gpui-kit
    // `on_action`) takes it first; one that stops it keeps it from the window.
    const action = new CustomEvent("gk-action", { bubbles: true, detail: { action: name, args } });
    target?.dispatchEvent(action);
    if ((action as { gkStopped?: boolean }).gkStopped) return;
    this.runKey(name, args);
  }

  /** `run_key`: tab.close or pane.close without an id closes the dialog holding the keyboard instead. */
  runKey(name: string, args: unknown): void {
    const a = isObject(args) ? args : {};
    const implicit = (name === "tab.close" && a.id == null) || (name === "pane.close" && a.pane == null);
    if (implicit && this.modalOpen()) void this.app.run("overlay.close", {});
    else void this.app.run(name, isObject(args) ? args : null);
  }

  /** `<mod>.<command>`: to every shown copy of that mod (mods.rs `send_command`). */
  modCommand(mod: string, command: string): boolean {
    let any = false;
    for (const c of this.copies.values()) if (c.name === mod && c.host.isConnected) any = this.o.herdr.deliverCommand(c.copy, command) || any;
    return any;
  }

  // ---- dividers ------------------------------------------------------------------

  private bounds(id: string): G.Bounds | null {
    const e = this.nodes.get(id);
    if (!e?.isConnected) return null;
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  /** The container a divider sits in: in the shown layout, else in a tab. */
  private findContainer(id: string): { node: Node; chrome: boolean } | null {
    const c = L.find(this.app.chrome, id);
    if (c) return { node: c, chrome: true };
    for (const tab of this.app.model.tabs()) {
      const n = L.find(tab.root, id);
      if (n) return { node: n, chrome: false };
    }
    return null;
  }

  /** `drag_to`: the divider follows the pointer. */
  dragTo(x: number, y: number): boolean {
    const d = this.drag;
    if (!d) return false;
    const found = this.findContainer(d.container);
    if (!found) return false;
    const pair = G.resizableDivider(found.node, d.index);
    if (!pair) return false;
    const [a, b, resize] = pair;
    const [ba, bb] = [this.bounds(a.id), this.bounds(b.id)];
    if (!ba || !bb) return false;
    const sizes = G.dragSizes(a, b, resize, ba, bb, d.axis, d.axis === "row" ? x : y, this.zoom);
    if (!sizes) return false;
    if (sizes.a) a.size = sizes.a;
    if (sizes.b) b.size = sizes.b;
    this.render();
    return true;
  }

  private finishDrag(): void {
    if (!this.drag) return;
    this.drag = null;
    this.app.save();
    this.app.publish();
    this.app.flushDocuments(false);
    this.schedule();
  }

  // ---- commands that need the drawn window (AppWindow hooks.drawn) ---------------------

  async drawn(name: string, a: Json): Promise<Json> {
    const fail = (error: string) => ({ error });
    const view = (): TerminalPane | string => {
      if (typeof a.terminal === "string") {
        const t = this.terminals.get(a.terminal);
        return t && this.used.has(`term:${a.terminal}`) ? t : `no shown terminal ${JSON.stringify(a.terminal)}`;
      }
      return this.focusedTerminal() ?? "no focused terminal";
    };
    switch (name) {
      case "pane.go": {
        const dir = a.direction;
        if (!["left", "right", "up", "down"].includes(dir)) return fail(`pane.go direction is left, right, up or down, not ${JSON.stringify(dir ?? "")}`);
        this.render();
        const from = this.app.model.focusedPane();
        const tab = this.app.model.activeTab();
        const cur = from ? this.bounds(from) : null;
        if (!from || !tab || !cur) return null;
        const candidates = L.visibleBlocks(tab.shown()).filter((n) => L.isPane(n) && n.id !== from).flatMap((n) => {
          const b = this.bounds(n.id);
          return b ? [[n.id, b] as [string, G.Bounds]] : [];
        });
        const to = G.nearest(cur, dir, candidates, this.paneHistory);
        if (to) this.app.model.focusPane(to);
        return null;
      }
      case "pane.resize": {
        const amount = typeof a.px === "number" ? a.px : 40;
        const pane = (typeof a.pane === "string" ? a.pane : null) ?? this.app.model.focusedPane();
        if (!pane) return fail("no pane to resize");
        const tab = this.app.model.tabOf(pane);
        if (!tab) return fail(`no pane ${JSON.stringify(pane)}`);
        let target;
        try {
          target = G.resizeTarget(tab.root, pane, a.direction);
        } catch (e) {
          return fail((e as Error).message);
        }
        this.render();
        if (this.app.model.activeTab() !== tab || !L.visibleBlocks(tab.shown()).some((n) => n.id === pane && L.isPane(n)) || !this.bounds(pane)) return fail("that pane isn't on screen");
        if (tab.zoomed || !target) return null;
        const b = this.bounds(target.a);
        if (!b) return fail("that pane isn't on screen");
        this.drag = { container: target.container, index: target.index, axis: target.axis };
        const delta = target.sign * amount;
        if (target.axis === "row") this.dragTo(b.x + b.width + delta, b.y);
        else this.dragTo(b.x, b.y + b.height + delta);
        this.drag = null;
        return null;
      }
      case "terminal.copy":
        this.focusedTerminal()?.copy();
        return null;
      case "terminal.paste": {
        const t = this.focusedTerminal();
        if (!t) return null;
        const text = await navigator.clipboard?.readText().catch(() => "");
        if (text) t.paste(text);
        return null;
      }
      case "terminal.paste_image":
        // No image clipboard to the core's machines here; a text paste goes as text.
        return this.drawn("terminal.paste", a);
      case "terminal.select_all": {
        const t = view();
        if (typeof t === "string") return fail(t.replace("no focused terminal", "no focused terminal to select"));
        await t.selectAll();
        return null;
      }
      case "terminal.clear_selection": {
        const t = view();
        if (typeof t === "string") return fail(t.replace("no focused terminal", "no focused terminal to select"));
        t.clearSelection();
        return null;
      }
      case "terminal.select": {
        const t = view();
        if (typeof t === "string") return fail(t.replace("no focused terminal", "no focused terminal to select"));
        const at = a.at;
        if (!isObject(at)) return fail("terminal.select at the cursor needs the terminal's own selection, which Herdr for ChromeOS does not draw yet");
        const mode = a.mode ?? "cell";
        if (mode === "word") return t.selectWord(at.row, at.col) ? null : fail("nothing to select there");
        if (mode === "line") return t.selectLine(at.row) ? null : fail("nothing to select there");
        return fail("terminal.select of cells is not available in Herdr for ChromeOS yet: use mode word or line");
      }
      case "terminal.adjust_selection":
        return fail("terminal.adjust_selection is not available in Herdr for ChromeOS yet");
      case "terminal.scroll": {
        const t = view();
        if (typeof t === "string") return fail(t.replace("no focused terminal", "no focused terminal to scroll"));
        const n = [a.lines, a.pages, a.to].filter((v) => v !== undefined).length;
        if (n !== 1) return fail("terminal.scroll takes one of lines, pages or to");
        if (a.to !== undefined && a.to !== "top" && a.to !== "bottom") return fail('terminal.scroll to is "top" or "bottom"');
        t.scroll(a);
        return null;
      }
      case "terminal.send_key": {
        if (typeof a.keys !== "string") return fail("terminal.send_key keys must be a string");
        const t = view();
        if (typeof t === "string") return fail(t.replace("no focused terminal", "no focused terminal to send a key to"));
        const k = parseKeystroke(a.keys);
        if (!k) return fail(`terminal.send_key: not one key: ${JSON.stringify(a.keys)}`);
        const named: Record<string, string> = { enter: "Enter", escape: "Escape", tab: "Tab", backspace: "Backspace", delete: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown", space: " ", insert: "Insert" };
        const key = named[k.key] ?? (/^f\d+$/.test(k.key) ? k.key.toUpperCase() : k.shift && k.key.length === 1 ? k.key.toUpperCase() : k.key);
        return t.sendKey({ key, ctrlKey: k.control, altKey: k.alt, shiftKey: k.shift, metaKey: k.platform }) ? null : fail(`terminal.send_key: ${a.keys} has no encoding`);
      }
      case "terminal.search": {
        const t = view();
        if (typeof t === "string") return fail(t.replace("no focused terminal", "no focused terminal to search"));
        t.search();
        return null;
      }
    }
    return fail(`${name}: not drawn here`);
  }

  // ---- overlays (window.rs `open_overlay`, `render_overlays`) ----------------------------

  /** `open_menu`: the layout's terminal menu at the pointer. */
  openMenu(tab: string, target: Json, at: { x: number; y: number } | null): void {
    if (at) this.pointer = at;
    const defaults = this.o.modJson("menu")?.overlay ?? {};
    const spec = { mod: "menu", kind: "popup", width: defaults.width ?? 220, height: defaults.height ?? 260, props: { tab, target } };
    this.app.openOverlay(this.app.newOverlayId(), spec);
  }

  openOverlay(id: string, spec: Json): void {
    const kind = (["popup", "toast", "window"].includes(spec?.kind) ? spec.kind : "dialog") as OverlayView["kind"];
    const layout = kind !== "toast" && isObject(spec.layout) ? overlayLayout(spec.layout, id) : null;
    const layer = div();
    const body = div();
    layer.dataset.overlay = id;
    body.dataset.overlayBody = id;
    if (!layout && kind !== "toast" && kind !== "window") body.dataset.keys = "Overlay";
    body.tabIndex = -1;
    body.style.outline = "none";
    const o: OverlayView = { id, spec, kind, layer, body, slot: layout ? null : `overlay:${id}`, layout, modal: spec.modal === true, timer: null, focusBefore: document.activeElement };
    if (kind === "dialog") {
      layer.style.cssText = "position: absolute; inset: 0; background: #00000059; display: flex; align-items: center; justify-content: center; pointer-events: auto;";
      if (!o.modal) layer.addEventListener("mousedown", (e) => e.button === 0 && e.target === layer && this.o.herdr.closeOverlay(id));
    } else if (kind === "popup") {
      layer.style.cssText = "position: absolute; inset: 0; pointer-events: auto;";
      layer.addEventListener("mousedown", (e) => (e.button === 0 || e.button === 2) && e.target === layer && this.o.herdr.closeOverlay(id));
      layer.addEventListener("contextmenu", (e) => e.preventDefault());
    } else if (kind === "window") {
      layer.style.cssText = "position: absolute; inset: 0; pointer-events: none;";
      // A window moves by a press its mod left alone (herdr-app's frames stop
      // the press everywhere but their header): it follows the pointer.
      body.addEventListener("mousedown", (e) => {
        const t = e.target as HTMLElement;
        if (e.button !== 0 || (e as { gkStopped?: boolean }).gkStopped || t.closest("input, textarea")) return;
        const r = body.getBoundingClientRect();
        const lr = this.overlayLayer.getBoundingClientRect();
        const [x0, y0, z] = [e.clientX, e.clientY, this.zoom];
        const [left, top] = [(r.left - lr.left) / z, (r.top - lr.top) / z];
        const move = (m: MouseEvent) => {
          o.at = { x: Math.round(left + (m.clientX - x0) / z), y: Math.round(top + (m.clientY - y0) / z) };
          Object.assign(body.style, { left: `${o.at.x}px`, top: `${o.at.y}px`, transform: "none" });
        };
        addEventListener("mousemove", move);
        addEventListener("mouseup", () => removeEventListener("mousemove", move), { once: true });
      });
    }
    body.addEventListener("mousedown", (e) => kind !== "window" && e.button === 0 && e.stopPropagation());
    if (kind === "toast") {
      const props = { ...(isObject(spec.notification) ? spec.notification : {}) };
      const timeout = typeof props.timeout === "number" ? props.timeout : props.level === "error" || props.level === "warning" ? 8000 : 5000;
      o.timer = setTimeout(() => this.o.herdr.closeOverlay(id), timeout);
    }
    this.overlays.set(id, o);
    if (kind === "toast") this.toastStack.prepend(body);
    else {
      layer.append(body);
      this.overlayLayer.append(layer);
    }
    this.renderOverlay(o);
    if (kind !== "toast" && kind !== "window") setTimeout(() => {
      if (!body.contains(document.activeElement)) body.focus({ preventScroll: true });
    });
  }

  closeOverlay(id: string): void {
    const o = this.overlays.get(id);
    if (!o) return;
    this.overlays.delete(id);
    if (o.timer) clearTimeout(o.timer);
    o.sized?.disconnect();
    o.layer.remove();
    o.body.remove();
    this.schedule();
    // The keyboard goes back to the pane once no dialog holds it (window.rs `restore_focus`).
    if (o.kind !== "toast" && o.kind !== "window" && !this.modalOpen()) setTimeout(() => this.focusedTerminal()?.focus());
  }

  private renderOverlay(o: OverlayView): void {
    const spec = o.spec;
    // The overlay layer is zoomed: its pixels are the window's divided by zoom.
    const vw = innerWidth / this.zoom;
    const vh = innerHeight / this.zoom;
    const span = (v: number, full: number) => (v <= 1 ? full * v : v);
    const num = (v: unknown, d: number) => (typeof v === "number" ? v : d);
    const fitToast = o.kind === "toast" && typeof spec.height !== "number";
    const [w0, h0] = o.kind === "toast" ? [340, fitToast ? 0.85 : num(spec.height, 72)] : o.kind === "window" ? [num(spec.width, 0), num(spec.height, 0)] : [num(spec.width, 420), num(spec.height, 0.85)];
    const [w, h] = [span(w0, vw), span(h0, vh)];
    const fit = fitToast || (!o.layout && (o.kind === "popup" || ((o.kind === "dialog" || o.kind === "window") && typeof spec.height !== "number")));
    const b = o.body.style;
    b.cssText = "position: relative; overflow: hidden; display: flex; box-sizing: border-box; pointer-events: auto; outline: none;";
    if (o.kind !== "window" || w0 > 0) b.width = `${w}px`;
    if (o.kind !== "window" || h0 > 0) fit ? (b.maxHeight = `${h}px`) : (b.height = `${h}px`);
    if (spec.frame !== "none") Object.assign(b, { background: this.theme.popover ?? "", border: `1px solid ${this.theme.border ?? "transparent"}`, borderRadius: "8px", boxShadow: "0 10px 15px -3px #0000001a, 0 4px 6px -4px #0000001a" });
    if (fitToast) Object.assign(b, { minHeight: `${Math.min(72, h)}px`, maxWidth: `${vw - 32}px`, overflowY: "auto", display: "block" });
    if (o.kind === "toast") b.flex = "none";
    Object.assign(b, { color: this.theme.foreground ?? "" });
    let content: HTMLElement;
    if (o.layout) content = this.renderNode(o.layout, `o:${o.id}:`, new Set(), null);
    else {
      const name = o.kind === "toast" ? "toast" : (spec.mod ?? "");
      const props = o.kind === "toast" ? { ...(isObject(spec.notification) ? spec.notification : {}), overlay: o.id, fitHeight: fitToast } : { ...(isObject(spec.props) ? spec.props : {}), overlay: o.id };
      const host = this.slot(o.slot!, name, props);
      // Popups size to their content, up to the window; layout mods fill their block.
      host.style.cssText = fit ? "height: auto; min-height: 0; display: flex; flex-direction: column; width: 100%; position: relative;" : "width: 100%; height: 100%; position: relative; min-height: 0;";
      content = host;
    }
    setChildren(o.body, [content]);
    if (o.kind === "popup") {
      const at = spec.at === "top" ? { x: (vw - w) / 2, y: num(spec.offset, 0) } : isObject(spec.at) ? { x: num(spec.at.x, 0), y: num(spec.at.y, 0) } : (o.at ??= { x: this.pointer.x / this.zoom, y: this.pointer.y / this.zoom });
      // window.rs `position_popup`: at the point, snapped back inside the
      // window once its size is known (G.placePopup).
      const place = () => {
        const r = o.body.getBoundingClientRect();
        const p = G.placePopup(at, { width: r.width / this.zoom, height: r.height / this.zoom }, { width: vw, height: vh });
        Object.assign(o.body.style, { position: "absolute", left: `${p.x}px`, top: `${p.y}px` });
      };
      Object.assign(o.body.style, { position: "absolute", left: `${Math.max(G.POPUP_MARGIN, at.x)}px`, top: `${Math.max(G.POPUP_MARGIN, at.y)}px` });
      place();
      o.place = place;
      if (!o.sized) (o.sized = new ResizeObserver(() => o.place?.())).observe(o.body);
    } else if (o.kind === "window") {
      const at = o.at ?? (isObject(spec.at) ? spec.at : null);
      Object.assign(o.body.style, at ? { position: "absolute", left: `${at.x}px`, top: `${at.y}px` } : { position: "absolute", left: "50%", top: "50%", transform: "translate(-50%, -50%)" });
    }
  }
}
