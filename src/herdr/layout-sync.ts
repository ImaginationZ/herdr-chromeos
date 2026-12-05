// Port of herdr-app src/layout_sync.rs at a5b0c75000d0, the clicks a
// person makes on the shown layout (sizes, hidden nodes, a stack's shown
// child, backgrounds, font sizes), kept apart from the layout file in
// layouts/.state/<name>.json. Pane frame clicks (header height, border,
// focus line) and floats are not kept yet: no layout in this app sets them.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import * as L from "./layout.ts";
import type { Node } from "./layout.ts";
import { same } from "./mirror.ts";

export interface NodeState {
  size?: unknown;
  hidden?: boolean;
  active?: string;
  background?: unknown;
  font_size?: number;
}

export interface State {
  nodes?: Record<string, NodeState>;
  theme?: unknown;
  file?: unknown;
}

const active = (n: Node): string | undefined => (n.type === "stack" ? n.active : undefined);

/** `State::between`: what differs from the file, node by node. */
export function between(file: Node, now: Node): State {
  const nodes: Record<string, NodeState> = {};
  for (const n of L.walk(now)) {
    const f = L.find(file, n.id);
    if (!f) continue;
    const ns: NodeState = {};
    if (!same(n.size, f.size)) ns.size = n.size;
    if (Boolean(n.hidden) !== Boolean(f.hidden)) ns.hidden = Boolean(n.hidden);
    if (active(n) !== active(f) && active(n) !== undefined) ns.active = active(n);
    if (!same(n.background, f.background)) ns.background = n.background;
    if (n.font_size !== f.font_size) ns.font_size = n.font_size;
    if (Object.keys(ns).length) nodes[n.id] = ns;
  }
  return Object.keys(nodes).length ? { nodes } : {};
}

/** `State::apply`: the clicks onto a fresh copy of the file. */
export function apply(state: State, root: Node): void {
  for (const [id, ns] of Object.entries(state.nodes ?? {})) {
    const n = L.find(root, id);
    if (!n) continue;
    if (ns.size !== undefined) n.size = ns.size;
    if (ns.hidden !== undefined) n.hidden = ns.hidden;
    if (ns.background !== undefined) n.background = ns.background;
    if (ns.font_size !== undefined) n.font_size = ns.font_size;
    if (ns.active !== undefined && L.children(n).some((c) => c.id === ns.active)) n.active = ns.active;
  }
}
