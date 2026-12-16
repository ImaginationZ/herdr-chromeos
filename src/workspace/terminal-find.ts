// herdr-app's find bar (`terminal.search`; src/terminal.rs at a5b0c75000d0,
// `open_search`, `queue_search_navigation`, `close_search`, and its render):
// - a bar at the terminal's top right, 8 px in, at most 460 px wide, in the
//   theme's popover with its border: the field, the count ("Searching…" is
//   not needed: the search is synchronous), ↑, ↓ and ×;
// - each terminal keeps its query; opening again selects it;
// - Enter and ↑ go to the next match, which is older (the first one the
//   newest), Shift+Enter and ↓ to the previous, wrapping (vt.rs
//   `search_navigate`); the count reads "N matches" until one is chosen, then
//   "i / N", the newest being 1; "No matches";
// - every match in view is marked in the theme's accent at 28%, the chosen
//   one at 55%, without touching the selection; Escape in the field, or ×,
//   closes the bar and gives the terminal the keyboard back.
// Matches are found by Doriterm's find.ts (wrapped rows joined; smart case:
// a capital letter in the query makes it case-sensitive).

import type { WTerm } from "@wterm/dom";
import { findMatches, stepMatch, type FindMatch } from "../../upstream/doriterm/apps/web/src/terminal/find.ts";
import type { CellSource } from "../../upstream/doriterm/apps/web/src/terminal/links.ts";
import { scrollTopAtRow } from "../../upstream/doriterm/apps/web/src/terminal/scrollbar.ts";
import { scrollView } from "./terminal-scroll.ts";

export interface FindColors {
  foreground: string;
  muted: string;
  popover: string;
  border: string;
  input: string;
  hover: string;
  accent: string;
}

/** Each terminal's query, kept while the window is open (herdr-app keeps its find field per view). */
const queries = new Map<string, string>();

export class TerminalFind {
  readonly bar: HTMLElement;
  readonly #wt: WTerm;
  readonly #overlay: HTMLElement;
  readonly #address: string;
  readonly #colors: () => FindColors;
  readonly #field: HTMLInputElement;
  readonly #label: HTMLElement;
  readonly #marks: HTMLElement;
  readonly #onClose: () => void;
  #matches: FindMatch[] = [];
  /** The chosen match, as an index into the matches oldest first; null until Enter or an arrow. */
  #current: number | null = null;
  #open = false;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(wt: WTerm, overlay: HTMLElement, address: string, colors: () => FindColors, onClose: () => void) {
    this.#wt = wt;
    this.#overlay = overlay;
    this.#address = address;
    this.#colors = colors;
    this.#onClose = onClose;
    this.#marks = document.createElement("div");
    Object.assign(this.#marks.style, { position: "absolute", inset: "0", pointerEvents: "none" });
    this.bar = document.createElement("div");
    this.bar.dataset.findBar = address;
    Object.assign(this.bar.style, {
      position: "absolute", top: "8px", right: "8px", left: "8px", marginLeft: "auto", maxWidth: "460px", minHeight: "38px",
      display: "none", alignItems: "center", justifyContent: "flex-end", overflow: "hidden", padding: "0 4px", boxSizing: "border-box",
      borderRadius: "6px", borderWidth: "1px", borderStyle: "solid", pointerEvents: "auto", zIndex: "2",
      boxShadow: "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)", fontSize: "14px",
    });
    // A press on the bar reaches neither the terminal nor the pane.
    this.bar.addEventListener("mousedown", (e) => e.stopPropagation());
    this.#field = document.createElement("input");
    this.#field.type = "text";
    this.#field.spellcheck = false;
    this.#field.setAttribute("aria-label", "Find");
    this.#field.dataset.findField = "";
    Object.assign(this.#field.style, {
      flex: "1 1 auto", minWidth: "48px", height: "28px", padding: "0 8px", borderRadius: "4px", borderWidth: "1px", borderStyle: "solid",
      outline: "none", font: "inherit", boxSizing: "border-box",
    });
    this.#field.addEventListener("input", () => this.#query(this.#field.value));
    this.#field.addEventListener("keydown", (e) => {
      // The field's keys are its own: none reaches the window's keys or the terminal.
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.#step(e.shiftKey ? 1 : -1);
      }
    });
    this.#label = document.createElement("div");
    this.#label.dataset.findCount = "";
    Object.assign(this.#label.style, { flex: "0 1 auto", minWidth: "0", paddingLeft: "8px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", fontSize: "12px" });
    const button = (text: string, name: string, act: () => void) => {
      const b = document.createElement("div");
      b.textContent = text;
      b.dataset.findButton = name;
      b.setAttribute("role", "button");
      Object.assign(b.style, { flex: "none", marginLeft: "4px", width: "26px", height: "26px", display: "flex", alignItems: "center", justifyContent: "center", borderRadius: "4px", cursor: "pointer" });
      b.addEventListener("mouseenter", () => (b.style.background = this.#colors().hover));
      b.addEventListener("mouseleave", () => (b.style.background = ""));
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", act);
      return b;
    };
    this.bar.append(
      this.#field,
      this.#label,
      button("↑", "up", () => (this.#step(-1), this.#field.focus())),
      button("↓", "down", () => (this.#step(1), this.#field.focus())),
      button("×", "close", () => this.close()),
    );
    overlay.append(this.#marks, this.bar);
  }

  get isOpen(): boolean {
    return this.#open;
  }

  /** `terminal.search`: opens the bar, or selects its query again when it is open. */
  open(): void {
    const c = this.#colors();
    Object.assign(this.bar.style, { display: "flex", background: c.popover, borderColor: c.border, color: c.foreground });
    Object.assign(this.#field.style, { background: c.input, borderColor: c.border, color: c.foreground, caretColor: c.foreground });
    this.#label.style.color = c.muted;
    const reopening = !this.#open;
    this.#open = true;
    if (reopening) {
      this.#field.value = queries.get(this.#address) ?? "";
      this.#current = null;
      this.#search();
    }
    this.#field.focus();
    this.#field.select();
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.bar.style.display = "none";
    this.#matches = [];
    this.#current = null;
    this.#marks.replaceChildren();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#onClose();
  }

  /** The cells changed (output, a resize) or the view moved: matches are read again, at most every 200 ms. */
  changed(scrolled = false): void {
    if (!this.#open) return;
    if (scrolled) return this.#paint();
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      if (this.#open) this.#search();
    }, 200);
  }

  dispose(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.bar.remove();
    this.#marks.remove();
  }

  #query(q: string): void {
    queries.set(this.#address, q);
    this.#current = null;
    this.#search();
  }

  #search(): void {
    const core = this.#wt.bridge as unknown as CellSource | null;
    const before = this.#current === null ? null : this.#matches[this.#current];
    this.#matches = core ? findMatches(core, this.#field.value) : [];
    // The chosen match stays chosen while output moves it; gone, the choice is dropped.
    if (before) {
      const same = this.#matches.findIndex((m) => m.row === before.row && m.runs[0]?.start === before.runs[0]?.start);
      this.#current = same === -1 ? null : same;
    }
    this.#paint();
  }

  #step(direction: 1 | -1): void {
    if (this.#field.value === "") return;
    this.#current = stepMatch(this.#matches.length, this.#current, direction);
    this.#reveal();
    this.#paint();
  }

  #reveal(): void {
    const m = this.#current === null ? undefined : this.#matches[this.#current];
    const view = scrollView(this.#wt);
    if (!m || !view) return;
    const top = Math.floor(view.box.scrollTop / view.box.rowHeight);
    if (m.row >= top && m.row < top + view.box.rows) return;
    this.#wt.element.scrollTop = scrollTopAtRow(view.box, m.row - Math.floor(view.box.rows / 2));
  }

  #paint(): void {
    const n = this.#matches.length;
    this.#label.textContent = this.#field.value === "" ? "" : n === 0 ? "No matches" : this.#current === null ? `${n} matches` : `${n - this.#current} / ${n}`;
    this.#label.style.display = this.#label.textContent ? "" : "none";
    const view = scrollView(this.#wt);
    const row = this.#wt.element.querySelector<HTMLElement>(".term-row:not(.term-scrollback-row)");
    const cell = parseFloat(this.#wt.element.style.getPropertyValue("--term-cell-width")) || 0;
    if (!view || !row || cell <= 0) return void this.#marks.replaceChildren();
    const rows = row.getBoundingClientRect();
    const origin = this.#overlay.getBoundingClientRect();
    const top = Math.floor(view.box.scrollTop / view.box.rowHeight);
    const accent = this.#colors().accent;
    const marks: HTMLElement[] = [];
    this.#matches.forEach((m, i) => {
      for (const run of m.runs) {
        if (run.row < top - 1 || run.row > top + view.box.rows) continue;
        const mark = document.createElement("span");
        mark.dataset.findMatch = i === this.#current ? "current" : "";
        Object.assign(mark.style, {
          position: "absolute", background: accent, opacity: i === this.#current ? "0.55" : "0.28",
          left: `${rows.left - origin.left + run.start * cell}px`, top: `${rows.top - origin.top + (run.row - view.box.scrollback) * rows.height}px`,
          width: `${(run.end - run.start) * cell}px`, height: `${rows.height}px`,
        });
        marks.push(mark);
      }
    });
    this.#marks.replaceChildren(...marks);
  }
}
