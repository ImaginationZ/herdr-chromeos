// Port of herdr-core crates/herdr-core/src/events.rs at 0b968a2f4218
// (hc 0.1.23): every fact change, in order, to anyone subscribed. A
// subscriber that falls behind gets `missed` plus a fresh snapshot instead of
// a backlog. The in-app core's records are its own terminals (This
// computer's, local.ts), then the machines' mirrors. Plain and waiter sinks
// are not ported (no plain feeds; local waits live in local.ts).
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import type { JsonObject, Json } from "./rpc.ts";
import type { Core } from "./runtime.ts";
import type { Conn } from "./wire.ts";

const enc = new TextEncoder();

export class Filter {
  /** One terminal, by its address here (`rohan/t7`). */
  terminal: string | undefined;
  /** Children of this terminal. */
  childrenOf: string | undefined;
  labels: Record<string, string> = {};
  /** Documents by name, or by a prefix ending in `*`. Empty hears every document while no terminal is selected. */
  docs: string[] = [];
  /** A core that dialed in: only what is here. Never set on the in-app core (it takes no peers). */
  hereOnly = false;

  constructor(init: Partial<Pick<Filter, "terminal" | "childrenOf" | "labels" | "docs">> = {}) {
    Object.assign(this, init);
  }

  matches(record: Json | undefined): boolean {
    const r = (record ?? {}) as JsonObject;
    const labels = (r["labels"] ?? {}) as JsonObject;
    return (
      (this.terminal === undefined || r["address"] === this.terminal) &&
      (this.childrenOf === undefined || r["parent"] === this.childrenOf) &&
      Object.entries(this.labels).every(([k, v]) => typeof labels === "object" && labels !== null && labels[k] === v)
    );
  }

  /** No terminal selection at all: this subscriber asked for everything. */
  allTerminals(): boolean {
    return this.terminal === undefined && this.childrenOf === undefined && Object.keys(this.labels).length === 0;
  }

  wantsDoc(name: string): boolean {
    if (this.docs.length === 0) return this.allTerminals();
    return this.docs.some((pattern) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
  }

  wantsDocuments(): boolean {
    return this.docs.length > 0 || this.allTerminals();
  }

  wantsTerminals(): boolean {
    return this.docs.length === 0 || !this.allTerminals();
  }
}

export interface Sub {
  filter: Filter;
  conn: Conn;
  channel: number;
}

type Target = { terminal: { record: JsonObject; was: JsonObject | undefined } } | { doc: string };

function notification(method: string, params: Json): string {
  return `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
}

/** A mirror's records, ordered by address (hc keeps a BTreeMap). */
export function sorted(mirror: Map<string, JsonObject>): [string, JsonObject][] {
  return [...mirror.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Terminals the filter matches: this core's own, then those mirrored from machines. */
export function matching(core: Core, filter: Filter): JsonObject[] {
  if (!filter.wantsTerminals()) return [];
  const here = core.local?.records() ?? [];
  const afar = filter.hereOnly ? [] : [...core.mirrors.values()].flatMap((m) => sorted(m).map(([, r]) => r));
  return [...here, ...afar].filter((r) => filter.matches(r));
}

export function snapshot(core: Core, filter: Filter): JsonObject {
  return { seq: core.events.seq, terminals: matching(core, filter) };
}

export function subscribe(core: Core, sub: Sub): void {
  core.events.subs.push(sub);
}

export function unsubscribe(core: Core, conn: Conn, channel: number | undefined): void {
  core.events.subs = core.events.subs.filter((s) => !(s.conn === conn && (channel === undefined || s.channel === channel)));
}

export function subscribed(core: Core, conn: Conn, channel: number): boolean {
  return core.events.subs.some((s) => s.conn === conn && s.channel === channel);
}

/** One fact change about the terminal at `address`: `record` is it now (or as it was, when removed), `was` before. */
export function deliver(core: Core, kind: string, address: string, data: Json, record: JsonObject, was: JsonObject | undefined): void {
  deliverEvent(core, { type: kind, terminal: address, data }, { terminal: { record, was } });
}

export function docEvent(core: Core, name: string, data: Json, machine: string | undefined): void {
  const params: JsonObject = { type: "doc", data };
  if (machine !== undefined) params["machine"] = machine;
  deliverEvent(core, params, { doc: name });
}

function deliverEvent(core: Core, params: JsonObject, target: Target): void {
  core.events.seq += 1;
  params["seq"] = core.events.seq;
  const afar = typeof params["machine"] === "string" || (typeof params["terminal"] === "string" && params["terminal"].includes("/"));
  const plain = notification("event", params);
  const withRecord = (record: JsonObject) => {
    const data = params["data"];
    const p: JsonObject = { ...params, data: { ...(typeof data === "object" && data !== null && !Array.isArray(data) ? data : {}), record } };
    return notification("event", p);
  };
  for (const sub of [...core.events.subs]) {
    let now: boolean;
    let before = false;
    let added: JsonObject | undefined;
    if ("terminal" in target) {
      const { record, was } = target.terminal;
      now = sub.filter.wantsTerminals() && sub.filter.matches(record);
      before = sub.filter.wantsTerminals() && was !== undefined && sub.filter.matches(was);
      added = was !== undefined && now ? record : undefined;
    } else {
      now = sub.filter.wantsDoc(target.doc);
    }
    if (!now && !before) continue;
    if (afar && sub.filter.hereOnly) continue;
    const line = added !== undefined && !before ? withRecord(added) : plain;
    sub.conn.with((out) => {
      if (!out.dataLines(sub.channel, enc.encode(line))) {
        out.data(sub.channel, enc.encode(notification("missed", snapshot(core, sub.filter))));
      }
    });
  }
  core.changed.notifyWaiters();
}

/** A machine lost changes: document readers must refetch, with our sequence, not the remote stream's. */
export function documentsMissed(core: Core): void {
  for (const sub of [...core.events.subs]) {
    if (!sub.filter.wantsDocuments() || sub.filter.hereOnly) continue;
    const line = enc.encode(notification("missed", snapshot(core, sub.filter)));
    sub.conn.with((out) => {
      if (!out.dataLines(sub.channel, line)) out.data(sub.channel, line);
    });
  }
}

export function heartbeatLine(seq: number): string {
  return notification("heartbeat", { seq });
}
