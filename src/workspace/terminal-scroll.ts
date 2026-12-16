// A pane's scrollbar and wheel speed, as herdr-app's terminal view has them
// (src/terminal.rs at a5b0c75000d0):
// - `pane_scrollbars`: a 4 px thumb on a 1 px rail in the theme's `muted`
//   (the rail at 35%), 2 px in from the pane's right edge, in a lane from the
//   grid's last column to that edge (at least 8 px), over the grid's rows only;
//   hidden on the alternate screen, under five columns and when nothing
//   scrolls. A press on the lane beside the thumb moves the thumb there; a drag
//   moves the view. The geometry is Doriterm's scrollbar.ts (its port of the
//   same functions), drawn as Doriterm's terminal-scroll.tsx draws it, without
//   React;
// - `terminal_scroll_speed`: the wheel over the normal screen's history moves
//   that many times as far, as Doriterm's use-wheel-scroll.ts scales it; a
//   wheel the renderer gives a program (mouse reports, the alternate screen)
//   is left as it is.
// The browser's own scrollbar is hidden (Doriterm's styles.css): it would take
// its width from the grid when history appears, and the grid would refit.

import type { WTerm } from "@wterm/dom";
import {
  scrollbarGrabAt,
  scrollbarLane,
  scrollbarRowAt,
  scrollbarThumb,
  scrollRows,
  scrollTopAtRow,
  type ScrollBox,
} from "../../upstream/doriterm/apps/web/src/terminal/scrollbar.ts";

const THUMB_WIDTH = 4;
const THUMB_INSET = 2;
const LANE_MIN = 8;
const MIN_COLS = 5;

const px = (v: string) => parseFloat(v) || 0;

/** The scroll box and where the grid's rows sit, or null before the renderer has rows. */
export function scrollView(wt: WTerm): { box: ScrollBox; alt: boolean; cols: number; padTop: number; lane: number } | null {
  const el = wt.element;
  const bridge = wt.bridge;
  const row = el.querySelector<HTMLElement>(".term-row:not(.term-scrollback-row)");
  const rowHeight = row?.getBoundingClientRect().height ?? 0;
  if (!bridge || rowHeight <= 0) return null;
  const style = getComputedStyle(el);
  const cell = px(el.style.getPropertyValue("--term-cell-width"));
  const textEnd = px(style.borderLeftWidth) + px(style.paddingLeft) + wt.cols * cell;
  return {
    box: {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      rowHeight,
      rows: wt.rows,
      scrollback: bridge.getScrollbackCount(),
    },
    alt: bridge.usingAltScreen(),
    cols: wt.cols,
    padTop: px(style.paddingTop),
    lane: cell > 0 ? scrollbarLane(el.offsetWidth, textEnd, LANE_MIN) : Math.max(px(style.paddingRight), LANE_MIN),
  };
}

export interface ScrollSettings {
  /** `pane_scrollbars`. */
  scrollbars: boolean;
  /** `terminal_scroll_speed`, 0.1 … 5. */
  speed: number;
  /** The theme's `muted`. */
  color: string;
}

/**
 * Draws the scrollbar into `overlay` (a layer over the terminal, its own
 * size) and scales the wheel. `changed()` after output, so the bar follows it.
 */
export function attachScroll(wt: WTerm, overlay: HTMLElement, settings: () => ScrollSettings): { changed(): void; dispose(): void } {
  const el = wt.element;
  el.style.setProperty("scrollbar-width", "none");
  const lane = document.createElement("div");
  lane.dataset.terminalScrollbar = "";
  Object.assign(lane.style, { position: "absolute", right: "0", display: "none", pointerEvents: "auto", touchAction: "none", userSelect: "none" });
  const rail = document.createElement("span");
  Object.assign(rail.style, { position: "absolute", top: "0", bottom: "0", width: "1px", right: `${THUMB_INSET + THUMB_WIDTH / 2 - 0.5}px` });
  const thumb = document.createElement("span");
  thumb.dataset.scrollbarThumb = "";
  Object.assign(thumb.style, { position: "absolute", right: `${THUMB_INSET}px`, width: `${THUMB_WIDTH}px`, borderRadius: `${THUMB_WIDTH / 2}px` });
  lane.append(rail, thumb);
  overlay.append(lane);

  let geometry: { box: ScrollBox; track: number; top: number; length: number } | null = null;
  const draw = () => {
    const s = settings();
    const view = s.scrollbars ? scrollView(wt) : null;
    const track = view ? view.box.rows * view.box.rowHeight : 0;
    const t = view && !view.alt && view.cols >= MIN_COLS ? scrollbarThumb(scrollRows(view.box), track, view.box.rowHeight) : null;
    if (!view || !t) {
      geometry = null;
      lane.style.display = "none";
      return;
    }
    geometry = { box: view.box, track, top: t.top, length: t.length };
    Object.assign(lane.style, { display: "", top: `${view.padTop}px`, width: `${view.lane}px`, height: `${track}px` });
    rail.style.background = s.color;
    rail.style.opacity = "0.35";
    Object.assign(thumb.style, { background: s.color, top: `${t.top}px`, height: `${t.length}px` });
  };
  // One read a frame at most, after it paints: output can come many times a frame.
  let booked = 0;
  const changed = () => {
    if (booked) return;
    booked = requestAnimationFrame(() => {
      booked = 0;
      draw();
    });
  };

  let drag: { pointer: number; grab: number } | null = null;
  const toThumbTop = (top: number) => {
    if (!geometry) return;
    const { box, track } = geometry;
    const rows = scrollRows(box);
    el.scrollTop = scrollTopAtRow(box, scrollbarRowAt(rows.total, rows.len, track, box.rowHeight, top));
  };
  const yIn = (e: PointerEvent) => e.clientY - lane.getBoundingClientRect().top;
  lane.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !geometry) return;
    // The terminal keeps the keyboard and starts no selection under the bar.
    e.preventDefault();
    e.stopPropagation();
    const y = yIn(e);
    const grab = scrollbarGrabAt(geometry.top, geometry.length, y);
    if (y < geometry.top || y >= geometry.top + geometry.length) toThumbTop(y - grab);
    lane.setPointerCapture(e.pointerId);
    drag = { pointer: e.pointerId, grab };
  });
  lane.addEventListener("pointermove", (e) => {
    if (drag?.pointer === e.pointerId) toThumbTop(yIn(e) - drag.grab);
  });
  const end = (e: PointerEvent) => {
    if (drag?.pointer === e.pointerId) drag = null;
  };
  lane.addEventListener("pointerup", end);
  lane.addEventListener("pointercancel", end);

  // Doriterm's use-wheel-scroll.ts: after the renderer's own handler, which takes what goes to a program.
  let lastTop = el.scrollTop;
  let remainder = 0;
  const wheel = (e: WheelEvent) => {
    const speed = settings().speed;
    if (speed === 1) return;
    const mode = e.deltaMode;
    const { deltaX, deltaY } = e;
    if (e.defaultPrevented || !e.cancelable || e.ctrlKey || e.metaKey || e.shiftKey || deltaY === 0 || Math.abs(deltaX) > Math.abs(deltaY) || wt.bridge?.usingAltScreen() !== false) {
      remainder = 0;
      return;
    }
    const top = el.scrollTop;
    const max = el.scrollHeight - el.clientHeight;
    if ((deltaY < 0 && top <= 0) || (deltaY > 0 && top >= max)) {
      remainder = 0;
      return;
    }
    const row = mode === WheelEvent.DOM_DELTA_LINE ? el.querySelector(".term-row:not(.term-scrollback-row)") : null;
    const unit = mode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : (row?.getBoundingClientRect().height ?? 1);
    const target = top + deltaY * unit * speed + (top === lastTop ? remainder : 0);
    const clamped = Math.max(0, Math.min(max, target));
    e.preventDefault();
    el.scrollTop = clamped;
    lastTop = el.scrollTop;
    remainder = clamped - lastTop;
  };
  el.addEventListener("wheel", wheel, { passive: false });
  el.addEventListener("scroll", changed, { passive: true });
  const resize = new ResizeObserver(changed);
  resize.observe(el);
  changed();
  return {
    changed,
    dispose() {
      cancelAnimationFrame(booked);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", changed);
      resize.disconnect();
      lane.remove();
    },
  };
}
