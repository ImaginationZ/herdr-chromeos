// Port of herdr-core crates/herdr-core/src/remote/route.rs at 0b968a2f4218
// (hc 0.1.23): call routing, forwarding, and address localization
// (route.rs:211-500). The peer half (route.rs:13-209: peers dialing in,
// orphans, callers from peers) is not ported: the in-app core takes no peers.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { address, parseId, splitOnce } from "../addr.ts";
import { unknown, updateHint, type Machine } from "../machines.ts";
import { Dropped, cancelled, type CallCtx, type Line } from "../remote.ts";
import { RpcError, isObject, type Json, type JsonObject } from "../rpc.ts";
import { randomHex, type Core } from "../runtime.ts";
import { forwardOnce } from "./run.ts";

/** Methods whose `terminal` names the terminal they act on. */
export const ON_A_TERMINAL = [
  "terminal.attach",
  "terminal.get",
  "terminal.kill",
  "terminal.rm",
  "terminal.label",
  "terminal.keep",
  "terminal.read",
  "terminal.send",
  "terminal.keys",
  "terminal.interrupt",
  "terminal.wait",
  "terminal.put",
];

/** Methods that go by `on`. */
export const BY_ON = ["terminal.run", "machine.exec", "file.read", "file.write", "file.edit", "doc.get", "doc.set"];

/** What an address prefix names: this core (`undefined`) or a machine. */
function named(core: Core, prefix: string): Machine | undefined {
  if (prefix === core.info.id || prefix === core.info.name) return undefined;
  const m = core.machines.find((x) => x.name === prefix || x.id === prefix);
  if (m) return m;
  throw unknown(core.machines, prefix);
}

/**
 * Where a call goes: here (`undefined`), or a machine with the params to
 * send, addresses as they are seen there.
 * [hub] A routed call's `caller` is dropped, not rewritten to `<our id>/<caller>`:
 * the in-app core has no terminals for it to be.
 */
export function route(core: Core, method: string, params: Json): { machine: Machine; params: JsonObject } | undefined {
  const p: JsonObject = isObject(params) ? { ...params } : {};
  let to: Machine | undefined;
  if (BY_ON.includes(method)) {
    const on = p["on"];
    if (typeof on !== "string") return undefined;
    delete p["on"];
    to = named(core, on);
  } else if (ON_A_TERMINAL.includes(method) && (p["children"] === undefined || p["children"] === null)) {
    const t = p["terminal"];
    const split = typeof t === "string" ? splitOnce(t) : undefined;
    if (!split) return undefined;
    to = named(core, split[0]);
    p["terminal"] = split[1];
  }
  if (!to) return undefined;
  delete p["caller"];
  return { machine: to, params: p };
}

/** Returns once the machine's line is past dialing (or `machine_timeout` passed). */
export async function dialed(core: Core, id: string, ctx: CallCtx = {}): Promise<void> {
  const deadline = Date.now() + core.timing.machineTimeoutMs;
  for (;;) {
    if (ctx.drop?.aborted) throw new Dropped("dropped");
    if (core.lines.get(id)?.state !== "connecting" || Date.now() >= deadline) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      const on = () => {
        clearTimeout(timer);
        resolve();
      };
      void core.changed.notified().then(on);
      ctx.drop?.addEventListener("abort", on, { once: true });
    });
  }
}

/** The open line to `m` (waiting while it is first dialed), or why there is none. */
export async function line(core: Core, m: Machine, ctx: CallCtx = {}): Promise<Line> {
  await dialed(core, m.id, ctx);
  const st = core.lines.get(m.id);
  switch (st?.state) {
    case "connected":
      return st.line;
    case "needs_login":
      throw RpcError.new("unavailable", `${m.name} needs a login typed by a person`, `in a terminal: hc machine login ${m.name}`);
    case "needs_update":
      throw RpcError.new("needs_update", `${m.name}'s hc speaks another protocol generation`, updateHint(m.name));
    case "unreachable":
      throw RpcError.new("unavailable", `${m.name} is unreachable: ${st.why}`, "hc machine ls shows when it comes back");
    default:
      throw RpcError.new("unavailable", `still connecting to ${m.name}`, "try again in a moment");
  }
}

function waits(method: string, params: JsonObject): boolean {
  return method === "terminal.wait" || (params["wait"] === true && (method === "terminal.run" || method === "terminal.send"));
}

function clamp(x: number, lo: number, hi: number): number {
  return Number.isNaN(x) ? lo : Math.min(hi, Math.max(lo, x));
}

/**
 * How long a call there may take: `machine_timeout`, plus the wait it asks
 * for when it waits (`wait`, a waited `run` or `send`), and template readiness.
 */
export function deadlineFor(core: Core, method: string, params: JsonObject): number {
  const t = core.timing;
  const timeout = typeof params["timeout"] === "number" ? params["timeout"] : undefined;
  if (method === "machine.exec") return t.machineTimeoutMs + clamp(timeout ?? 60, 0, 600) * 1000 + 5000;
  const wait = timeout ?? t.waitTimeoutS;
  const ready = method === "terminal.run" ? t.readyMs : 0;
  return t.machineTimeoutMs + ready + (waits(method, params) ? clamp(wait, 0, 86_400) * 1000 : 0);
}

export function lineLost(e: unknown): boolean {
  return e instanceof RpcError && e.message.startsWith("lost the line");
}

/** `api::tail` (api/run.rs:73-88): the last 50 000 bytes of a run's output, from a line start. */
export function tail(text: string, id: number): string {
  const RUN_OUTPUT = 50_000;
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= RUN_OUTPUT) return text;
  let from = bytes.byteLength - RUN_OUTPUT;
  while (from < bytes.byteLength && (bytes[from]! & 0xc0) === 0x80) from++;
  const nl = bytes.indexOf(10, from);
  if (nl >= 0) from = nl + 1;
  return `[hc] earlier output cut: hc read ${address(Math.max(1, id))} --lines 1000\n${new TextDecoder().decode(bytes.subarray(from))}`;
}

/** Waits for `p`, unless the caller cancels first (hc's `request_cancelled`). */
function orCancel<T>(p: Promise<T>, ctx: CallCtx): Promise<T> {
  const signal = ctx.cancel;
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const on = () => reject(cancelled());
    signal.addEventListener("abort", on, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", on);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", on);
        reject(e);
      },
    );
  });
}

/**
 * A wait there outlives a dropped line: once the line is back it waits
 * again, until its own deadline. A run is found again by a label it was
 * started with; its output is read once it is done.
 */
async function forwardWaiting(core: Core, m: Machine, method: string, params: JsonObject, ctx: CallCtx): Promise<Json> {
  const deadline = Date.now() + deadlineFor(core, method, params);
  const mark = method === "terminal.run" ? randomHex() : undefined;
  if (mark !== undefined) {
    const labels = isObject(params["labels"]) ? { ...params["labels"] } : {};
    labels["hc.run"] = mark;
    params = { ...params, labels };
  }
  let first: RpcError;
  try {
    return await forwardOnce(core, m, method, structuredClone(params), ctx);
  } catch (e) {
    if (!(lineLost(e) && method !== "terminal.send")) throw e;
    first = e as RpcError;
  }
  const caller = params["caller"] ?? null;
  let target = typeof params["terminal"] === "string" ? params["terminal"] : undefined;
  for (;;) {
    if (Date.now() >= deadline || !core.machines.some((x) => x.id === m.id)) throw first;
    await orCancel(dialed(core, m.id, ctx), ctx);
    try {
      await line(core, m, ctx);
    } catch (e) {
      if (e instanceof Dropped) throw e;
      await new Promise((r) => setTimeout(r, 200));
      continue;
    }
    if (target === undefined && mark !== undefined) {
      try {
        const found = await forwardOnce(core, m, "terminal.list", { all: true, labels: { "hc.run": mark } }, ctx);
        const t = isObject(found) && Array.isArray(found["terminals"]) && isObject(found["terminals"][0]) ? found["terminals"][0]["address"] : undefined;
        target = typeof t === "string" ? t : undefined;
      } catch (e) {
        if (e instanceof Dropped) throw e;
      }
      if (target === undefined) throw first; // it never started there
    }
    if (target === undefined) throw first;
    const local = splitOnce(target)?.[1] ?? target;
    const left = Math.max(0, deadline - Date.now()) / 1000;
    let r: Json;
    try {
      r = await forwardOnce(core, m, "terminal.wait", { terminal: local, timeout: left, caller }, ctx);
    } catch (e) {
      if (lineLost(e)) continue;
      throw e;
    }
    if (method === "terminal.run") {
      const record = (await forwardOnce(core, m, "terminal.get", { terminal: local }, ctx)) as JsonObject;
      let text: Json = "";
      try {
        const read = await forwardOnce(core, m, "terminal.read", { terminal: local, lines: 1000 }, ctx);
        text = isObject(read) ? (read["text"] ?? null) : null;
      } catch (e) {
        if (e instanceof Dropped) throw e;
      }
      return { ...record, wait: r, output: tail(typeof text === "string" ? text : "", parseId(local) ?? 0) };
    }
    if (method === "terminal.send") {
      const o = isObject(r) ? r : {};
      return { status: o["status"] ?? null, turn: o["turn"] ?? null, wait: r };
    }
    return r;
  }
}

export async function forward(core: Core, m: Machine, method: string, params: JsonObject, ctx: CallCtx = {}): Promise<Json> {
  // [hub] terminal.put always goes whole (remote/put.rs:37-39, hc's own fallback).
  return waits(method, params) ? forwardWaiting(core, m, method, params, ctx) : forwardOnce(core, m, method, params, ctx);
}

/** Addresses from the core called `name`: its `t7` is `name/t7` here; ours are bare again. */
export function localize(core: Core, name: string, aliases: string[], v: Json): Json {
  return localizeIn(core, name, aliases, v);
}

export function mapAddresses(v: Json, map: (s: string) => string): void {
  if (Array.isArray(v)) {
    for (const x of v) mapAddresses(x, map);
  } else if (isObject(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string" && ["address", "parent", "terminal", "from", "removed"].includes(k)) v[k] = map(x);
      else mapAddresses(x, map);
    }
  }
}

export function localizeIn(core: Core, name: string, aliases: string[], v: Json): Json {
  const out = structuredClone(v);
  mapAddresses(out, (s) => {
    const split = splitOnce(s);
    if (!split) return `${name}/${s}`;
    const [prefix, rest] = split;
    if (prefix === core.info.id || prefix === core.info.name || aliases.includes(prefix)) return rest;
    const m = core.machines.find((x) => x.id === prefix);
    return m ? `${m.name}/${rest}` : s;
  });
  return out;
}
