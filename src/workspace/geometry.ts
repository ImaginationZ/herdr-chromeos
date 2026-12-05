// The layout's geometry, without drawing: herdr-app src/window/pane_size.rs
// at a5b0c75000d0 (pane frames, gaps, separators, weights, a pane's grid
// box), and from src/window.rs `nearest` and `remember_pane` (pane.go),
// `resizable_divider`, `drag_to` (a divider dragged or a pane resized from
// the keyboard) and `resize_pane`'s search for the divider. Bounds are CSS
// pixels in the page, as GPUI's are in the window.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import * as L from "../herdr/layout.ts";
import type { Node } from "../herdr/layout.ts";

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Line {
  width: number;
  color: string;
}
export interface Header {
  content: { mod?: string; props?: unknown } | string;
  reveal?: string;
  height?: number;
  position?: string;
  program_background?: boolean;
}
export interface PaneFrame {
  header?: Header;
  background?: unknown;
  shadow?: string;
  border?: Line;
  focus?: Line;
  focus_lone?: boolean;
  veil?: number;
  radius?: number;
  corners?: { radii: [number, number, number, number]; outside: string };
  gap?: number;
  lone?: boolean;
}

/** Herdr's header height when a layout gives none (src/layout.rs HEADER_HEIGHT). */
export const HEADER_HEIGHT = 30;

export const nodeBorder = (n: Node, focused: boolean): Line | null =>
  (focused ? (n.focus?.border as Line | undefined) : undefined) ?? (n.border as Line | undefined) ?? null;

/** `(vertical, horizontal)`: a number is both, `[y, x]` each. */
export function padding(n: Node): [number, number] {
  const p = n.padding;
  if (typeof p === "number") return [p, p];
  if (Array.isArray(p) && p.length === 2) return [Number(p[0]) || 0, Number(p[1]) || 0];
  return [0, 0];
}

export const headerHeight = (h: Header): number => h.height ?? HEADER_HEIGHT;
export const headerHover = (h: Header): boolean => h.reveal === "hover";
export const headerBottom = (h: Header): boolean => h.position === "bottom";
export const gap = (n: Node, frame: PaneFrame | null): number => (n.gap as number | undefined) ?? frame?.gap ?? 0;
export const separatorWidth = (n: Node, g: number): number => g + ((n.divider?.width as number | undefined) ?? 0);

/** A child's flex share: 0 for a fixed size, its weight, else 1. */
export function weight(n: Node): number {
  const s = n.size;
  if (s && typeof s.px === "number") return 0;
  if (s && typeof s.weight === "number") return s.weight;
  return 1;
}

/** How a framed tab's panes are drawn: framed when split, or always with `lone`. */
export class TabFrame {
  private constructor(readonly style: PaneFrame, private readonly showFocus: boolean) {}

  /** `panes`: how many the tab has; `shown`: the tree on screen (its root, or the zoomed pane). */
  static of(style: PaneFrame, panes: number, shown: Node): TabFrame | null {
    const split = panes > 1;
    if (!(style.lone || split)) return null;
    return new TabFrame(style, (style.focus_lone ?? true) || (split && !L.isPane(shown)));
  }

  border(focused: boolean): Line | null {
    if (focused && this.showFocus) return this.style.focus ?? this.style.border ?? null;
    return this.style.border ?? null;
  }
}

const inset = (s: { width: number; height: number }, x: number, y: number) => ({ width: Math.max(0, s.width - x), height: Math.max(0, s.height - y) });

/** Flex shares after fixed siblings, gaps and min/max constraints (pane_size.rs `shares`). */
export function shares(children: Node[], available: number): number[] {
  const sizes = children.map(() => 0);
  let pending: number[] = [];
  let left = available;
  children.forEach((n, i) => {
    if (n.size && typeof n.size.px === "number") {
      sizes[i] = Math.min(Math.max(n.size.px, n.min ?? 0), n.max ?? Infinity);
      left -= sizes[i]!;
    } else pending.push(i);
  });
  const totalWeight = Math.max(pending.reduce((s, i) => s + weight(children[i]!), 0), Number.EPSILON);
  const initialFree = Math.max(left, 0);
  while (pending.length) {
    const total = Math.max(pending.reduce((s, i) => s + weight(children[i]!), 0), Number.EPSILON);
    const free = Math.min(Math.max(left, 0), initialFree * (total / totalWeight));
    const violations: [number, number][] = [];
    for (const i of pending) {
      const n = children[i]!;
      const share = (free * weight(n)) / total;
      sizes[i] = Math.max(Math.min(share, n.max ?? Infinity), n.min ?? 0);
      violations.push([i, sizes[i]! - share]);
    }
    const totalViolation = violations.reduce((s, [, v]) => s + v, 0);
    if (totalViolation === 0) break;
    for (const [i, v] of violations) {
      if ((totalViolation > 0 && v <= 0) || (totalViolation < 0 && v >= 0)) continue;
      left -= sizes[i]!;
      pending = pending.filter((j) => j !== i);
    }
  }
  return sizes;
}

function blockBounds(n: Node, b: Bounds, target: string, frame: PaneFrame | null, focused: Set<string>): Bounds | null {
  if (n.hidden) return null;
  const border = nodeBorder(n, focused.has(n.id))?.width ?? 0;
  let x = b.x + border;
  let y = b.y + border;
  if (n.type === "block") return n.id === target ? { x, y, ...inset(b, 2 * border, 2 * border) } : null;
  const [py, px] = padding(n);
  x += px;
  y += py;
  const size = inset(b, 2 * (px + border), 2 * (py + border));
  if (n.type === "row" || n.type === "column") {
    const row = n.type === "row";
    const kids = L.children(n).filter((c) => !c.hidden);
    const sep = separatorWidth(n, gap(n, frame));
    const available = (row ? size.width : size.height) - sep * Math.max(0, kids.length - 1);
    const spans = shares(kids, available);
    for (let i = 0; i < kids.length; i++) {
      const span = spans[i]!;
      const cb = row ? { x, y, width: span, height: size.height } : { x, y, width: size.width, height: span };
      const found = blockBounds(kids[i]!, cb, target, frame, focused);
      if (found) return found;
      if (row) x += span + sep;
      else y += span + sep;
    }
    return null;
  }
  if (n.type === "stack") {
    const h = n.header as Header | undefined;
    const height = h ? headerHeight(h) : 0;
    if (h && !headerBottom(h)) y += height;
    const kids = L.children(n).filter((c) => !c.hidden);
    const active = kids.find((c) => c.id === n.active) ?? kids[0];
    return active ? blockBounds(active, { x, y, ...inset(size, 0, height) }, target, frame, focused) : null;
  }
  return null;
}

/** The box a pane's terminal gets in a `size` tab area (pane_size.rs `pane_size`). */
export function paneSize(n: Node, size: { width: number; height: number }, target: string, frame: TabFrame | null, focused: Set<string>): { width: number; height: number } | null {
  const b = blockBounds(n, { x: 0, y: 0, ...size }, target, frame?.style ?? null, focused);
  const t = b && L.find(n, target);
  if (!b || !t) return null;
  const [py, px] = padding(t);
  let s = inset(b, 2 * px, 2 * py);
  if (frame && L.isPane(t)) {
    const border = frame.border(focused.has(t.id))?.width ?? 0;
    const h = frame.style.header && !headerHover(frame.style.header) ? headerHeight(frame.style.header) : 0;
    s = inset(s, 2 * border, 2 * border + h);
  }
  return s;
}

// ---- pane.go (window.rs `remember_pane`, `nearest`) ------------------------

export function rememberPane(history: string[], id: string): void {
  if (history.at(-1) === id) return;
  const i = history.indexOf(id);
  if (i >= 0) history.splice(i, 1);
  history.push(id);
}

const right = (b: Bounds) => b.x + b.width;
const bottom = (b: Bounds) => b.y + b.height;

/** The most recently focused pane along the nearest edge; unvisited ones by overlap, then layout order. */
export function nearest(cur: Bounds, dir: string, candidates: [string, Bounds][], history: string[]): string | null {
  const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(Math.min(a1, b1) - Math.max(a0, b0), 0);
  const cmp = (a: number, b: number) => (Math.abs(a - b) < 1 ? 0 : a < b ? -1 : 1);
  let best: [number, number | null, number, string] | null = null;
  for (const [id, r] of candidates) {
    let g: number, ov: number;
    if (dir === "left") [g, ov] = [cur.x - right(r), overlap(cur.y, bottom(cur), r.y, bottom(r))];
    else if (dir === "right") [g, ov] = [r.x - right(cur), overlap(cur.y, bottom(cur), r.y, bottom(r))];
    else if (dir === "up") [g, ov] = [cur.y - bottom(r), overlap(cur.x, right(cur), r.x, right(r))];
    else [g, ov] = [r.y - bottom(cur), overlap(cur.x, right(cur), r.x, right(r))];
    if (!(g > -2 && ov > 0)) continue;
    const i = history.indexOf(id);
    const next: [number, number | null, number, string] = [g, i < 0 ? null : i, ov, id];
    if (!best) {
      best = next;
      continue;
    }
    // Rust's Option ordering: None < Some; a larger position is more recent.
    const recency = (a: number | null, b: number | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1);
    const order = cmp(next[0], best[0]) || recency(best[1], next[1]) || cmp(best[2], next[2]);
    if (order < 0) best = next;
  }
  return best ? best[3] : null;
}

// ---- dividers (window.rs `resizable_divider`, `drag_to`, `resize_pane`) -------

export type DividerResize = "before" | "after" | "both";

const fixed = (n: Node) => Boolean(n.size && typeof n.size.px === "number");

/** The two visible children around divider `index`, and which of them takes the drag. */
export function resizableDivider(node: Node, index: number): [Node, Node, DividerResize] | null {
  if (node.resizable === false) return null;
  const visible = L.children(node).filter((c) => !c.hidden);
  const a = visible[index];
  const b = visible[index + 1];
  if (!a || !b) return null;
  return [a, b, fixed(a) ? "before" : fixed(b) ? "after" : "both"];
}

/**
 * The sizes a divider between `a` and `b` gets with the pointer at `p` (along
 * the axis), or null when the two are squeezed too far to move.
 */
export function dragSizes(a: Node, b: Node, resize: DividerResize, ba: Bounds, bb: Bounds, axis: "row" | "column", p: number, zoom = 1): { a?: L.Size; b?: L.Size } | null {
  const row = axis === "row";
  const start = (row ? ba.x : ba.y) / zoom;
  const la = (row ? ba.width : ba.height) / zoom;
  const lb = (row ? bb.width : bb.height) / zoom;
  p /= zoom;
  const total = la + lb;
  if (total <= 48) return null;
  let next = Math.min(Math.max(p - start, 24), total - 24);
  if (typeof a.min === "number") next = Math.max(next, a.min);
  if (typeof a.max === "number") next = Math.min(next, a.max);
  next = Math.min(next, total - 24);
  if (resize === "before") return { a: { px: Math.round(next) } };
  if (resize === "after") return { b: { px: Math.round(total - next) } };
  const wa = a.size && typeof a.size.weight === "number" ? a.size.weight : 1;
  const wb = b.size && typeof b.size.weight === "number" ? b.size.weight : 1;
  const sum = wa + wb;
  return { a: { weight: (sum * next) / total }, b: { weight: (sum * (total - next)) / total } };
}

/**
 * The divider `pane.resize` moves: the nearest one along `dir`'s axis on the
 * pane's path, as `{container, index, a}` (the child before it), or null when
 * nothing is split that way. Throws on a bad direction.
 */
export function resizeTarget(root: Node, pane: string, dir: string): { container: string; index: number; a: string; axis: "row" | "column"; sign: number } | null {
  const by: Record<string, ["row" | "column", number]> = { left: ["row", -1], right: ["row", 1], up: ["column", -1], down: ["column", 1] };
  const d = by[dir];
  if (!d) throw new Error(`direction must be left, right, up or down, not ${JSON.stringify(dir)}`);
  const [ax, sign] = d;
  const path = L.pathTo(root, pane);
  if (!path) throw new Error(`no pane ${JSON.stringify(pane)}`);
  for (let i = path.length - 2; i >= 0; i--) {
    const node = L.find(root, path[i]!);
    if (!node || node.type !== ax || node.resizable === false) continue;
    const shown = L.children(node).filter((c) => !c.hidden);
    if (shown.length < 2) continue;
    const idx = shown.findIndex((c) => c.id === path[i + 1]);
    if (idx < 0) continue;
    const index = sign > 0 ? (idx + 1 < shown.length ? idx : idx - 1) : idx > 0 ? idx - 1 : idx;
    return { container: node.id, index, a: shown[index]!.id, axis: ax, sign };
  }
  return null;
}

/** The window's margin a popup snaps to (window.rs `position_popup`). */
export const POPUP_MARGIN = 8;

/**
 * Where a popup's top-left corner goes (window.rs `position_popup`: GPUI's
 * `anchored()` at the point, kept 8 px from the top and left, with
 * `snap_to_window_with_margin(8)`). A body that would cross the window's
 * right or bottom edge moves back until it ends 8 px inside; one wider or
 * taller than the window keeps 8 px at its left or top. A body that fits
 * does not move, even within 8 px of the edge. It never flips to the other
 * side of the point: GPUI's flip (`SwitchAnchor`) is not the popup's mode.
 */
export function placePopup(at: { x: number; y: number }, size: { width: number; height: number }, viewport: { width: number; height: number }): { x: number; y: number } {
  const m = POPUP_MARGIN;
  const axis = (p: number, len: number, full: number) => {
    let v = Math.max(m, p);
    if (v + len > full) v -= v + len - full + m;
    if (v < 0) v = m;
    return v;
  };
  return { x: Math.round(axis(at.x, size.width, viewport.width)), y: Math.round(axis(at.y, size.height, viewport.height)) };
}
