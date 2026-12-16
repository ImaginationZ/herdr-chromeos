// A pane's terminal: Doriterm's ghostty terminal in WebAssembly (the
// `@doriface/ghostty-wasm` engine pool, `@wterm/dom`'s WTerm renderer as
// Doriterm patches it, and Doriterm's output pacer and Kitty PNG transcoder,
// all imported unchanged) attached through the herdr module's connection to
// the in-app core, as herdr-app's TerminalView attaches through hc
// (src/terminal.rs, src/hc.rs at a5b0c75000d0):
// - it attaches once it has fitted its box, or after 100 ms, with its grid,
//   2000 lines of history and its display facts (colors, cell size in device
//   pixels), so the core answers color and size queries for it;
// - output is written once a frame and credited back only once written
//   (`autoCredit: false`), so a flood cannot starve keys and clicks;
// - typing goes to the program, the terminal's own answers as automatic
//   input; a new grid size is sent as a resize, focus as focus events;
// - the grid is the box less `terminal_padding` ([x, y]) on each side;
// - with a core that offers `size_control` (hc.rs `attach`, terminal.rs
//   `fit`, `attached`, `ingest`), the view only says which grid it would
//   like (display facts with `size`), and its grid is the one the core
//   announces (SIZE_CONTROL frames, src/workspace/size-control.ts): the
//   viewer that was last typed into or focused leads, so two screens no
//   longer resize a terminal back and forth. A reattach claims nothing
//   (`resumed`), and a core that refuses that gets a plain attach. Without
//   it, the last viewer to resize wins, as herdr-app does with such a core;
// - when the core's connection comes back (`reattach`), the same view
//   attaches again and the core repaints its screen and history, as
//   herdr-app's `reattach` does; input typed while the connection was
//   being checked or replaced is held and sent once, to the stream that
//   is up afterwards;
// - a view whose stream was lost, or whose attach failed while the core or
//   the machine's line was down (`lost`), or whose stream the core ended,
//   attaches again once the core lists its terminal as running
//   (`reattachIfNeeded`, from the window's tend_terminals, as herdr-app's
//   `reattach_if_needed`), so a reattach that came too early (the lines
//   still down after a wake) is not the last;
// - unlike herdr-app, which keeps every tab's terminals attached, a view
//   whose pane has not been drawn for IDLE_DETACH_MS lets go of its stream
//   and attaches again, as a reattach, when its pane is drawn
//   (docs/herdr-parity.md, deviation 15);
// - a finger pans the scrollback on the normal screen (`touch-action:
//   pan-y`, as Doriterm's styles.css sets it) and turns the wheel on the
//   alternate screen, a notch per row (Doriterm's touch-wheel.ts), which the
//   renderer reports to a program that tracks the mouse; herdr-app, a
//   desktop app, has no touch screen to answer;
// - its scrollbar and wheel speed (terminal-scroll.ts), Ctrl+click on links
//   (terminal-links.ts) and the find bar (terminal-find.ts) are drawn in a
//   layer over it (`overlay`); with `copy_on_select`, a mouse selection is
//   copied as the button comes up (terminal.rs `select`); wide characters in
//   output are laid out in idle time before they are drawn (Doriterm's
//   glyph-warmup.ts), so a first scroll through CJK history does not stall.

import { loadGhosttyCore } from "@doriface/ghostty-wasm";
import { WTerm } from "@wterm/dom";
import { KittyPngTranscoder } from "../../upstream/doriterm/apps/web/src/terminal/kitty-png.ts";
import { OutputPacer } from "../../upstream/doriterm/apps/web/src/terminal/output-pacer.ts";
import { attachTouchWheel } from "../../upstream/doriterm/apps/web/src/terminal/touch-wheel.ts";
import { GlyphWarmup } from "../../upstream/doriterm/apps/web/src/terminal/glyph-warmup.ts";
import { attachLinks } from "./terminal-links.ts";
import { TerminalFind, type FindColors } from "./terminal-find.ts";
import { attachScroll } from "./terminal-scroll.ts";
import type { TerminalStream } from "../../upstream/doriterm/packages/client/src/terminal-stream.ts";
import type { StreamClose } from "../../upstream/doriterm/packages/client/src/stream-close.ts";
import { onSizeControl, type SizeControl } from "./size-control.ts";

/** What a view needs of the connection to the core: Doriterm's HcConnection, or the app's reconnecting one. */
export interface Attacher {
  // deno-lint-ignore no-explicit-any
  attach(params: any, options?: { autoCredit?: boolean }): Promise<TerminalStream>;
  /** The core's hello features; `size_control` is negotiated only when it is there. */
  readonly features?: ReadonlySet<string>;
  /** False while the connection to the core is down (it reattaches every view once back). */
  readonly connected?: boolean;
}

/** What herdr-app hands its terminal view from the theme and settings. */
export interface TerminalLook {
  foreground: string;
  background: string;
  cursor: string;
  selection: string;
  /** ansi0 … ansi15. */
  palette: string[];
  /** The theme's `raised`: the background of the notice that says why no output comes. */
  raised?: string;
  fontFamily: string;
  fontSize: number;
  /** terminal_line_height: a share of the font's own line height. */
  lineHeight: number;
  /** terminal_padding, [x, y] in px. */
  padding: [number, number];
  /**
   * settings.zoom. The window's layers are zoomed with CSS `zoom`; a terminal
   * undoes it and draws its font and padding that much larger instead, so its
   * cells are measured in the page's own pixels.
   */
  zoom?: number;
  /** copy_on_select. */
  copyOnSelect?: boolean;
  /** pane_scrollbars. */
  scrollbars?: boolean;
  /** terminal_scroll_speed. */
  scrollSpeed?: number;
  /** The theme's panel colors, for the scrollbar (`muted`), link underlines and the find bar. */
  ui?: FindColors;
}

/** A CSS font family: quoted, unless it is a generic one ("monospace"). */
export const fontFamily = (name: string) => (/^(monospace|ui-monospace|sans-serif|serif|system-ui)$/.test(name) ? name : `"${name.replace(/"/g, "")}"`);

export interface TerminalOptions {
  connection: Attacher;
  address: string;
  look: TerminalLook;
  /** A right-click: herdr-app opens the pane menu unless the program takes it. */
  onContextMenu?(at: { x: number; y: number }, event: MouseEvent): void;
  /** A mouse press anywhere in the terminal (herdr-app focuses its pane). */
  onPress?(): void;
  /** The program asked to set the clipboard (OSC 52). */
  onClipboardWrite?(text: string): void;
  onTitle?(title: string): void;
  onClosed?(): void;
  /** The renderer runs: a pane given the keyboard before it did can take it now. */
  onReady?(): void;
  /** How long the pane stays unshown before its stream is let go (IDLE_DETACH_MS; a test build may shorten it). */
  idleDetachMs?(): number;
}

/**
 * A terminal whose pane has not been drawn for this long lets go of its
 * stream, and attaches again when its pane is drawn (docs/herdr-parity.md,
 * deviation 15). Long enough that going back and forth between spaces or
 * tabs keeps the live view; short enough that a terminal left printing in
 * another space stops costing the main thread (docs/power.md) within a
 * couple of minutes. Its status and agent state come from the core's
 * listing and events, not from the stream, so the sidebar and the tab
 * marks stay right meanwhile.
 */
export const IDLE_DETACH_MS = 2 * 60_000;

/** History lines asked for at attach (hc.rs `ATTACH_HISTORY`). */
export const ATTACH_HISTORY = 2000;
/** How long a view waits for its first fit before it attaches anyway (terminal.rs). */
export const ATTACH_DEADLINE_MS = 100;
/** JetBrains Mono's own line height (ascent + descent over its em): GPUI's line height at terminal_line_height 1. */
const FONT_LINE = 1.32;

const hex = (c: string) => (/^#[0-9a-f]{6}/i.test(c) ? c.slice(0, 7) : null);

export class TerminalPane {
  readonly element: HTMLElement;
  /**
   * Why the view shows no live output, drawn by the pane over its bottom
   * right corner (terminal.rs render: `[why]`, or `[reconnecting to core…]`
   * while lost); hidden otherwise.
   */
  readonly notice: HTMLElement;
  /** A layer over the terminal, its own size: the scrollbar, link underlines, the find bar and its marks. */
  readonly overlay: HTMLElement;
  readonly address: string;
  wt: WTerm | null = null;
  stream: TerminalStream | null = null;
  closed = false;
  #o: TerminalOptions;
  #pacer: OutputPacer;
  #kitty: KittyPngTranscoder;
  #attaching: Promise<void> | null = null;
  #started: Promise<void>;
  #focused = false;
  /** Size control negotiated on the stream now attached. */
  sizeControl = false;
  /** This view leads the terminal's size (SIZE_CONTROL), or null before the core said. */
  leads: boolean | null = null;
  /** The grid this view's box fits, as last told to the core under size control. */
  #fitted: { cols: number; rows: number } | null = null;
  #applying = false;
  #realResize: ((cols: number, rows: number) => void) | null = null;
  #fitObserver: ResizeObserver | null = null;
  #untouch: (() => void) | null = null;
  #unlink: (() => void) | null = null;
  #scroll: { changed(): void; dispose(): void } | null = null;
  #find: TerminalFind | null = null;
  #warmup: GlyphWarmup | null = null;
  /** Attached once before: a reattach is `resumed` and claims nothing. */
  #resumed = false;
  /** Why the core ended the stream (`exited`, `finished` …): such a terminal is not reattached. */
  ended: string | null = null;
  /** The stream was lost, or the attach failed, with the connection down (terminal.rs `lost`): it attaches again once its terminal is listed. */
  lost = false;
  /** Bumped when an attach in flight is given up (a reattach, an idle detach): its stream is closed when it comes (terminal.rs replaces `_reader`). */
  #generation = 0;
  /** The last attach failure, so a retry that fails the same way is not logged again. */
  #failed: string | null = null;
  /** Input held while the connection is checked (`hold`) or while no stream is up. */
  #held: (string | Uint8Array)[] = [];
  #holding = false;
  #focusSeen = false;
  #pendingFocus = false;
  #shown = true;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** The stream was let go while the pane was not drawn (IDLE_DETACH_MS); drawn again, it attaches. */
  detached = false;

  constructor(o: TerminalOptions) {
    this.#o = o;
    this.address = o.address;
    this.element = document.createElement("div");
    this.element.className = "wterm herdr-terminal";
    this.element.dataset.terminal = o.address;
    Object.assign(this.element.style, { position: "absolute", inset: "0", borderRadius: "0", boxShadow: "none", boxSizing: "border-box", touchAction: "pan-y" });
    this.notice = document.createElement("div");
    this.notice.className = "herdr-terminal-notice";
    Object.assign(this.notice.style, {
      position: "absolute", bottom: "8px", right: "12px", padding: "4px 8px", borderRadius: "6px",
      fontSize: "12px", lineHeight: "16px", pointerEvents: "none", display: "none",
    });
    this.overlay = document.createElement("div");
    this.overlay.className = "herdr-terminal-overlay";
    Object.assign(this.overlay.style, { position: "absolute", inset: "0", pointerEvents: "none", overflow: "hidden" });
    this.setLook(o.look);
    this.#kitty = new KittyPngTranscoder((bytes) => {
      this.wt?.write(bytes);
      this.#scroll?.changed();
      this.#find?.changed();
    });
    this.#pacer = new OutputPacer((bytes) => {
      this.#warmup?.note(bytes);
      this.#kitty.push(bytes);
    });
    this.element.addEventListener("mousedown", (e) => {
      o.onPress?.();
      if (e.button === 2) this.#rightClick(e);
    }, true);
    this.element.addEventListener("contextmenu", (e) => e.preventDefault());
    // copy_on_select: a mouse selection goes to the clipboard as the button comes up (terminal.rs `select`).
    this.element.addEventListener("mouseup", (e) => {
      if (e.button !== 0 || this.#o.look.copyOnSelect === false) return;
      const text = this.selectionText();
      if (text !== null) void navigator.clipboard?.writeText(text).catch(() => {});
    });
    this.element.addEventListener("scroll", () => this.#find?.changed(true), { passive: true });
    this.element.addEventListener("focusin", () => this.#focus(true));
    this.element.addEventListener("focusout", (e) => {
      if (!this.element.contains(e.relatedTarget as Node | null)) this.#focus(false);
    });
    this.#started = this.#start();
  }

  /** Resolves once the renderer runs (attaching may still be under way). */
  get ready(): Promise<void> {
    return this.#started;
  }

  async #start(): Promise<void> {
    const core = await loadGhosttyCore({});
    if (this.closed) return core.dispose();
    const wt = new WTerm(this.element, {
      core,
      autoResize: true,
      renderer: "dom",
      onData: (data) => this.#input(data),
      onAnswer: (data) => void this.stream?.writeAutomatic(data),
      onResize: (cols, rows) => {
        this.#pacer.resized(cols);
        // Under size control the grid is the core's: this resize applied it.
        if (this.sizeControl) return;
        this.stream?.resize(cols, rows);
        if (!this.stream) this.#attach();
      },
      onTitle: (t) => this.#o.onTitle?.(t),
      onClipboardWrite: (t) => this.#o.onClipboardWrite?.(t),
    });
    this.wt = wt;
    // Under size control the box's fit is only a preference (terminal.rs `fit`): the auto fit's resizes go to the core.
    const real = wt.resize.bind(wt);
    this.#realResize = real;
    wt.resize = (cols: number, rows: number) => {
      if (this.sizeControl && !this.#applying) return this.#prefer();
      real(cols, rows);
    };
    this.#fitObserver = new ResizeObserver(() => this.sizeControl && this.#prefer());
    this.#fitObserver.observe(this.element);
    await wt.init();
    if (this.closed) return;
    this.#untouch = attachTouchWheel(wt);
    const look = () => this.#o.look;
    this.#scroll = attachScroll(wt, this.overlay, () => ({ scrollbars: look().scrollbars !== false, speed: look().scrollSpeed ?? 1, color: look().ui?.muted ?? look().foreground }));
    this.#unlink = attachLinks(wt, this.overlay, () => look().ui?.foreground ?? look().foreground);
    this.#find = new TerminalFind(wt, this.overlay, this.address, () => look().ui ?? {
      foreground: look().foreground, muted: look().foreground, popover: look().background, border: look().selection,
      input: look().background, hover: look().selection, accent: look().selection,
    }, () => this.focus());
    this.#warmup = new GlyphWarmup(this.element, () => null);
    this.#o.onReady?.();
    // The first fit, if the box has a size; else the deadline attaches at the default grid.
    if (this.element.clientWidth > 0) this.#attach();
    else setTimeout(() => this.#attach(), ATTACH_DEADLINE_MS);
  }

  #display() {
    const l = this.#o.look;
    const wt = this.wt as unknown as { _charWidth?: number; _rowHeight?: number } | null;
    const dpr = globalThis.devicePixelRatio || 1;
    const cell = wt?._charWidth && wt._rowHeight ? ([Math.round(wt._charWidth * dpr), Math.round(wt._rowHeight * dpr)] as [number, number]) : null;
    return { fg: hex(l.foreground), bg: hex(l.background), cursor: hex(l.cursor), cell };
  }

  /** The grid the box fits now (WTerm's own measure), or the grid shown. */
  #fit(): { cols: number; rows: number } | null {
    const wt = this.wt as unknown as { _measureGridSize?: () => { cols: number; rows: number } | null; cols: number; rows: number } | null;
    if (!wt) return null;
    return wt._measureGridSize?.() ?? { cols: wt.cols, rows: wt.rows };
  }

  /** Tells the core which grid this view would like (terminal.rs `refresh_theme` with a preference). */
  #prefer(): void {
    const fit = this.#fit();
    if (!fit || !this.stream || !this.sizeControl) return;
    if (this.#fitted && this.#fitted.cols === fit.cols && this.#fitted.rows === fit.rows) return;
    this.#fitted = fit;
    this.element.dataset.fit = `${fit.cols}x${fit.rows}`;
    this.stream.facts({ ...this.#display(), size: fit } as never);
  }

  /** A SIZE_CONTROL frame: the terminal's grid, applied between the output drawn for the old one and the new. */
  #sized(s: SizeControl, stream: TerminalStream): void {
    if (this.stream !== stream || s.cols <= 0 || s.rows <= 0) return;
    this.#pacer.inOrder(() => {
      if (this.stream !== stream || !this.wt) return;
      this.leads = s.leads;
      this.element.dataset.leads = String(s.leads);
      this.element.dataset.grid = `${s.cols}x${s.rows}`;
      if (this.wt.cols === s.cols && this.wt.rows === s.rows) return;
      this.#applying = true;
      try {
        this.#realResize?.(s.cols, s.rows);
      } finally {
        this.#applying = false;
      }
    });
  }

  #attach(): void {
    if (this.#attaching || this.closed || this.detached || !this.wt) return;
    const wt = this.wt;
    const generation = this.#generation;
    const current = () => generation === this.#generation;
    this.#attaching = (async () => {
      const offer = this.#o.connection.features?.has("size_control") === true;
      const resumed = this.#resumed;
      const fit = offer ? (this.#fit() ?? { cols: wt.cols, rows: wt.rows }) : { cols: wt.cols, rows: wt.rows };
      const params: Record<string, unknown> = { terminal: this.address, cols: fit.cols, rows: fit.rows, history: ATTACH_HISTORY, display: this.#display() };
      if (offer) Object.assign(params, { size_control: true, resumed });
      let stream = await this.#o.connection.attach(params, { autoCredit: false });
      if (offer && resumed && (stream.attachResult as unknown as Record<string, unknown>).size_control !== true) {
        // The fallback paint may use another viewer's grid: claim before replay, keeping a viewer attached meanwhile.
        const active = await this.#o.connection.attach({ ...params, resumed: false, size_control: false }, { autoCredit: false });
        void stream.close();
        stream = active;
        params.size_control = false;
      }
      // Closed, or given up (a reattach, an idle detach) while the attach was answered.
      if (this.closed || !current()) return void stream.close();
      this.#resumed = true;
      this.ended = null;
      this.lost = false;
      this.#mark();
      if (this.#failed !== null) console.info(`terminal ${this.address}: attached again`);
      this.#failed = null;
      this.sizeControl = params.size_control === true && (stream.attachResult as unknown as Record<string, unknown>).size_control === true;
      this.element.dataset.sizeControl = String(this.sizeControl);
      this.#fitted = this.sizeControl ? fit : null;
      this.stream = stream;
      if (this.sizeControl) onSizeControl(stream, (s) => this.#sized(s, stream));
      stream.onData((bytes) => this.#pacer.push(bytes, (n) => stream.consumed(n)));
      stream.onClose((info: StreamClose) => {
        this.#pacer.streamClosed();
        if (this.stream === stream) {
          this.stream = null;
          this.sizeControl = false;
          this.#attaching = null;
          // A stream the core ended for size control lost, or one whose connection went, comes back
          // (terminal.rs `ingest`: Stream::Lost); a program that ended does not.
          if (info.by === "core" && info.reason !== "size_control_lost") this.ended = info.reason;
          else if (info.by !== "viewer") this.lost = true;
          this.#mark();
        }
        this.#o.onClosed?.();
      });
      if (this.sizeControl) {
        // Replay uses the grid asked for; a newer fit is a preference.
        this.#prefer();
      } else if (wt.cols !== stream.size.cols || wt.rows !== stream.size.rows) {
        // The grid may have changed while the attach was answered.
        stream.resize(wt.cols, wt.rows);
      }
      if (this.#pendingFocus) {
        this.#pendingFocus = false;
        stream.focus(true);
      }
      this.#flush();
    })().catch((e) => {
      if (!current()) return;
      this.#attaching = null;
      const message = (e as Error).message ?? String(e);
      const kind = (e as { kind?: unknown }).kind;
      // terminal.rs `attached`: a connection problem is retried once the terminal is listed again; gone for good ends it.
      if (kind === "unavailable" || /lost the core|no reply/.test(message) || ["HcConnectionClosedError", "HcTimeoutError"].includes((e as Error).name)) this.lost = true;
      else this.ended = kind === "finished" ? "finished" : message;
      this.#mark();
      // Retried each tick while the machine is down: said once per reason.
      if (message !== this.#failed) console.warn(`terminal ${this.address}: attach failed: ${message}`);
      this.#failed = message;
    });
  }

  /** Typing: to the stream, or held while the connection is checked or replaced. */
  #input(data: string | Uint8Array): void {
    if (this.#holding || !this.stream || this.stream.state !== "open") {
      this.#held.push(data);
      return;
    }
    this.stream.write(data);
  }

  #flush(): void {
    if (this.#holding || !this.stream) return;
    for (const d of this.#held.splice(0)) this.stream.write(d);
  }

  /**
   * Holds typing (the connection is being checked after sleep or a network
   * change) or lets it go to the stream up now. What was held is sent once.
   */
  hold(on: boolean): void {
    this.#holding = on;
    if (!on) this.#flush();
  }

  /**
   * The core's connection is back: attach the same terminal again
   * (terminal.rs `reattach`), unless its program ended. The core repaints
   * the screen and its history, so the view starts from a clean grid.
   */
  reattach(): void {
    // A detached view attaches when its pane is drawn again (setShown).
    if (this.closed || this.detached || this.ended === "exited" || this.ended === "killed" || this.ended === "finished") return;
    const old = this.stream;
    this.stream = null;
    this.sizeControl = false;
    this.ended = null;
    this.lost = false;
    this.#mark();
    if (old && old.state === "open") void old.close();
    this.#attaching = null;
    this.#generation++;
    this.#pacer.drop();
    // RIS, and the history erased: the core paints both again.
    this.wt?.write("\x1bc\x1b[3J");
    this.#attach();
  }

  #mark(): void {
    const why = this.ended ?? (this.lost ? "reconnecting to core…" : null);
    this.notice.textContent = why === null ? "" : `[${why}]`;
    this.notice.style.display = why === null ? "none" : "";
  }

  /**
   * The core lists the terminal as running (terminal.rs `reattach_if_needed`):
   * attach again if the stream was lost or ended. A detached view waits to be drawn.
   */
  reattachIfNeeded(): void {
    if (this.#attaching || this.stream || !this.wt || this.#o.connection.connected === false) return;
    if (this.lost || this.ended !== null) this.reattach();
  }

  /**
   * Focus as an event for the core (terminal.rs render): under size control
   * a focus claims the terminal's size, so the first one, which only
   * restores the window's focus, is not sent.
   */
  #focus(on: boolean): void {
    if (this.#focused === on) return;
    this.#focused = on;
    const seen = this.#focusSeen;
    this.#focusSeen = true;
    if (!seen && this.#o.connection.features?.has("size_control") === true) return;
    if (this.stream) this.stream.focus(on);
    else this.#pendingFocus = on;
  }

  #rightClick(e: MouseEvent): void {
    const core = this.wt?.bridge as { mouseTracking?: () => number } | null;
    // A program that tracks the mouse gets the right button, unless shift is held (herdr-app terminal.rs).
    if (this.programTakesRightClick && (core?.mouseTracking?.() ?? 0) !== 0 && !e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    this.#o.onContextMenu?.({ x: e.clientX, y: e.clientY }, e);
  }

  /** The terminal's `herdr.right-click` label is "program". */
  programTakesRightClick = false;

  setLook(l: TerminalLook): void {
    this.#o.look = l;
    const s = this.element.style;
    s.setProperty("--term-fg", l.foreground);
    s.setProperty("--term-bg", l.background);
    s.setProperty("--term-cursor", l.cursor);
    s.setProperty("--term-selection-bg", l.selection);
    l.palette.forEach((c, i) => s.setProperty(`--term-color-${i}`, c));
    const z = l.zoom ?? 1;
    s.zoom = z === 1 ? "" : String(1 / z);
    this.overlay.style.zoom = s.zoom;
    this.#scroll?.changed();
    s.setProperty("--term-font-family", `${fontFamily(l.fontFamily)}, "JetBrains Mono", monospace`);
    s.setProperty("--term-font-size", `${l.fontSize * z}px`);
    s.setProperty("--term-line-height", String(FONT_LINE * l.lineHeight));
    s.padding = `${l.padding[1] * z}px ${l.padding[0] * z}px`;
    this.notice.style.background = l.raised ?? l.selection;
    this.notice.style.color = l.foreground;
    this.stream?.facts(this.#display());
  }

  focus(): void {
    this.wt?.focus();
  }

  /** terminal.search: opens the find bar, or selects its query again. */
  search(): boolean {
    if (!this.#find) return false;
    this.#find.open();
    return true;
  }

  /** The find bar holds the keyboard: the terminal is still the one actions go to. */
  findFocused(): boolean {
    return this.#find?.isOpen === true && this.#find.bar.contains(document.activeElement);
  }

  hasFocus(): boolean {
    return this.element.contains(document.activeElement);
  }

  /**
   * Painting stops while the pane is not drawn; output is still parsed until
   * IDLE_DETACH_MS later, when the stream is let go. Drawn again, a detached
   * view attaches as after a reconnect: the core repaints its screen.
   */
  setShown(shown: boolean): void {
    this.wt?.setRenderingPaused(!shown);
    this.#pacer.setVisible(shown);
    if (shown === this.#shown) return;
    this.#shown = shown;
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    if (!shown) this.#idleTimer = setTimeout(() => this.#detach(), this.#o.idleDetachMs?.() ?? IDLE_DETACH_MS);
    else if (this.detached) {
      this.detached = false;
      delete this.element.dataset.detached;
      this.reattach();
    }
  }

  #detach(): void {
    this.#idleTimer = null;
    const stream = this.stream;
    // Without a stream too (lost, waiting to be listed): it must not attach again until drawn.
    if (this.closed || this.#shown) return;
    this.detached = true;
    this.element.dataset.detached = "true";
    this.stream = null;
    this.sizeControl = false;
    this.#attaching = null;
    this.#generation++;
    this.#pacer.drop();
    void stream?.close();
  }

  selectionText(): string | null {
    const t = this.wt?.getSelectionText() ?? null;
    return t === "" ? null : t;
  }

  /** terminal.copy: the selection to the clipboard; false with nothing selected. */
  copy(): boolean {
    const text = this.selectionText();
    if (text === null) return false;
    void navigator.clipboard?.writeText(text).catch(() => {});
    return true;
  }

  /** Types `text` as a paste (bracketed when the program asked). */
  paste(text: string): void {
    const input = (this.wt as unknown as { input?: { sendPaste(t: string): void } } | null)?.input;
    if (input) input.sendPaste(text);
    else this.#input(text);
  }

  /** Types `text` as typed input (keys.json `send:`). */
  send(text: string): void {
    this.#input(text);
  }

  /** terminal.send_key: one key in keys.json syntax, encoded in the terminal's keyboard mode. */
  sendKey(key: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): boolean {
    const input = (this.wt as unknown as { input?: { encodeKey(k: unknown): string | null } } | null)?.input;
    const seq = input?.encodeKey(key) ?? null;
    if (seq === null) return false;
    this.#input(seq);
    return true;
  }

  selectAll(): Promise<boolean> {
    return this.wt?.selectAll() ?? Promise.resolve(false);
  }

  clearSelection(): void {
    this.wt?.clearSelection();
  }

  selectWord(row: number, col: number): boolean {
    return this.wt?.selectWord({ row, col }) ?? false;
  }

  selectLine(row: number): boolean {
    return this.wt?.selectLine(row) ?? false;
  }

  /** terminal.scroll: lines (negative goes up), pages, or to the top or bottom. */
  scroll(a: { lines?: number; pages?: number; to?: string }): void {
    const el = this.element;
    const row = (this.wt as unknown as { _rowHeight?: number } | null)?._rowHeight ?? 17;
    if (a.to === "top") el.scrollTop = 0;
    else if (a.to === "bottom") el.scrollTop = el.scrollHeight;
    else if (typeof a.lines === "number") el.scrollTop += a.lines * row;
    else if (typeof a.pages === "number") el.scrollTop += a.pages * (this.wt?.rows ?? 24) * row;
  }

  /** terminalRows(): rows of the retained history and the screen, row 0 the oldest. */
  rows(from: number, count: number) {
    // herdr.d.ts: null without an attached view; a detached view's screen is out of date.
    if (this.detached) return null;
    const core = this.wt?.bridge as unknown as {
      getRows(): number; getCols(): number; getScrollbackCount(): number;
      getCell(r: number, c: number): { char: number; chars?: string; width?: number };
      getScrollbackCell(o: number, c: number): { char: number; chars?: string; width?: number };
      getScrollbackLineLen(o: number): number;
      getRowMetadata?(r: number): { wrapsToNext: boolean } | null;
      getScrollbackRowMetadata?(o: number): { wrapsToNext: boolean } | null;
    } | null;
    if (!core) return null;
    const history = core.getScrollbackCount();
    const total = history + core.getRows();
    const rows = [];
    for (let r = from; r < Math.min(total, from + count); r++) {
      const inHistory = r < history;
      const offset = history - r - 1;
      const width = inHistory ? core.getScrollbackLineLen(offset) : core.getCols();
      const cells = [];
      for (let c = 0; c < width; c++) {
        const cell = inHistory ? core.getScrollbackCell(offset, c) : core.getCell(r - history, c);
        if (cell.width === 0) continue;
        cells.push({ text: cell.chars ?? (cell.char ? String.fromCodePoint(cell.char) : ""), wide: cell.width === 2 });
      }
      const meta = inHistory ? core.getScrollbackRowMetadata?.(offset) : core.getRowMetadata?.(r - history);
      rows.push({ cells, wrapped: meta?.wrapsToNext ?? false });
    }
    return { total, rows };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.#fitObserver?.disconnect();
    this.#untouch?.();
    this.#unlink?.();
    this.#scroll?.dispose();
    this.#find?.dispose();
    this.#warmup?.stop();
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#held = [];
    this.#pacer.drop();
    void this.stream?.close();
    this.stream = null;
    const wt = this.wt;
    this.wt = null;
    if (wt) {
      const core = wt.bridge as unknown as { dispose?: () => void } | null;
      wt.destroy();
      queueMicrotask(() => core?.dispose?.());
    }
    this.element.remove();
    this.overlay.remove();
    this.notice.remove();
  }
}
