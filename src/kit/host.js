// The host half of herdr-shell, for the DOM: mod copies, the phase a call
// runs in, and when a copy renders again. gpui-kit API implemented here:
// `Context` (notify, stop_propagation, propagate, focus_handle, spawn, sleep,
// timer.after, timer.every, write_to_clipboard, read_from_clipboard) and
// `FocusHandle` (focus, is_focused, release), as api/gpui-kit.d.ts declares
// them at herdr-app a5b0c75000d0. The View lifecycle follows herdr-shell:
// `init(props, cx)` once, `render(cx)` on `cx.notify()` or when a herdr value
// the copy read changes (src/mods.rs `LiveReads`: reads in callbacks count,
// kept until the copy unloads).

import { materialize, afterMount, beforeUnmount } from "./element.js";

let current = null; // { copy, phase, event }

/** The copy whose code is running, or null. The herdr module reads it for props() and live reads. */
export const currentCopy = () => current?.copy ?? null;
export const currentPhase = () => current?.phase ?? null;

/** Runs `fn` as `copy`, in `phase` ("init", "render", "event", "task"), with the DOM event a handler answers. */
export function within(copy, phase, fn, event = null) {
  const saved = current;
  current = { copy, phase, event };
  try {
    return fn();
  } catch (error) {
    copy.errors.push(error);
    console.error(`mod ${copy.name}:`, error);
  } finally {
    current = saved;
  }
}

const copies = new Set();

// A render that read `window.viewport_size()` draws again when the window's size changes.
if (typeof addEventListener === "function") addEventListener("resize", () => invalidate((copy) => copy.readsViewport));

/**
 * Re-renders every copy for which `test(copy)` holds (a live read changed, or everything).
 * @param {(copy: any) => boolean} [test]
 */
export function invalidate(test = () => true) {
  for (const copy of copies) if (test(copy)) schedule(copy);
}

// A render waits for a task of its own, as GPUI's next frame does, so the commands a
// handler or a render queued (herdr.run: microtasks) have landed when it reads the model.
function schedule(copy) {
  if (copy.pending || copy.closed) return;
  copy.pending = true;
  setTimeout(() => {
    copy.pending = false;
    if (!copy.closed) renderCopy(copy);
  });
}

class FocusHandle {
  constructor(copy) {
    this.copy = copy;
    this.element = null; // the DOM node of the element that tracks it, set at mount
    this.wanted = false; // focus() before the element exists: applied at mount
  }
  focus() {
    this.wanted = true;
    if (this.element?.isConnected) this.element.focus({ preventScroll: true });
  }
  is_focused() {
    return Boolean(this.element && this.element === document.activeElement);
  }
  release() {
    this.element = null;
    return true;
  }
}

function context(copy) {
  const cx = {
    notify() {
      if (currentPhase() === "render") throw new Error("cx.notify() during render is a loop");
      schedule(copy);
    },
    stop_propagation() {
      current?.event?.stopPropagation();
      if (current?.event) current.event.gkStopped = true;
    },
    propagate() {},
    focus_handle: () => new FocusHandle(copy),
    spawn(body) {
      let done = false;
      let cancelled = false;
      Promise.resolve()
        .then(() => !cancelled && within(copy, "task", () => body(cx)))
        .catch((error) => console.error(`mod ${copy.name} task:`, error))
        .finally(() => (done = true));
      return { cancel: () => void (cancelled = true), is_done: () => done };
    },
    sleep: (ms = 0) => new Promise((ok) => setTimeout(ok, ms)),
    timer: {
      after(ms, handler) {
        const id = setTimeout(() => within(copy, "task", () => handler(cx)), ms);
        copy.timers.add(id);
        return { cancel: () => clearTimeout(id), is_done: () => !copy.timers.has(id) };
      },
      every(ms, handler) {
        let id;
        const tick = () => {
          within(copy, "task", () => handler(cx));
          if (!copy.closed) id = setTimeout(tick, ms);
        };
        id = setTimeout(tick, ms);
        return { cancel: () => clearTimeout(id), is_done: () => false };
      },
    },
    write_to_clipboard: (text) => void navigator.clipboard?.writeText(text).catch(() => {}),
    read_from_clipboard: () => undefined,
  };
  return cx;
}

/**
 * Mounts one copy of a mod: `View` is the mod's default export, `container` the
 * block (or overlay slot) it fills. Returns the copy, with `errors`, `renders` and `close()`.
 */
export function mountCopy(container, View, { name, props }) {
  const copy = {
    name, props, container, reads: new Set(), errors: [], renders: 0, timers: new Set(),
    state: new Map(), // per element id path: last size, scroll offsets (what GPUI keys by element id)
    pending: false, closed: false,
    close() {
      copy.closed = true;
      for (const id of copy.timers) clearTimeout(id);
      beforeUnmount(copy);
      container.replaceChildren();
      copies.delete(copy);
    },
  };
  copy.cx = context(copy);
  copies.add(copy);
  within(copy, "init", () => {
    copy.view = new View(props);
    copy.view.init?.(props, copy.cx);
  });
  renderCopy(copy);
  return copy;
}

function renderCopy(copy) {
  const tree = within(copy, "render", () => copy.view.render(copy.cx));
  if (tree === undefined) return;
  copy.renders++;
  beforeUnmount(copy);
  const node = within(copy, "render", () => materialize(tree, copy));
  if (!node) return;
  copy.container.replaceChildren(node);
  afterMount(copy);
}

/** `View`: the base class every mod's default export extends. */
export class View {
  constructor(props) {
    this.props = props;
  }
}
