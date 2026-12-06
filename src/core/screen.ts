// A screen for each of This computer's terminals: what herdr-core keeps per
// live terminal (`st.screens`, a ghostty-vt Terminal; ghostty-vt
// `paint_with_reflow`, `plain_text`, viewers.rs `first_paint`, at
// 0b968a2f4218), on the ghostty engine the window already runs
// (Doriterm's `@doriface/ghostty-wasm`, `@wterm/ghostty`'s GhosttyCore).
//
// hc's ghostty has a formatter that writes a screen back as VT; the
// WebAssembly build has none, and no snapshot. So a paint is made here from
// the engine's cells, rows and modes, in hc's order: hc's reset, up to
// `history` lines of history (the primary screen only), the screen row by
// row, then the cursor, the modes and the title. What the engine does not
// expose is not painted (each line marked [hub] below).
//
// [hub] The formatter's palette is off, so a viewer's theme colors a
// program's 16 colors. The engine gives colors as RGB, so its 16 colors are
// set to marker values (MARKER) and painted back as their index.
// [hub] On the alternate screen the engine shows only that screen. Its
// primary screen and history are kept as they were when the alternate screen
// came on (painted then from the engine's rows), as hc paints them from a
// snapshot; a resize meanwhile does not reflow that copy.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

/** A cell as `@wterm/core`'s CellData has it. */
export interface Cell {
  char: number;
  chars?: string;
  flags: number;
  width?: number;
  spacerHead?: boolean;
  fgRgb?: number;
  bgRgb?: number;
  underlineStyle?: string;
  underlineRgb?: number;
  linkUri?: string;
  linkId?: string;
}

interface RowWraps {
  wrapsToNext: boolean;
  continuesPrevious: boolean;
}

/** What a screen needs of the engine: a subset of `@wterm/ghostty`'s GhosttyCore. */
export interface ScreenCore {
  init(cols: number, rows: number): void;
  resize(cols: number, rows: number): void;
  writeRaw(data: Uint8Array): void;
  setThemeColors?(colors: { foreground: number; background: number; cursor: number; palette: readonly number[] }): void;
  getCell(row: number, col: number): Cell;
  getRowMetadata?(row: number): RowWraps | null;
  getCursor(): { row: number; col: number; visible: boolean; shape?: string; blinking?: boolean };
  cursorKeysApp(): boolean;
  bracketedPaste(): boolean;
  usingAltScreen(): boolean;
  mouseTracking(): number;
  mouseEncoding?(): string | null;
  focusEvents(): boolean;
  modifyOtherKeys?(): number;
  kittyKeyboardFlags?(): number;
  getTitle(): string | null;
  getWorkingDirectory?(): string | null;
  getResponse(): string | null;
  getScrollbackCount(): number;
  getScrollbackCell(offset: number, col: number): Cell;
  getScrollbackLineLen(offset: number): number;
  getScrollbackRowMetadata?(offset: number): RowWraps | null;
  dispose(): void;
}

/** Makes an engine core, not yet sized (`loadGhosttyCore`). */
export type ScreenLoader = () => Promise<ScreenCore>;

/**
 * History kept per terminal, in bytes of the engine's pages (hc keeps 5 MB,
 * config.rs `history_mb`): about 900 lines at 200 columns, 2000 (what the
 * window's view asks for on attach) at about 90.
 */
export const SCREEN_HISTORY_BYTES = 2 * 1024 * 1024;

/**
 * ghostty-vt's reset before a paint: a soft reset, and the modes it leaves
 * alone turned off, so the viewer ends with exactly the screen's own.
 */
export const PAINT_RESET =
  "\x1b[!p\x1b[?2026l\x1b[?9l\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l\x1b[?1004l" +
  "\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[?2004l\x1b[?1l\x1b[?66l\x1b[?2031l\x1b[?2048l\x1b[=0;1u" +
  "\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b[H\x1b[2J";

/** The engine's 16 colors, as values no program is likely to pick: rgb(1, 2, n) is color n. */
const MARKER = Array.from({ length: 16 }, (_, i) => 0x010200 | i);

const BOLD = 0x01;
const FAINT = 0x02;
const ITALIC = 0x04;
const UNDERLINE = 0x08;
const BLINK = 0x10;
const INVERSE = 0x20;
const INVISIBLE = 0x40;
const STRIKE = 0x80;
const UNDERLINES: Record<string, string> = { single: "4", double: "4:2", curly: "4:3", dotted: "4:4", dashed: "4:5" };

/** One row as VT, from the default pen, ending at it. */
interface Row {
  vt: string;
  wraps: boolean;
}

/** A primary screen hidden by the alternate one, as it was when hidden. */
interface Hidden {
  history: Row[];
  screen: Row[];
  cursor: { row: number; col: number };
}

export class Screen {
  #carry: Uint8Array = new Uint8Array(0);
  #hidden: Hidden | undefined;
  #disposed = false;

  constructor(
    readonly core: ScreenCore,
    public cols: number,
    public rows: number,
  ) {
    core.init(cols, rows);
    core.setThemeColors?.({ foreground: 0xd4d4d4, background: 0x1e1e1e, cursor: 0xd4d4d4, palette: MARKER });
  }

  /** Program output. An unfinished sequence at the end waits for the next (hc's `continuation`). */
  write(bytes: Uint8Array): void {
    if (this.#disposed) return;
    let data = bytes;
    if (this.#carry.byteLength) {
      data = new Uint8Array(this.#carry.byteLength + bytes.byteLength);
      data.set(this.#carry);
      data.set(bytes, this.#carry.byteLength);
    }
    const end = unfinished(data);
    this.#carry = data.slice(end);
    data = data.subarray(0, end);
    // Before the alternate screen comes on, keep the primary screen it hides.
    let from = 0;
    if (data.includes(0x3f)) {
      const text = latin1(data);
      const re = /\x1b\[\?([\d;]*)h/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        if (!m[1]!.split(";").some((p) => p === "47" || p === "1047" || p === "1049")) continue;
        this.core.writeRaw(data.subarray(from, m.index));
        from = m.index;
        if (!this.core.usingAltScreen()) this.#hidden = this.#capture();
      }
    }
    this.core.writeRaw(data.subarray(from));
    if (!this.core.usingAltScreen()) this.#hidden = undefined;
    // Viewers answer the program's queries (automatic input); the engine's answers go nowhere.
    if (data.includes(0x1b) || data.includes(0x05)) for (let i = 0; i < 64 && this.core.getResponse() !== null; i++);
  }

  resize(cols: number, rows: number): void {
    if (this.#disposed || (cols === this.cols && rows === this.rows)) return;
    this.cols = cols;
    this.rows = rows;
    this.core.resize(cols, rows);
  }

  get alt(): boolean {
    return !this.#disposed && this.core.usingAltScreen();
  }

  /**
   * The first paint (viewers.rs `first_paint`): CAN, then ghostty-vt's
   * `paint_with_reflow(history, reflow)`, then win32 input mode off and the
   * unfinished sequence, as hc's `paint_state` and `continuation`.
   * `reflow` (a viewer with size control, at the terminal's own grid) keeps
   * soft wraps as wraps.
   */
  paint(history: number, reflow: boolean): Uint8Array {
    if (this.#disposed) return new Uint8Array([0x18]);
    const c = this.core;
    let out = "\x18" + PAINT_RESET + "\x1b[?7h";
    if (c.usingAltScreen()) {
      const h = this.#hidden;
      if (h) out += grid(h.history.slice(Math.max(0, h.history.length - history)), h.screen, h.cursor, this.rows, reflow);
      // The primary screen's pen, margins and charsets must not leak into this one.
      out += "\x1b[?1049h\x1b[!p\x1b[?7h";
      out += grid([], this.#screenRows(), c.getCursor(), this.rows, reflow);
    } else {
      out += grid(this.#historyRows(history), this.#screenRows(), c.getCursor(), this.rows, reflow);
    }
    out += this.#state();
    const head = new TextEncoder().encode(out + "\x1b[?9001l");
    if (!this.#carry.byteLength) return head;
    const all = new Uint8Array(head.byteLength + this.#carry.byteLength);
    all.set(head);
    all.set(this.#carry, head.byteLength);
    return all;
  }

  /** The cursor's look, the modes, the title and the folder: what the formatter's extras give. */
  #state(): string {
    const c = this.core;
    const cur = c.getCursor();
    let out = "";
    if (cur.shape && (cur.shape !== "block" || cur.blinking)) {
      const n = cur.shape === "underline" ? 4 : cur.shape === "bar" ? 6 : 2;
      out += `\x1b[${cur.blinking ? n - 1 : n} q`;
    }
    out += cur.visible ? "\x1b[?25h" : "\x1b[?25l";
    if (c.cursorKeysApp()) out += "\x1b[?1h";
    if (c.bracketedPaste()) out += "\x1b[?2004h";
    const mouse = c.mouseTracking();
    if (mouse) out += `\x1b[?${mouse}h`;
    const encoding = { utf8: 1005, sgr: 1006, urxvt: 1015, "sgr-pixels": 1016 }[c.mouseEncoding?.() ?? ""];
    if (encoding) out += `\x1b[?${encoding}h`;
    if (c.focusEvents()) out += "\x1b[?1004h";
    const kitty = c.kittyKeyboardFlags?.() ?? 0;
    if (kitty) out += `\x1b[=${kitty};1u`;
    if (c.modifyOtherKeys?.() === 2) out += "\x1b[>4;2m";
    const pwd = c.getWorkingDirectory?.();
    if (pwd) out += `\x1b]7;${pwd}\x1b\\`;
    const title = c.getTitle();
    if (title) out += `\x1b]2;${title}\x1b\\`;
    return out;
  }

  #screenRows(): Row[] {
    const out: Row[] = [];
    for (let r = 0; r < this.rows; r++) {
      const wraps = this.core.getRowMetadata?.(r)?.wrapsToNext ?? false;
      out.push({ vt: encodeRow((col) => this.core.getCell(r, col), this.cols, !wraps), wraps });
    }
    return out;
  }

  /** The last `n` lines of history, oldest first (offset 0 is the newest). */
  #historyRows(n: number): Row[] {
    const c = this.core;
    const count = Math.min(n, c.getScrollbackCount());
    const out: Row[] = [];
    for (let offset = count - 1; offset >= 0; offset--) {
      const wraps = c.getScrollbackRowMetadata?.(offset)?.wrapsToNext ?? false;
      out.push({ vt: encodeRow((col) => c.getScrollbackCell(offset, col), c.getScrollbackLineLen(offset), !wraps), wraps });
    }
    return out;
  }

  #capture(): Hidden {
    const cur = this.core.getCursor();
    return { history: this.#historyRows(Number.MAX_SAFE_INTEGER), screen: this.#screenRows(), cursor: { row: cur.row, col: cur.col } };
  }

  /**
   * The screen and `lines` lines of history above it as text, soft wraps
   * joined (ghostty-vt `plain_text`, api.rs `terminal_read`). A full-screen
   * program's history is its own: on the alternate screen, the screen only,
   * and incomplete when history was asked for.
   */
  text(lines: number): { text: string; complete: boolean } {
    if (this.#disposed) return { text: "", complete: false };
    const c = this.core;
    const screen: Array<{ text: string; wraps: boolean }> = [];
    for (let r = 0; r < this.rows; r++) screen.push({ text: plainRow((col) => c.getCell(r, col), this.cols), wraps: c.getRowMetadata?.(r)?.wrapsToNext ?? false });
    if (c.usingAltScreen()) return { text: join(screen).replace(/\n+$/, ""), complete: lines === 0 };
    // History from the newest back, until there are enough lines.
    const want = this.rows + lines + 1;
    const available = c.getScrollbackCount();
    const above: Array<{ text: string; wraps: boolean }> = [];
    let hard = 0;
    for (let offset = 0; offset < available && hard <= want; offset++) {
      const wraps = c.getScrollbackRowMetadata?.(offset)?.wrapsToNext ?? false;
      if (!wraps) hard++;
      above.push({ text: plainRow((col) => c.getScrollbackCell(offset, col), c.getScrollbackLineLen(offset)), wraps });
    }
    const all = join([...above.reverse(), ...screen]).replace(/\n+$/, "").split("\n");
    return { text: all.slice(-(this.rows + lines)).join("\n"), complete: true };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#hidden = undefined;
    this.core.dispose();
  }
}

/** History, then the screen row by row, then the cursor's place (ghostty-vt `paint_with_reflow`). */
function grid(history: Row[], screen: Row[], cursor: { row: number; col: number }, rows: number, reflow: boolean): string {
  let out = "";
  if (history.length) {
    history.forEach((row, i) => {
      out += row.vt;
      // A soft wrap stays one for a viewer at the source grid: its own wrap continues the line.
      if (i < history.length - 1 && !(reflow && row.wraps)) out += "\r\n";
    });
    // Into the viewer's history, then a clean screen. [hub] hc sends rows + 1
    // line feeds, which leaves a blank line in the viewer's history; `rows` is exact.
    out += "\x1b[0m\r" + "\n".repeat(rows) + "\x1b[H\x1b[2J";
  }
  screen.forEach((row, r) => {
    if (!(r > 0 && reflow && screen[r - 1]!.wraps)) out += `\x1b[${r + 1};1H`;
    out += row.vt;
  });
  return out + `\x1b[${cursor.row + 1};${cursor.col + 1}H`;
}

function blank(c: Cell): boolean {
  return (c.char === 32 || c.char === 0) && !c.chars && c.flags === 0 && c.fgRgb === undefined && c.bgRgb === undefined && !c.linkUri && (c.underlineStyle === undefined || c.underlineStyle === "none");
}

function color(rgb: number, base: number): string {
  const i = MARKER.indexOf(rgb);
  if (i >= 0) {
    if (base === 58) return `58;5;${i}`;
    return String(i < 8 ? base - 8 + i : base + 52 + (i - 8));
  }
  return `${base};2;${(rgb >> 16) & 0xff};${(rgb >> 8) & 0xff};${rgb & 0xff}`;
}

function sgr(c: Cell): string {
  const p: string[] = [];
  if (c.flags & BOLD) p.push("1");
  if (c.flags & FAINT) p.push("2");
  if (c.flags & ITALIC) p.push("3");
  const ul = c.underlineStyle && c.underlineStyle !== "none" ? UNDERLINES[c.underlineStyle] : c.flags & UNDERLINE ? "4" : undefined;
  if (ul) p.push(ul);
  if (c.flags & BLINK) p.push("5");
  if (c.flags & INVERSE) p.push("7");
  if (c.flags & INVISIBLE) p.push("8");
  if (c.flags & STRIKE) p.push("9");
  // 38 and 48: the 16 colors as 30-37 and 90-97 (40-47 and 100-107).
  if (c.fgRgb !== undefined) p.push(color(c.fgRgb, 38));
  if (c.bgRgb !== undefined) p.push(color(c.bgRgb, 48));
  if (ul && c.underlineRgb !== undefined) p.push(color(c.underlineRgb, 58));
  return p.join(";");
}

/** A row as VT from the default pen, back at it after; trailing blanks trimmed when `trim`. */
function encodeRow(get: (col: number) => Cell, cols: number, trim: boolean): string {
  const cells: Cell[] = [];
  for (let col = 0; col < cols; col++) cells.push(get(col));
  let end = cells.length;
  if (trim) while (end > 0 && (blank(cells[end - 1]!) || cells[end - 1]!.width === 0 || cells[end - 1]!.spacerHead)) end--;
  let out = "";
  let pen = "";
  let link = "";
  for (let i = 0; i < end; i++) {
    const c = cells[i]!;
    if (c.width === 0 || c.spacerHead) continue;
    const s = sgr(c);
    if (s !== pen) {
      out += s ? `\x1b[0;${s}m` : "\x1b[0m";
      pen = s;
    }
    const l = c.linkUri ? `${c.linkId ? `id=${c.linkId}` : ""};${c.linkUri}` : "";
    if (l !== link) {
      out += `\x1b]8;${l || ";"}\x1b\\`;
      link = l;
    }
    out += c.chars ?? String.fromCodePoint(c.char || 32);
  }
  if (link) out += "\x1b]8;;\x1b\\";
  if (pen) out += "\x1b[0m";
  return out;
}

function plainRow(get: (col: number) => Cell, cols: number): string {
  let out = "";
  for (let col = 0; col < cols; col++) {
    const c = get(col);
    if (c.width === 0 || c.spacerHead) continue;
    out += c.chars ?? String.fromCodePoint(c.char || 32);
  }
  return out;
}

/** Rows as lines: a soft-wrapped row joins the next; trailing spaces trimmed. */
function join(rows: Array<{ text: string; wraps: boolean }>): string {
  const lines: string[] = [];
  let line = "";
  for (const r of rows) {
    line += r.text;
    if (!r.wraps) {
      lines.push(line.replace(/ +$/, ""));
      line = "";
    }
  }
  if (line) lines.push(line.replace(/ +$/, ""));
  return lines.join("\n");
}

/**
 * Where an unfinished sequence at the end of `b` starts (an escape sequence
 * or a UTF-8 character still arriving), else `b.length`. A string sequence
 * (OSC, DCS, APC) longer than 512 bytes is let through as it is.
 */
export function unfinished(b: Uint8Array): number {
  const n = b.byteLength;
  const floor = Math.max(0, n - 512);
  let esc = -1;
  for (let i = n - 1; i >= floor; i--) {
    if (b[i] === 0x1b) {
      esc = i;
      break;
    }
  }
  if (esc >= 0) {
    if (esc === n - 1) return esc;
    const k = b[esc + 1]!;
    if (k === 0x5b) {
      // CSI: parameters and intermediates, then a final byte.
      for (let i = esc + 2; i < n; i++) if (b[i]! >= 0x40 && b[i]! <= 0x7e) return utf8Tail(b);
      return esc;
    }
    if (k === 0x5d || k === 0x50 || k === 0x5f || k === 0x5e || k === 0x58) {
      // A string ends with BEL (OSC) or ST, whose ESC would be the last one.
      if (k === 0x5d && b.subarray(esc + 2).includes(0x07)) return utf8Tail(b);
      return esc;
    }
    // Charset designations and the like take one more byte.
    if (k >= 0x20 && k <= 0x2f && esc + 2 >= n) return esc;
  }
  return utf8Tail(b);
}

function utf8Tail(b: Uint8Array): number {
  const n = b.byteLength;
  let i = n - 1;
  while (i >= 0 && i >= n - 3 && (b[i]! & 0xc0) === 0x80) i--;
  if (i < 0 || b[i]! < 0xc0) return n;
  const need = b[i]! >= 0xf0 ? 4 : b[i]! >= 0xe0 ? 3 : 2;
  return n - i < need ? i : n;
}

function latin1(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.byteLength; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
