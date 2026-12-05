// The "gpui-base" module the mods import, for the DOM: `h_flex`, `v_flex`,
// `Button`, `Scrollbar` (horizontal), `ScrollHandle` (api/gpui-kit.d.ts at
// herdr-app a5b0c75000d0, `declare module "gpui-base"`).

import { config, element } from "./element.js";
import { currentCopy } from "./host.js";

/** A row with its children centered on the cross axis (vendor/gpui-kit/crates/base/src/styled.rs:105). */
export const h_flex = () => element("div").flex().flex_row().items_center();

/** A column; children stretch across (no cross-axis alignment, styled.rs:113). */
export const v_flex = () => element("div").flex().flex_col();

/** `Button.new(id)`: activation and focus, no styling of its own. */
export const Button = { new: (id) => element("button").id(String(id)) };

/**
 * `Scrollbar.horizontal(id)`: a bar for the scroll area with the same id, filling
 * the box it is put in. Shown while the pointer is over the area's parent and the
 * area overflows (the theme's "hover" mode), dragged or clicked to scroll.
 */
export const Scrollbar = {
  horizontal(id) {
    return element("scrollbar", id);
  },
};

// The bar is wired after mount, when the area it drives exists (element.js afterMount).
const wireBar = (bar, root, id) => {
  const area = root.querySelector(`[data-gk-id="${CSS.escape(id)}"]`);
  if (!area) return console.warn(`Scrollbar: no scroll area "${id}"`);
  bar.style.pointerEvents = "auto";
  const thumb = document.createElement("div");
  Object.assign(thumb.style, { position: "absolute", top: "2px", bottom: "2px", borderRadius: "3px",
    background: "#ffffff38", transition: "opacity 120ms" });
  bar.replaceChildren(thumb);
  const update = () => {
    const over = area.scrollWidth > area.clientWidth + 1;
    const w = bar.clientWidth * (area.clientWidth / area.scrollWidth);
    thumb.style.width = `${w}px`;
    thumb.style.left = `${(bar.clientWidth - w) * (area.scrollLeft / Math.max(1, area.scrollWidth - area.clientWidth))}px`;
    bar.style.display = over ? "block" : "none";
  };
  const host = bar.parentElement;
  const show = (on) => (thumb.style.opacity = on ? "1" : "0");
  show(host.matches(":hover"));
  host.addEventListener("pointerenter", () => show(true));
  host.addEventListener("pointerleave", () => show(false));
  area.addEventListener("scroll", update);
  thumb.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    const [x0, s0] = [e.clientX, area.scrollLeft];
    const move = (m) => (area.scrollLeft = s0 + (m.clientX - x0) * (area.scrollWidth / bar.clientWidth));
    addEventListener("pointermove", move);
    addEventListener("pointerup", () => removeEventListener("pointermove", move), { once: true });
  });
  new ResizeObserver(update).observe(area);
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
