// Port of herdr-app src/mirror.rs at a5b0c75000d0: the machine-owned layout
// document (`herdr-app`, one per machine) and this screen's private view
// (focus, zoom, settled tabs, the shown space and tab, attention seen).
// Ids are stored without the machine prefix in a machine's document and
// qualified as `machine/<id>` in the model.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import * as L from "./layout.ts";
import type { Node } from "./layout.ts";
import { Model, Space, Tab, newAgent, type Recent, type Rest } from "./model.ts";

export interface SharedTab {
  id: string;
  name: string;
  root: Node;
  [rest: string]: unknown;
}

export interface SharedSpace {
  id: string;
  name: string;
  folder: string;
  tabs: SharedTab[];
  [rest: string]: unknown;
}

export interface Document {
  spaces: SharedSpace[];
}

export const emptyDocument = (): Document => ({ spaces: [] });

export function qualify(id: string, machine: string | null): string {
  return machine === null ? id : `${machine}/${id}`;
}

export function local(id: string, machine: string | null): string {
  if (machine === null) return id;
  return id.startsWith(`${machine}/`) ? id.slice(machine.length + 1) : id;
}

/** The machine of an address or id: the part before its first `/`, or null. */
export function machineOf(address: string): string | null {
  const i = address.indexOf("/");
  return i < 0 ? null : address.slice(0, i);
}

function mapNode(node: Node, map: (s: string) => string): void {
  node.id = map(node.id);
  if (node.type === "block" && L.terminalOf(node) !== null) node.content.terminal = map(node.content.terminal);
  else if (node.type === "stack" && typeof node.active === "string") node.active = map(node.active);
  for (const f of node.floating ?? []) {
    f.id = map(f.id);
    if (f.content && typeof f.content.terminal === "string") f.content.terminal = map(f.content.terminal);
  }
  for (const c of L.children(node)) mapNode(c, map);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const string = (v: unknown, what: string): string => {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new Error(`${what}: invalid type, expected a string`);
  return v;
};

function restOf(o: Record<string, unknown>, known: string[]): Rest {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !known.includes(k)));
}

/** A node as serde reads one: an id (default ""), a known type, children or content. */
function readNode(v: unknown, what: string): Node {
  if (!isObject(v)) throw new Error(`${what}: expected a layout node`);
  const type = v.type;
  if (type !== "block" && type !== "row" && type !== "column" && type !== "stack") throw new Error(`${what}: unknown variant ${JSON.stringify(type)}`);
  const node = structuredClone(v) as Node;
  node.id = string(v.id, `${what}.id`);
  if (type === "block") {
    if (!isObject(v.content)) throw new Error(`${what}: missing field \`content\``);
  } else {
    if (!Array.isArray(v.children)) throw new Error(`${what}: missing field \`children\``);
    node.children = v.children.map((c, i) => readNode(c, `${what}.children[${i}]`));
  }
  return node;
}

/** `serde_json::from_value::<Document>`: shared fields may be omitted; unknown ones are kept. */
export function readDocument(value: unknown): Document {
  if (value === null || value === undefined) return emptyDocument();
  if (!isObject(value)) throw new Error("invalid type: expected a document");
  const spaces = value.spaces === undefined ? [] : value.spaces;
  if (!Array.isArray(spaces)) throw new Error("spaces: invalid type, expected a sequence");
  return {
    spaces: spaces.map((s, i) => {
      if (!isObject(s)) throw new Error(`spaces[${i}]: invalid type`);
      const tabs = s.tabs === undefined ? [] : s.tabs;
      if (!Array.isArray(tabs)) throw new Error(`spaces[${i}].tabs: invalid type, expected a sequence`);
      return {
        id: string(s.id, "id"),
        name: string(s.name, "name"),
        folder: string(s.folder, "folder"),
        tabs: tabs.map((t, j) => {
          if (!isObject(t)) throw new Error(`spaces[${i}].tabs[${j}]: invalid type`);
          const root = t.root === undefined ? L.container("", "row", []) : readNode(t.root, `spaces[${i}].tabs[${j}].root`);
          return { id: string(t.id, "id"), name: string(t.name, "name"), root, ...restOf(t, ["id", "name", "root"]) };
        }),
        ...restOf(s, ["id", "name", "folder", "tabs"]),
      };
    }),
  };
}

/** Structural equality, as the Rust compares two Documents (key order does not count). */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
  }
  return false;
}

/** `Document::capture`: the model's spaces on one machine, as that machine's document holds them. */
export function capture(model: Model, machine: string | null): Document {
  const map = (s: string) => local(s, machine);
  return {
    spaces: model.spaces
      .filter((s) => s.machine === machine)
      .map((s) => ({
        id: map(s.id),
        name: s.name,
        folder: s.folder,
        tabs: s.tabs.map((t) => {
          const root = structuredClone(t.root);
          mapNode(root, map);
          return { id: map(t.id), name: t.name, root, ...structuredClone(t.rest) };
        }),
        ...structuredClone(s.rest),
      })),
  };
}

/** `Document::replace`: swaps that machine's spaces back in, qualified, then re-applies this screen's view. */
export function replace(doc: Document, model: Model, machine: string | null): void {
  const view = View.capture(model);
  let at = model.spaces.findIndex((s) => s.machine === machine);
  if (at < 0) at = model.spaces.length;
  model.spaces = model.spaces.filter((s) => s.machine !== machine);
  at = Math.min(at, model.spaces.length);
  const map = (s: string) => qualify(s, machine);
  const spaces = doc.spaces.map((s) => {
    const tabs = s.tabs.map((t) => {
      const root = structuredClone(t.root);
      mapNode(root, map);
      const tab = new Tab(map(t.id), t.name, root);
      tab.rest = restOf(structuredClone(t) as Record<string, unknown>, ["id", "name", "root"]);
      return tab;
    });
    const space = new Space(map(s.id), s.name, s.folder, tabs, null);
    space.machine = machine;
    space.rest = restOf(structuredClone(s) as Record<string, unknown>, ["id", "name", "folder", "tabs"]);
    return space;
  });
  model.spaces.splice(at, 0, ...spaces);
  model.orderSpaces();
  view.apply(model);
}

interface TabView {
  focused: string | null;
  before: string[];
  zoomed: string | null;
  settled: number | null;
}

interface Seen {
  word: string | null;
  seen: boolean;
}

/** This screen's own choices: never in a document. Saved as view.json. */
export class View {
  active: string | null = null;
  spaces: Record<string, string | null> = {};
  tabs: Record<string, TabView> = {};
  recent: Recent[] = [];
  attention: Record<string, Seen> = {};

  static capture(model: Model): View {
    const v = new View();
    v.active = model.active;
    v.recent = structuredClone(model.recent);
    for (const s of model.spaces) v.spaces[s.id] = s.active;
    for (const t of model.tabs()) v.tabs[t.id] = { focused: t.focused, before: [...t.before], zoomed: t.zoomed, settled: t.settled };
    for (const [a, s] of model.agents) v.attention[a] = { word: s.word, seen: s.seen };
    return v;
  }

  /** From view.json; anything unreadable is left at its default. */
  static from(value: unknown): View {
    const v = new View();
    if (!isObject(value)) return v;
    if (typeof value.active === "string") v.active = value.active;
    if (isObject(value.spaces)) v.spaces = value.spaces as Record<string, string | null>;
    if (isObject(value.tabs)) v.tabs = value.tabs as Record<string, TabView>;
    if (Array.isArray(value.recent)) v.recent = value.recent as Recent[];
    if (isObject(value.attention)) v.attention = value.attention as Record<string, Seen>;
    return v;
  }

  toJSON() {
    return { active: this.active, spaces: this.spaces, tabs: this.tabs, recent: this.recent, attention: this.attention };
  }

  /** Restores saved choices when a machine's first document arrives, without resetting choices made meanwhile. */
  applyMachine(model: Model, machine: string | null): void {
    const merged = View.capture(model);
    for (const space of model.spaces.filter((s) => s.machine === machine)) {
      if (space.id in this.spaces) merged.spaces[space.id] = this.spaces[space.id] ?? null;
      for (const tab of space.tabs) if (this.tabs[tab.id]) merged.tabs[tab.id] = structuredClone(this.tabs[tab.id]!);
      if (this.active === space.id) merged.active = this.active;
    }
    for (const [address, seen] of Object.entries(this.attention)) {
      if (machineOf(address) === machine) merged.attention[address] = { ...seen };
    }
    if (machine === null) merged.recent = structuredClone(this.recent);
    merged.apply(model);
    for (const [address, seen] of Object.entries(this.attention)) {
      const agent = model.agents.get(address);
      if (machineOf(address) === machine && agent && agent.word === seen.word) agent.seen = seen.seen;
    }
  }

  /** Keeps the saved choices of machines whose documents haven't loaded. */
  preserveUnloaded(saved: View, loaded: (machine: string | null) => boolean): void {
    const unloaded = (id: string) => !loaded(machineOf(id));
    for (const [id, v] of Object.entries(saved.spaces)) if (unloaded(id)) this.spaces[id] = v;
    for (const [id, v] of Object.entries(saved.tabs)) if (unloaded(id)) this.tabs[id] = v;
    for (const [id, v] of Object.entries(saved.attention)) if (unloaded(id)) this.attention[id] = v;
  }

  apply(model: Model): void {
    for (const s of model.spaces) {
      const want = this.spaces[s.id];
      s.active = (want && s.tab(want) ? want : null) ?? s.tabs[0]?.id ?? null;
      for (const t of s.tabs) {
        const v = this.tabs[t.id];
        if (v) {
          t.focused = v.focused !== null && L.find(t.root, v.focused) ? v.focused : null;
          t.zoomed = v.zoomed !== null && L.panes(t.root).length >= 2 && L.find(t.root, v.zoomed) ? v.zoomed : null;
          t.before = (v.before ?? []).filter((id) => L.find(t.root, id));
          t.settled = v.settled ?? null;
        }
        if (t.focused === null) t.focused = L.panes(t.root)[0]?.id ?? null;
      }
    }
    model.active = (this.active !== null && model.space(this.active) ? this.active : null) ?? model.spaces[0]?.id ?? null;
    model.recent = structuredClone(this.recent);
    for (const [a, s] of Object.entries(this.attention)) {
      if (!model.agents.has(a)) model.agents.set(a, newAgent({ word: s.word, seen: s.seen }));
    }
  }
}
