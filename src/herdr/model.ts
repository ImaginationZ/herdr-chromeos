// Port of herdr-app src/model.rs at a5b0c75000d0: the app's shared world,
// the same for every layout. Spaces, each with tabs (named pieces of work),
// each tab holding its terminals and how they're split; which pane has focus;
// agent attention (done vs seen) with Herdr's rollup. Pure data; the window
// (src/herdr/window.ts) drives it.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import * as L from "./layout.ts";
import type { Axis, Node } from "./layout.ts";
import { qualify } from "./mirror.ts";

export type Rest = Record<string, unknown>;

export class Tab {
  id: string;
  name: string;
  /** The arrangement: a row/column tree of terminal blocks. Its id is the tab's. */
  root: Node;
  focused: string | null = null;
  /** Panes focused before, most recent last: closing the focused pane goes back. */
  before: string[] = [];
  zoomed: string | null = null;
  /** Put away (ms since the epoch). */
  settled: number | null = null;
  /** Fields of its document entry this build doesn't read, written back as they were. */
  rest: Rest = {};

  constructor(id: string, name: string, root: Node) {
    this.id = id;
    this.name = name;
    this.root = root;
  }

  /** A tab with one terminal pane. */
  static new(id: string, name: string, paneId: string, address: string): Tab {
    return Tab.withPane(id, name, pane(paneId, address));
  }

  /** A tab with one pane (a terminal or a mod). */
  static withPane(id: string, name: string, p: Node): Tab {
    const t = new Tab(id, name, L.container(id, "row", [p]));
    t.focused = p.id;
    return t;
  }

  /** Focuses a pane and remembers the one it leaves. A zoomed tab shows the pane it focuses. */
  focus(p: string): void {
    if (this.zoomed !== null) this.zoomed = p;
    const old = this.focused;
    this.focused = null;
    if (old !== null && old !== p) {
      this.before = this.before.filter((x) => x !== old && x !== p);
      this.before.push(old);
      if (this.before.length > 32) this.before.shift();
    }
    this.focused = p;
  }

  /** The focused pane, else the first one. */
  focusedPane(): string | null {
    if (this.focused !== null && L.find(this.root, this.focused)) return this.focused;
    return L.panes(this.root)[0]?.id ?? null;
  }

  /** What's drawn: only the zoomed pane when one is zoomed. */
  shown(): Node {
    return (this.zoomed !== null ? L.find(this.root, this.zoomed) : null) ?? this.root;
  }

  clone(): Tab {
    const t = new Tab(this.id, this.name, structuredClone(this.root));
    Object.assign(t, { focused: this.focused, before: [...this.before], zoomed: this.zoomed, settled: this.settled, rest: structuredClone(this.rest) });
    return t;
  }
}

export class Space {
  id: string;
  /** The name someone gave it; empty: named after where its first terminal is. */
  name: string;
  folder: string;
  /** The machine its terminals run on; null: this computer (never, in this app). */
  machine: string | null = null;
  tabs: Tab[];
  /** The selected tab. */
  active: string | null;
  rest: Rest = {};

  constructor(id: string, name: string, folder: string, tabs: Tab[], active: string | null) {
    this.id = id;
    this.name = name;
    this.folder = folder;
    this.tabs = tabs;
    this.active = active;
  }

  tab(id: string): Tab | undefined {
    return this.tabs.find((c) => c.id === id);
  }

  /** The selected tab, else the first. */
  activeTab(): Tab | undefined {
    return (this.active !== null ? this.tab(this.active) : undefined) ?? this.tabs[0];
  }

  select(ctx: string): void {
    if (this.tab(ctx)) this.active = ctx;
  }

  clone(): Space {
    const s = new Space(this.id, this.name, this.folder, this.tabs.map((t) => t.clone()), this.active);
    s.machine = this.machine;
    s.rest = structuredClone(this.rest);
    return s;
  }
}

export interface Recent {
  name: string;
  folder: string;
}

export type Alert = "blocked" | "done";

/** What core and the person's attention say about one terminal. */
export interface Agent {
  /** The program's 7501 word (working, idle, done, blocked, error), if it reports. */
  word: string | null;
  app: string | null;
  /** Whether the person has seen it since it last stopped working. */
  seen: boolean;
  /** Core's turn counter: goes up each time it stops working. */
  turn: number;
  /** The last turn a person looked at on any client (`herdr.seen`); null: `seen` decides. */
  seen_turn: number | null;
  seq: number;
  /** When the state last changed, ms (0: not since the app started). */
  since: number;
}

export const newAgent = (over: Partial<Agent> = {}): Agent => ({ word: null, app: null, seen: false, turn: 0, seen_turn: null, seq: 0, since: 0, ...over });

export interface FolderInfo {
  /** The checkout's top folder (a worktree's own), else the folder itself. */
  top: string;
  branch: string | null;
}

/** Herdr's attention priority: blocked > done > working > idle > nothing. */
export function priority(status: string | null | undefined): number {
  switch (status) {
    case "blocked":
      return 4;
    case "done":
      return 3;
    case "working":
      return 2;
    case "idle":
      return 1;
    default:
      return 0;
  }
}

export const now = () => Date.now();

const hex = (bytes: number) => {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
};

export class Model {
  spaces: Space[] = [];
  /** The selected space. */
  active: string | null = null;
  recent: Recent[] = [];
  /** Each pane's live folder, for its display name. */
  paneFolders = new Map<string, string>();
  agents = new Map<string, Agent>();
  seq = 0;
  /** Where each terminal works now: its repo and branch. */
  folderInfo = new Map<string, FolderInfo>();

  /** A fresh id: the prefix and 32 random hex digits (not a per-screen counter). */
  freshId(prefix: string): string {
    return `${prefix}${hex(16)}`;
  }

  freshIdOn(prefix: string, machine: string | null): string {
    return qualify(this.freshId(prefix), machine);
  }

  /** Machine blocks have one order on every screen (None first, then by name); order inside each stays. */
  orderSpaces(): void {
    const key = (m: string | null) => m;
    this.spaces = this.spaces
      .map((s, i) => [s, i] as const)
      .sort(([a, i], [b, j]) => {
        const [x, y] = [key(a.machine), key(b.machine)];
        if (x === y) return i - j;
        if (x === null) return -1;
        if (y === null) return 1;
        return x < y ? -1 : 1;
      })
      .map(([s]) => s);
  }

  moveSpace(id: string, index: number): boolean {
    this.orderSpaces();
    const from = this.spaces.findIndex((s) => s.id === id);
    if (from < 0) return false;
    const machine = this.spaces[from]!.machine;
    const first = this.spaces.findIndex((s) => s.machine === machine);
    const last = this.spaces.findLastIndex((s) => s.machine === machine);
    const to = Math.min(Math.max(Math.max(0, index - 1), first), last);
    const [space] = this.spaces.splice(from, 1);
    this.spaces.splice(to, 0, space!);
    return true;
  }

  /** Moves a tab within its space (1 = first). Only a tab id. */
  moveTab(id: string, index: number): boolean {
    for (const p of this.spaces) {
      const from = p.tabs.findIndex((c) => c.id === id);
      if (from < 0) continue;
      const [tab] = p.tabs.splice(from, 1);
      const to = Math.min(Math.max(0, index - 1), p.tabs.length);
      p.tabs.splice(to, 0, tab!);
      return true;
    }
    return false;
  }

  /** Moves a tab `by` places, skipping settled tabs as `tab.next` does, wrapping at either end. */
  shiftTab(id: string, by: number): boolean {
    const p = this.spaces.find((p) => p.tabs.some((c) => c.id === id));
    if (!p) return false;
    const shown = p.tabs.map((c, i) => [c, i] as const).filter(([c]) => c.settled === null || c.id === id).map(([, i]) => i);
    const from = shown.findIndex((i) => p.tabs[i]!.id === id);
    const n = BigInt(shown.length);
    const rem = (a: bigint, m: bigint) => ((a % m) + m) % m;
    const to = shown[Number(rem(BigInt(from) + rem(BigInt(Math.trunc(by)), n), n))]!;
    return this.moveTab(id, to + 1);
  }

  activeIndex(): number | null {
    if (this.active === null) return null;
    const i = this.spaces.findIndex((p) => p.id === this.active);
    return i >= 0 ? i : this.spaces.length > 0 ? 0 : null;
  }

  activeSpace(): Space | undefined {
    const i = this.activeIndex();
    return i === null ? undefined : this.spaces[i];
  }

  activeTab(): Tab | undefined {
    return this.activeSpace()?.activeTab();
  }

  space(id: string): Space | undefined {
    return this.spaces.find((p) => p.id === id);
  }

  *tabs(): Generator<Tab> {
    for (const p of this.spaces) yield* p.tabs;
  }

  tab(id: string): Tab | undefined {
    for (const c of this.tabs()) if (c.id === id) return c;
    return undefined;
  }

  /** The space holding a tab or a node inside one. */
  spaceOf(node: string): Space | undefined {
    return this.spaces.find((p) => p.tabs.some((c) => c.id === node || L.find(c.root, node)));
  }

  /** The tab holding a node (pane, container). */
  tabOf(node: string): Tab | undefined {
    for (const c of this.tabs()) if (L.find(c.root, node)) return c;
    return undefined;
  }

  /** What a space is called: its name, else its first terminal's checkout, else its folder. */
  spaceName(p: Space, home: string): string {
    if (p.name !== "") return p.name;
    const first = p.tabs.flatMap((c) => L.terminals(c.root))[0];
    let folder: string | undefined;
    if (first) {
      const a = L.terminalOf(first);
      folder = (a !== null ? this.folderInfo.get(a)?.top : undefined) ?? this.paneFolders.get(first.id);
    }
    return folderName(folder ?? p.folder, home);
  }

  /** What a tab is called: its name, else its place in its space (1, 2, ...). */
  static tabName(p: Space, c: Tab): string {
    if (c.name !== "") return c.name;
    return String(Math.max(0, p.tabs.findIndex((x) => x.id === c.id)) + 1);
  }

  addSpace(id: string, name: string, folder: string, ctx: Tab): void {
    this.insertSpace(id, name, folder, ctx, true);
  }

  /** Adds a space without showing it; with no space shown yet, it is shown. */
  addSpaceUnshown(id: string, name: string, folder: string, ctx: Tab): void {
    this.insertSpace(id, name, folder, ctx, false);
  }

  private insertSpace(id: string, name: string, folder: string, ctx: Tab, show: boolean): void {
    show = show || this.activeIndex() === null;
    this.spaces.push(new Space(id, name, folder, [ctx], ctx.id));
    this.recent = this.recent.filter((r) => r.name !== name);
    if (show) this.active = id;
  }

  /** Adds a tab after the space's selected one and selects it (not the space). */
  addTab(space: string, ctx: Tab): boolean {
    return this.insertTab(space, ctx, true);
  }

  /** Adds a tab at the end of the space; its selected tab stays. */
  addTabUnselected(space: string, ctx: Tab): boolean {
    return this.insertTab(space, ctx, false);
  }

  private insertTab(space: string, ctx: Tab, sel: boolean): boolean {
    const p = this.space(space);
    if (!p) return false;
    if (!sel) {
      p.tabs.push(ctx);
      return true;
    }
    const i = p.active !== null ? p.tabs.findIndex((c) => c.id === p.active) : -1;
    const at = i >= 0 ? i + 1 : p.tabs.length;
    p.active = ctx.id;
    p.tabs.splice(at, 0, ctx);
    return true;
  }

  /** Splits `target` (a pane) with a new terminal pane and focuses it. */
  split(target: string, ax: Axis, newPane: string, address: string): boolean {
    return this.splitWith(target, ax, pane(newPane, address));
  }

  /** Splits a pane with any block: a terminal, or a mod. */
  splitWith(target: string, ax: Axis, blk: Node): boolean {
    const machine = this.spaceOf(target)?.machine ?? null;
    const id = this.freshIdOn("s", machine);
    const added = blk.id;
    const c = this.tabOf(target);
    if (!c) return false;
    if (!L.split(c.root, target, ax, blk, id)) return false;
    c.zoomed = null;
    c.focus(added);
    return true;
  }

  /** Rearranges existing panes in one tab. No edge swaps their places; an edge places the source beside the target. */
  movePane(source: string, target: string, edge: "left" | "right" | "top" | "bottom" | null): boolean {
    if (source === target) return false;
    const tab = this.tabOf(source);
    if (!tab) return false;
    const s = L.find(tab.root, source);
    const t = L.find(tab.root, target);
    if (!s || !L.isPane(s) || !t || !L.isPane(t)) return false;
    const root = structuredClone(tab.root);
    if (edge) {
      const p = L.remove(root, source)!;
      delete p.size;
      const ax: Axis = edge === "left" || edge === "right" ? "row" : "column";
      const machine = this.spaceOf(source)?.machine ?? null;
      const id = this.freshIdOn("s", machine);
      if (!L.split(root, target, ax, p, id)) return false;
      if (edge === "left" || edge === "top") L.swap(root, source, target);
    } else if (!L.swap(root, source, target)) {
      return false;
    }
    tab.root = root;
    tab.focus(source);
    return true;
  }

  swapPanes(p: string, target: string): string | null {
    const isPane = (id: string) => {
      const c = this.tabOf(id);
      const n = c ? L.find(c.root, id) : null;
      return n !== null && L.isPane(n);
    };
    if (!isPane(p)) return `no pane ${JSON.stringify(p)}`;
    if (!isPane(target)) return `no target pane ${JSON.stringify(target)}`;
    if (p === target) return "pane.swap target is the pane itself";
    const c = this.tabOf(p)!;
    if (!L.find(c.root, target)) return `pane.swap target ${JSON.stringify(target)} is in another tab`;
    L.swap(c.root, p, target);
    return null;
  }

  /** Removes a pane. Returns what else closed: the tab, and the space if it was its last. */
  removePane(paneId: string): [boolean, boolean] {
    const c = this.tabOf(paneId);
    if (!c) return [false, false];
    L.remove(c.root, paneId);
    // One pane left is all there is to show: the zoom ends with the split.
    if (c.zoomed === paneId || L.panes(c.root).length < 2) c.zoomed = null;
    if (L.panes(c.root).length > 0) {
      c.before = c.before.filter((p) => p !== paneId);
      if (c.focused === paneId) {
        const here = L.panes(c.root).map((n) => n.id);
        c.before = c.before.filter((p) => here.includes(p));
        c.focused = c.before.pop() ?? here[0] ?? null;
      }
      return [false, false];
    }
    const [, spaceClosed] = this.removeTab(c.id);
    return [true, spaceClosed];
  }

  /** Removes a tab. Returns its terminal addresses and whether its space closed. */
  removeTab(ctx: string): [string[], boolean] {
    const pi = this.spaces.findIndex((p) => p.tab(ctx));
    if (pi < 0) return [[], false];
    const p = this.spaces[pi]!;
    const ci = p.tabs.findIndex((c) => c.id === ctx);
    const [removed] = p.tabs.splice(ci, 1);
    if (p.active === ctx) p.active = (p.tabs[ci] ?? p.tabs[p.tabs.length - 1])?.id ?? null;
    const closed = p.tabs.length === 0;
    if (closed) this.removeSpace(p.id);
    return [addresses(removed!.root), closed];
  }

  /** Removes a space (remembered in `recent`). Returns its terminal addresses. */
  removeSpace(id: string): string[] {
    const pi = this.spaces.findIndex((p) => p.id === id);
    if (pi < 0) return [];
    const wasActive = this.activeIndex() === pi;
    const [p] = this.spaces.splice(pi, 1);
    this.recent = this.recent.filter((r) => r.name !== p!.name);
    this.recent.unshift({ name: p!.name, folder: p!.folder });
    this.recent = this.recent.slice(0, 20);
    if (wasActive) this.active = (this.spaces[pi] ?? this.spaces[this.spaces.length - 1])?.id ?? null;
    return p!.tabs.flatMap((c) => addresses(c.root));
  }

  /** The focused pane of the selected space's selected tab. */
  focusedPane(): string | null {
    return this.activeTab()?.focusedPane() ?? null;
  }

  /** Selects a tab and its space. Shown again, a settled tab is back. */
  selectTab(ctx: string): boolean {
    const p = this.spaces.find((p) => p.tab(ctx));
    if (!p) return false;
    p.select(ctx);
    this.active = p.id;
    this.unsettle(ctx);
    return true;
  }

  /** Puts a tab away. The shown one hands over to the next unsettled tab of its space. */
  settle(ctx: string, at: number): boolean {
    const c = this.tab(ctx);
    if (!c) return false;
    c.settled = at;
    const p = this.spaces.find((p) => p.tab(ctx));
    if (!p) return true;
    if (p.activeTab()?.id === ctx) {
      const i = Math.max(0, p.tabs.findIndex((c) => c.id === ctx));
      const n = p.tabs.length;
      for (let k = 1; k < n; k++) {
        const next = p.tabs[(i + k) % n]!;
        if (next.settled === null) {
          p.active = next.id;
          break;
        }
      }
    }
    return true;
  }

  unsettle(ctx: string): boolean {
    const c = this.tab(ctx);
    if (!c || c.settled === null) return false;
    c.settled = null;
    return true;
  }

  /** Zooms a pane, or unzooms it when it's the zoomed one. Returns whether it is now zoomed. */
  toggleZoom(paneId: string): boolean {
    const c = this.tabOf(paneId);
    if (!c || L.panes(c.root).length < 2) return false;
    if (c.zoomed === paneId) {
      c.zoomed = null;
      return false;
    }
    c.zoomed = paneId;
    c.focus(paneId);
    return true;
  }

  /** Focuses a pane anywhere: selects its space and tab. */
  focusPane(paneId: string): boolean {
    const c = this.tabOf(paneId);
    if (!c) return false;
    c.focus(paneId);
    return this.selectTab(c.id);
  }

  /** The address shown in a pane block. */
  addressOf(paneId: string): string | null {
    for (const c of this.tabs()) {
      const n = L.find(c.root, paneId);
      if (n) return L.terminalOf(n);
    }
    return null;
  }

  paneOf(address: string): string | null {
    for (const c of this.tabs()) for (const n of L.terminals(c.root)) if (L.terminalOf(n) === address) return n.id;
    return null;
  }

  /** Every terminal in every tab, in space → tab → pane order. */
  allAddresses(): string[] {
    return [...this.tabs()].flatMap((c) => addresses(c.root));
  }

  /** Applies a status word from core (Herdr's seen rules). */
  setWord(address: string, word: string | null, app: string | null, looking: boolean): boolean {
    let a = this.agents.get(address);
    if (!a) this.agents.set(address, (a = newAgent({ seen: true })));
    a.app = app ?? a.app;
    if (a.word === word) return false;
    const wasBusy = a.word === "working" || a.word === "blocked";
    if (word === "working" || word === "blocked") a.seen = true;
    // A finish you didn't watch is "done" until you look at it.
    else if (word !== null && wasBusy) a.seen = looking;
    a.word = word;
    this.seq += 1;
    a.seq = this.seq;
    a.since = now();
    return true;
  }

  /** Needing you always alerts; finishing alerts only if the person wasn't looking. */
  static alert(prev: string | null, next: string | null, looking: boolean): Alert | null {
    const blocked = (w: string | null) => w === "blocked" || w === "error";
    const busy = (w: string | null) => w === "working" || w === "blocked" || w === "error";
    if (blocked(next) && !blocked(prev)) return "blocked";
    if (busy(prev) && next !== null && !busy(next) && !looking) return "done";
    return null;
  }

  /** `alert` for one terminal: only ours ring (in a space, not a sub-agent). */
  alertFor(addr: string, subAgent: boolean, prev: string | null, next: string | null, looking: boolean): Alert | null {
    if (subAgent || this.paneOf(addr) === null) return null;
    return Model.alert(prev, next, looking);
  }

  /** Marks what the person is looking at as seen. */
  markSeen(addrs: string[]): boolean {
    let changed = false;
    for (const addr of addrs) {
      const a = this.agents.get(addr);
      if (a && !a.seen) {
        a.seen = true;
        changed = true;
      }
    }
    return changed;
  }

  /** Core's turn and the shared seen turn for an agent; true when either changed. */
  setTurn(address: string, turn: number, seenTurn: number | null): boolean {
    const a = this.agents.get(address);
    if (!a) return false;
    const changed = a.turn !== turn || a.seen_turn !== seenTurn;
    a.turn = turn;
    a.seen_turn = seenTurn;
    return changed;
  }

  /** What the UI shows: working, blocked, done (finished, unseen), idle, or null (not an agent). */
  status(address: string): "working" | "blocked" | "done" | "idle" | null {
    const a = this.agents.get(address);
    if (!a || a.word === null) return null;
    if (a.word === "working") return "working";
    if (a.word === "blocked" || a.word === "error") return "blocked";
    const unseen = a.seen_turn === null ? !a.seen : a.turn > a.seen_turn;
    return unseen ? "done" : "idle";
  }

  /** When something in a tab last changed state, ms (null: nothing since the app started). */
  changedAt(c: Tab): number | null {
    const t = addresses(c.root).map((a) => this.agents.get(a)?.since ?? 0).filter((t) => t > 0);
    return t.length ? Math.max(...t) : null;
  }

  /** Since when an agent in a tab has been working, ms (the earliest). */
  workingSince(c: Tab): number | null {
    const t = addresses(c.root)
      .map((a) => this.agents.get(a))
      .filter((a): a is Agent => a !== undefined && a.word === "working" && a.since > 0)
      .map((a) => a.since);
    return t.length ? Math.min(...t) : null;
  }

  /** The most urgent status among some terminals (the last of equals, as Rust's max_by_key). */
  rollup(addrs: Iterable<string>): string | null {
    let best: string | null = null;
    for (const a of addrs) {
      const s = this.status(a);
      if (s !== null && (best === null || priority(s) >= priority(best))) best = s;
    }
    return best;
  }
}

export function pane(id: string, address: string): Node {
  return L.block(id, { terminal: address });
}

/** A folder as a name: its last part, `~` for the home folder (`/` and `\` both). */
export function folderName(path: string, home: string): string {
  const full = path;
  const trim = (s: string) => s.replace(/[/\\]+$/, "");
  const p = trim(path);
  if (full === "" || p === trim(home)) return "~";
  if (p === "") return full.slice(0, 1);
  return p.split(/[/\\]/).filter((s) => s !== "").pop() ?? p;
}

/** Terminal addresses in a subtree, in tree order. */
export function addresses(node: Node): string[] {
  return L.terminals(node).map((n) => L.terminalOf(n)!);
}

/** A space as mods see it (SpaceInfo). */
export function spaceJson(m: Model, p: Space, index: number, branch: string | null, home: string) {
  const active = p.activeTab()?.id ?? null;
  const tabs = p.tabs.map((c, i) => ({
    id: c.id,
    index: i + 1,
    name: Model.tabName(p, c),
    named: c.name !== "",
    active: c.id === active,
    status: m.rollup(addresses(c.root)),
    panes: L.panes(c.root).length,
    zoomed: c.zoomed !== null,
    settled: c.settled !== null,
    settled_at: c.settled,
    changed_at: m.changedAt(c),
    working_since: m.workingSince(c),
  }));
  const all = p.tabs.flatMap((c) => addresses(c.root));
  return {
    id: p.id,
    index: index + 1,
    name: m.spaceName(p, home),
    named: p.name !== "",
    folder: p.folder,
    machine: p.machine,
    branch,
    active: m.active === p.id,
    status: m.rollup(all),
    tabs,
  };
}
