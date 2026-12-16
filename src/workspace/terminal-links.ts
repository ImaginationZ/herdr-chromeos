// Terminal links, as herdr-app opens them (src/terminal.rs at a5b0c75000d0,
// `link_at`, `click_link`, `link_mods`): with Ctrl held (and no Alt, Shift
// or Search), the link under the pointer is underlined, and a click with it
// opens the link instead of reaching the program or starting a selection.
// Links are found in the cells by Doriterm's links.ts (`linkAt`): OSC 8
// hyperlinks and plain URLs, wrapped rows joined; only http, https and mailto
// open, in a new browser tab. Every machine is remote to the app, so a file
// path opens nothing, as a remote path has no opener in herdr-app; the
// drawing follows Doriterm's terminal-links.tsx, without React.

import type { WTerm } from "@wterm/dom";
import { linkAt, type CellSource, type TerminalLink } from "../../upstream/doriterm/apps/web/src/terminal/links.ts";

/** herdr-app's `link_mods` off macOS: Ctrl alone of the modifiers. */
export const linkKey = (e: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }) => e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;

function grid(wt: WTerm): { box: DOMRect; cell: number } | null {
  const row = wt.element.querySelector<HTMLElement>(".term-row:not(.term-scrollback-row)");
  const cell = parseFloat(wt.element.style.getPropertyValue("--term-cell-width")) || 0;
  if (!row || cell <= 0) return null;
  const box = row.getBoundingClientRect();
  return box.height > 0 ? { box, cell } : null;
}

/** The link under a point; the second half of a wide glyph reads the glyph's own cell. */
export function linkUnder(wt: WTerm, x: number, y: number): TerminalLink | null {
  const core = wt.bridge as unknown as CellSource | null;
  const g = grid(wt);
  if (!core || !g) return null;
  const col = Math.floor((x - g.box.left) / g.cell);
  if (col < 0 || col >= wt.cols) return null;
  const row = core.getScrollbackCount() + Math.floor((y - g.box.top) / g.box.height);
  const link = linkAt(core, { row, col }) ?? (col > 0 ? linkAt(core, { row, col: col - 1 }) : null);
  return link && link.href !== null ? link : null;
}

/** Wires one terminal; `overlay` is a layer over it, its own size, for the underline. */
export function attachLinks(wt: WTerm, overlay: HTMLElement, color: () => string): () => void {
  const el = wt.element;
  let pointer: { x: number; y: number } | null = null;
  let lines: HTMLElement[] = [];
  const clear = () => {
    for (const l of lines) l.remove();
    lines = [];
    el.style.cursor = "";
  };
  const show = (held: boolean) => {
    clear();
    const link = held && pointer ? linkUnder(wt, pointer.x, pointer.y) : null;
    const g = link ? grid(wt) : null;
    if (!link || !g) return;
    const origin = overlay.getBoundingClientRect();
    const history = (wt.bridge as unknown as CellSource).getScrollbackCount();
    for (const run of link.runs) {
      const line = document.createElement("span");
      line.dataset.linkUnderline = "";
      Object.assign(line.style, {
        position: "absolute", height: "1px", pointerEvents: "none", background: color(),
        left: `${g.box.left - origin.left + run.start * g.cell}px`,
        top: `${g.box.top - origin.top + (run.row - history + 1) * g.box.height - 2}px`,
        width: `${(run.end - run.start) * g.cell}px`,
      });
      overlay.append(line);
      lines.push(line);
    }
    el.style.cursor = "pointer";
  };
  const onMove = (e: PointerEvent) => {
    pointer = e.pointerType === "touch" ? null : { x: e.clientX, y: e.clientY };
    show(linkKey(e));
  };
  const onKey = (e: KeyboardEvent) => show(linkKey(e));
  const onLeave = () => {
    pointer = null;
    show(false);
  };
  // A press that opens a link starts no selection and reaches neither the program nor wterm's own anchors.
  const onDown = (e: MouseEvent) => {
    if (e.button !== 0 || !linkKey(e) || !linkUnder(wt, e.clientX, e.clientY)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const onClick = (e: MouseEvent) => {
    if (e.button !== 0 || !linkKey(e)) return;
    const link = linkUnder(wt, e.clientX, e.clientY);
    if (!link?.href) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    window.open(link.href, "_blank", "noopener,noreferrer");
  };
  // wterm draws an OSC 8 link as an anchor: a plain or middle click must not open it unasked.
  const onAnchor = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest("a") && el.contains(e.target)) e.preventDefault();
  };
  const onScroll = () => show(false);
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerleave", onLeave);
  el.addEventListener("mousedown", onDown, true);
  el.addEventListener("click", onClick, true);
  el.addEventListener("click", onAnchor);
  el.addEventListener("auxclick", onAnchor, true);
  el.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("keydown", onKey);
  window.addEventListener("keyup", onKey);
  return () => {
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerleave", onLeave);
    el.removeEventListener("mousedown", onDown, true);
    el.removeEventListener("click", onClick, true);
    el.removeEventListener("click", onAnchor);
    el.removeEventListener("auxclick", onAnchor, true);
    el.removeEventListener("scroll", onScroll);
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("keyup", onKey);
    clear();
  };
}
