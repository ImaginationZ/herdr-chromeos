// Port of herdr-app src/layout.rs at a5b0c75000d0: the layout tree of blocks
// (a terminal, a mod, the active tab) and containers (row, column, stack),
// and the tree operations the model and the layout commands use. A node is
// its JSON form (`{id, type, content | children, size, hidden, ...}`), as
// layouts/*.json and the herdr-app document hold it; the operations change
// it in place, as the Rust does through `&mut Node`.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
// deno-lint-ignore no-explicit-any
export type Node = { id: string; type: string; [k: string]: any };
export type Axis = "row" | "column";
export type Size = { px: number } | { weight: number };

const CONTAINERS = new Set(["row", "column", "stack"]);

export function block(id: string, content: Record<string, unknown>): Node {
  return { id, type: "block", content };
}

export function container(id: string, axis: Axis, children: Node[]): Node {
  return { id, type: axis, children };
}

/** `Content::Terminal`: serde's untagged order puts it first, so any `terminal` string wins. */
export function terminalOf(n: Node | undefined | null): string | null {
  const c = n?.type === "block" ? n.content : undefined;
  return c && typeof c === "object" && typeof c.terminal === "string" ? c.terminal : null;
}

/** `Content::Mod`'s name, when the block is a mod. */
export function modOf(n: Node | undefined | null): string | null {
  const c = n?.type === "block" ? n.content : undefined;
  if (!c || typeof c !== "object" || typeof c.terminal === "string") return null;
  return typeof c.mod === "string" ? c.mod : null;
}

export function children(n: Node): Node[] {
  return CONTAINERS.has(n.type) ? ((n.children ??= []) as Node[]) : [];
}

export function axis(n: Node): Axis | null {
  return n.type === "row" || n.type === "column" ? n.type : null;
}

/** A pane in a tab: a terminal, or a mod beside them. */
export const isPane = (n: Node) => terminalOf(n) !== null || modOf(n) !== null;
export const closable = (n: Node) => n.closable ?? true;

/** Every node, depth first (self included). */
export function walk(n: Node): Node[] {
  const out = [n];
  for (const c of children(n)) out.push(...walk(c));
  return out;
}

export function find(n: Node, id: string): Node | null {
  if (n.id === id) return n;
  for (const c of children(n)) {
    const f = find(c, id);
    if (f) return f;
  }
  return null;
}

/** The ids from the root down to `id` (inclusive). */
export function pathTo(n: Node, id: string): string[] | null {
  if (n.id === id) return [n.id];
  for (const c of children(n)) {
    const p = pathTo(c, id);
    if (p) return [n.id, ...p];
  }
  return null;
}

export function parentOf(n: Node, id: string): Node | null {
  const p = pathTo(n, id);
  return p && p.length >= 2 ? find(n, p[p.length - 2]!) : null;
}

/** Terminal blocks in tree order. */
export const terminals = (n: Node) => walk(n).filter((x) => terminalOf(x) !== null);
/** Pane blocks in tree order. */
export const panes = (n: Node) => walk(n).filter(isPane);

function activeChild(kids: Node[], active: string | undefined): Node | null {
  const visible = kids.filter((c) => !c.hidden);
  return (active !== undefined ? visible.find((c) => c.id === active) : undefined) ?? visible[0] ?? null;
}

/** Visible blocks (hidden nodes and inactive stack children skipped). */
export function visibleBlocks(n: Node): Node[] {
  if (n.hidden) return [];
  if (n.type === "block") return [n];
  if (n.type === "stack") {
    const c = activeChild(children(n), n.active);
    return c ? visibleBlocks(c) : [];
  }
  return children(n).flatMap(visibleBlocks);
}

const weightOf = (s: Size | undefined): number | null =>
  s === undefined || s === null ? 1 : "weight" in s ? s.weight : null;

function removeInner(node: Node, id: string): Node | null {
  if (!CONTAINERS.has(node.type)) return null;
  const c = children(node);
  const i = c.findIndex((n) => n.id === id);
  if (i >= 0) {
    const [removed] = c.splice(i, 1);
    // Its share goes back to the neighbor it was split from (the one before it, else the next).
    if (node.type === "row" || node.type === "column") {
      const gone = weightOf(removed!.size);
      const n = c[Math.max(0, i - 1)];
      const w = n ? weightOf(n.size) : null;
      if (gone !== null && n && w !== null) n.size = { weight: w + gone };
    }
    if (node.type === "stack" && node.active === id) {
      const next = c[i] ?? c[c.length - 1];
      if (next) node.active = next.id;
      else delete node.active;
    }
    return removed!;
  }
  for (const n of c) {
    const r = removeInner(n, id);
    if (r) return r;
  }
  return null;
}

function collapse(node: Node): void {
  // A stack's children are tabs: they keep their identity even with one pane or none.
  if (!CONTAINERS.has(node.type)) return;
  const c = children(node);
  for (const n of c) collapse(n);
  if (node.type === "stack") return;
  // Rows/columns emptied by removals vanish; ones left with one child give way to it.
  const kept = c.filter((n) => !((n.type === "row" || n.type === "column") && children(n).length === 0));
  c.splice(0, c.length, ...kept);
  for (let k = 0; k < c.length; k++) {
    const n = c[k]!;
    if ((n.type === "row" || n.type === "column") && children(n).length === 1) {
      const only = children(n)[0]!;
      if (n.size === undefined) delete only.size;
      else only.size = n.size;
      c[k] = only;
    }
  }
}

/** Removes the node `id`; a row/column left with one child is replaced by it (with its slot's size). */
export function remove(root: Node, id: string): Node | null {
  const removed = removeInner(root, id);
  if (!removed) return null;
  collapse(root);
  return removed;
}

/** Removes a composition slot without simplifying the authored layout. */
export function removeSlot(root: Node, id: string): Node | null {
  return removeInner(root, id);
}

/** Replaces the node `id` with `by` where it stands (the root itself in place). */
function replace(root: Node, id: string, by: Node): void {
  if (root.id === id) {
    for (const k of Object.keys(root)) delete root[k];
    Object.assign(root, by);
    return;
  }
  const parent = parentOf(root, id);
  if (!parent) return;
  const c = children(parent);
  c[c.findIndex((n) => n.id === id)] = by;
}

/**
 * Puts `added` beside `target` along `axis` (after it). Reuses the parent if
 * it already runs along that axis, else wraps the target.
 */
export function split(root: Node, target: string, ax: Axis, added: Node, containerId: string): boolean {
  const parent = parentOf(root, target);
  if (parent && axis(parent) === ax) {
    const c = children(parent);
    const i = c.findIndex((n) => n.id === target);
    // The new pane takes half of the target's share.
    const size: Size | undefined = c[i]!.size;
    const share = size && "weight" in size ? size.weight : 1;
    if (!(size && "px" in size)) c[i]!.size = { weight: share / 2 };
    added.size = { weight: share / 2 };
    c.splice(i + 1, 0, added);
    return true;
  }
  const t = find(root, target);
  if (!t) return false;
  const old = { ...t };
  const slot = old.size;
  delete old.size;
  const wrapper = container(containerId, ax, [old, added]);
  if (slot !== undefined) wrapper.size = slot;
  replace(root, target, wrapper);
  return true;
}

/** Makes `child` the visible child of `stack`. */
export function select(root: Node, stack: string, child: string): boolean {
  const s = find(root, stack);
  if (s?.type === "stack" && children(s).some((c) => c.id === child)) {
    s.active = child;
    return true;
  }
  return false;
}

/** Swaps two nodes' places in the tree (sizes stay with the places). */
export function swap(root: Node, a: string, b: string): boolean {
  const na = find(root, a);
  const nb = find(root, b);
  if (!na || !nb) return false;
  if (walk(na).some((n) => n.id === b) || walk(nb).some((n) => n.id === a)) return false;
  const [ca, cb] = [structuredClone(na), structuredClone(nb)];
  const at = (n: Node, size: Size | undefined) => {
    const out = { ...n };
    if (size === undefined) delete out.size;
    else out.size = size;
    return out;
  };
  const marker = `\u0000swap-${b}`;
  replace(root, a, { ...at(cb, ca.size), id: marker });
  replace(root, b, at(ca, cb.size));
  const x = find(root, marker);
  if (x) x.id = b;
  return true;
}
