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
// - the grid is the box less `terminal_padding` ([x, y]) on each side.
// Not negotiated: hc's size_control; the last viewer to resize wins, as
// herdr-app does with a core that lacks it (docs/herdr-parity.md).

import { loadGhosttyCore } from "@doriface/ghostty-wasm";
import { WTerm } from "@wterm/dom";
import { KittyPngTranscoder } from "../../upstream/doriterm/apps/web/src/terminal/kitty-png.ts";
import { OutputPacer } from "../../upstream/doriterm/apps/web/src/terminal/output-pacer.ts";
import type { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import type { TerminalStream } from "../../upstream/doriterm/packages/client/src/terminal-stream.ts";

/** What herdr-app hands its terminal view from the theme and settings. */
export interface TerminalLook {
  foreground: string;
  background: string;
  cursor: string;
  selection: string;
  /** ansi0 … ansi15. */
  palette: string[];
  fontFamily: string;
  fontSize: number;
  /** terminal_line_height: a share of the font's own line height. */
  lineHeight: number;
  /** terminal_padding, [x, y] in px. */
  padding: [number, number];
}

export interface TerminalOptions {
  connection: HcConnection;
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
}

/** History lines asked for at attach (hc.rs `ATTACH_HISTORY`). */
export const ATTACH_HISTORY = 2000;
/** How long a view waits for its first fit before it attaches anyway (terminal.rs). */
export const ATTACH_DEADLINE_MS = 100;
/** JetBrains Mono's own line height (ascent + descent over its em): GPUI's line height at terminal_line_height 1. */
const FONT_LINE = 1.32;

const hex = (c: string) => (/^#[0-9a-f]{6}/i.test(c) ? c.slice(0, 7) : null);

export class TerminalPane {
  readonly element: HTMLElement;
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

  constructor(o: TerminalOptions) {
    this.#o = o;
    this.address = o.address;
    this.element = document.createElement("div");
    this.element.className = "wterm herdr-terminal";
    this.element.dataset.terminal = o.address;
    Object.assign(this.element.style, { position: "absolute", inset: "0", borderRadius: "0", boxShadow: "none", boxSizing: "border-box" });
    this.setLook(o.look);
    this.#kitty = new KittyPngTranscoder((bytes) => this.wt?.write(bytes));
    this.#pacer = new OutputPacer((bytes) => this.#kitty.push(bytes));
    this.element.addEventListener("mousedown", (e) => {
      o.onPress?.();
      if (e.button === 2) this.#rightClick(e);
    }, true);
    this.element.addEventListener("contextmenu", (e) => e.preventDefault());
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
      onData: (data) => void this.stream?.write(data),
      onAnswer: (data) => void this.stream?.writeAutomatic(data),
      onResize: (cols, rows) => {
        this.#pacer.resized(cols);
        this.stream?.resize(cols, rows);
        if (!this.stream) this.#attach();
      },
      onTitle: (t) => this.#o.onTitle?.(t),
      onClipboardWrite: (t) => this.#o.onClipboardWrite?.(t),
    });
    this.wt = wt;
    await wt.init();
    if (this.closed) return;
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

  #attach(): void {
    if (this.#attaching || this.closed || !this.wt) return;
    const wt = this.wt;
    this.#attaching = (async () => {
      const stream = await this.#o.connection.attach(
        { terminal: this.address, cols: wt.cols, rows: wt.rows, history: ATTACH_HISTORY, display: this.#display() },
        { autoCredit: false },
      );
      if (this.closed) return void stream.close();
      this.stream = stream;
      stream.onData((bytes) => this.#pacer.push(bytes, (n) => stream.consumed(n)));
      stream.onClose(() => {
        this.#pacer.streamClosed();
        if (this.stream === stream) this.stream = null;
        this.#o.onClosed?.();
      });
      // The grid may have changed while the attach was answered.
      if (wt.cols !== stream.size.cols || wt.rows !== stream.size.rows) stream.resize(wt.cols, wt.rows);
      if (this.#focused) stream.focus(true);
    })().catch((e) => {
      this.#attaching = null;
      console.warn(`terminal ${this.address}: attach failed: ${(e as Error).message}`);
    });
  }

  #focus(on: boolean): void {
    if (this.#focused === on) return;
    this.#focused = on;
    this.stream?.focus(on);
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
    s.setProperty("--term-font-family", `"${l.fontFamily}", "JetBrains Mono", monospace`);
    s.setProperty("--term-font-size", `${l.fontSize}px`);
    s.setProperty("--term-line-height", String(FONT_LINE * l.lineHeight));
    s.padding = `${l.padding[1]}px ${l.padding[0]}px`;
    this.stream?.facts(this.#display());
  }

  focus(): void {
    this.wt?.focus();
  }

  hasFocus(): boolean {
    return this.element.contains(document.activeElement);
  }

  /** Painting stops while the pane is not drawn; output is still parsed. */
  setShown(shown: boolean): void {
    this.wt?.setRenderingPaused(!shown);
    this.#pacer.setVisible(shown);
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
    else void this.stream?.write(text);
  }

  /** Types `text` as typed input (keys.json `send:`). */
  send(text: string): void {
    void this.stream?.write(text);
  }

  /** terminal.send_key: one key in keys.json syntax, encoded in the terminal's keyboard mode. */
  sendKey(key: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): boolean {
    const input = (this.wt as unknown as { input?: { encodeKey(k: unknown): string | null } } | null)?.input;
    const seq = input?.encodeKey(key) ?? null;
    if (seq === null) return false;
    void this.stream?.write(seq);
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
  }
}
