// Port of herdr-core crates/herdr-core/src/remote.rs at 0b968a2f4218
// (hc 0.1.23): the core keeps one framed line open to each machine it added,
// and calls naming `machine/…` go over it. Peers dialing in, Home, notes and
// the machine outbox are not ported: the in-app core has no terminals for
// them to concern.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { parseId } from "./addr.ts";
import { deliver, docEvent, documentsMissed, sorted } from "./events.ts";
import { dial, type Dialed, type Machine } from "./machines.ts";
import { RpcError, isObject, response, type Json, type JsonObject } from "./rpc.ts";
import { localizeIn, mapAddresses } from "./remote/route.ts";
import { reattach, RESIZE_LOST, SIZE_CONTROL_LOST } from "./remote/viewers.ts";
import { relayKey, sleep, type Core, type Task } from "./runtime.ts";
import * as wire from "./wire.ts";
import { FEATURES } from "./api.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A viewer here that a stream there goes to: its connection and channel. */
export interface Sink {
  conn: wire.Conn;
  here: number;
}

interface Stream {
  sink: Sink;
  /** The last grid forwarded to a size-following viewer. */
  remoteCols: number | undefined;
  sizeControl: boolean;
}

/** A pending reply, its stream sink and any size feature required on resume. */
interface Waiting {
  resolve(reply: JsonObject | undefined): void;
  sink: { sink: Sink; required: string | undefined } | undefined;
}

/**
 * How a call may be given up from outside: `cancel` is hc's cooperative
 * `request_cancelled` (the call fails with `cancelled`); `drop` is a dropped
 * future (an aborted task, a fan-out's timeout): the call ends with `Dropped`.
 */
export interface CallCtx {
  cancel?: AbortSignal;
  drop?: AbortSignal;
}

export class Dropped extends Error {
  override readonly name = "Dropped";
}

export function cancelled(): RpcError {
  return RpcError.new("cancelled", "caller cancelled the request", "check the terminal before retrying");
}

/** One open line: calls go out on channel 0, replies come back by id; attach streams there are relayed to viewers here. */
export class Line {
  readonly #link: wire.Conn | { send(b: Uint8Array): void };
  readonly pending = new Map<number, Waiting>();
  /** Stream channel there → the viewer here. */
  readonly streams = new Map<number, Stream>();
  next = 2;
  /** The events subscription that keeps this machine's mirror: its call id, its channel, a line not yet whole. */
  readonly mirror: { call: number; channel: number | undefined; buf: wire.Bytes } = { call: 0, channel: undefined, buf: new wire.Bytes() };
  /** What the core there said it can do (its `hello`). */
  readonly features: string[];
  closed = false;
  /** The writer failed: nothing more goes out (hc's dropped receiver). */
  writerGone = false;

  constructor(link: { send(b: Uint8Array): void }, hello: Json) {
    this.#link = link;
    const f = isObject(hello) && Array.isArray(hello["features"]) ? hello["features"] : [];
    this.features = f.filter((x): x is string => typeof x === "string");
  }

  has(feature: string): boolean {
    return this.features.includes(feature);
  }

  /** `frames.send`: false once the writer is gone. */
  send(frame: Uint8Array): boolean {
    if (this.writerGone) return false;
    try {
      this.#link.send(frame);
      return true;
    } catch {
      this.writerGone = true;
      return false;
    }
  }

  close(): void {
    this.closed = true;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const w of pending) w.resolve(undefined);
  }

  /** A reply to one of our calls: to whoever waits for it. */
  takeReply(reply: JsonObject): void {
    const id = reply["id"];
    const w = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!w) return;
    this.pending.delete(id as number);
    const result = isObject(reply["result"]) ? reply["result"] : undefined;
    const there = result?.["channel"];
    if (w.sink && typeof there === "number" && Number.isInteger(there) && there >= 0) {
      const supported = (feature: string) => this.has(feature) && result![feature] === true;
      const required = w.sink.required;
      if (required !== undefined && !supported(required)) {
        const reason = required === "size_control" ? SIZE_CONTROL_LOST : RESIZE_LOST;
        this.send(wire.encode(there, wire.CLOSE));
        reply = response(reply["id"] ?? null, { err: RpcError.new("unavailable", reason, "attach again") });
      } else {
        this.streams.set(there, { sink: w.sink.sink, remoteCols: undefined, sizeControl: supported("size_control") });
      }
    }
    w.resolve(reply);
  }

  message(message: Json): void {
    this.send(wire.encode(0, wire.DATA, JSON.stringify(message)));
  }

  /** A call bounded by its deadline and the line's health. */
  call(machine: string, method: string, params: Json, deadlineMs: number, ctx: CallCtx = {}): Promise<Json> {
    return this.callInto(machine, method, params, undefined, deadlineMs, ctx);
  }

  /** A call whose reply may open a stream (`channel`): it goes to `sink` from its first byte. */
  async callInto(
    machine: string,
    method: string,
    params: Json,
    sink: { sink: Sink; required: string | undefined } | undefined,
    deadlineMs: number,
    ctx: CallCtx = {},
  ): Promise<Json> {
    const id = this.next++;
    const req = enc.encode(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    // Too big for one frame would end the whole line: refuse just this call.
    if (req.byteLength > wire.MAX_PAYLOAD) {
      throw RpcError.invalidParams(`too big to send to ${machine} (${wire.MAX_PAYLOAD >> 20} MB at most)`);
    }
    const lost = () => RpcError.new("unavailable", `lost the line to ${machine} during the call`, "it may have happened there; check, then retry");
    if (this.closed) throw lost();
    let resolveReply!: (r: JsonObject | undefined) => void;
    const replied = new Promise<JsonObject | undefined>((r) => (resolveReply = r));
    this.pending.set(id, { resolve: resolveReply, sink });
    // `Asked`: given up before the reply came, the other side hears so.
    const asked = () => {
      if (this.pending.delete(id)) this.message({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
    };
    if (!this.send(wire.encode(0, wire.DATA, req))) {
      asked();
      throw lost();
    }
    const cleanups: Array<() => void> = [];
    try {
      const outcome = await new Promise<{ reply: JsonObject | undefined } | { error: Error }>((resolve) => {
        void replied.then((reply) => resolve({ reply }));
        if (Number.isFinite(deadlineMs)) {
          const timer = setTimeout(
            () =>
              resolve({
                error: RpcError.new(
                  "unavailable",
                  `${machine} didn't answer within ${Math.floor(deadlineMs / 1000)} s`,
                  method === "terminal.send"
                    ? "it may still have been typed; check with hc read before retrying"
                    : "it may be busy or stuck; hc machine ls shows its line",
                ),
              }),
            Math.min(deadlineMs, 2 ** 31 - 1),
          );
          cleanups.push(() => clearTimeout(timer));
        }
        for (const [signal, error] of [
          [ctx.cancel, () => cancelled()],
          [ctx.drop, () => new Dropped("dropped")],
        ] as const) {
          if (!signal) continue;
          if (signal.aborted) resolve({ error: error() });
          const on = () => resolve({ error: error() });
          signal.addEventListener("abort", on);
          cleanups.push(() => signal.removeEventListener("abort", on));
        }
      });
      if ("error" in outcome) throw outcome.error;
      const reply = outcome.reply;
      if (reply === undefined) throw lost();
      if (reply["error"] !== undefined) throw RpcError.fromJson(reply["error"]);
      return reply["result"] ?? null;
    } finally {
      for (const c of cleanups) c();
      asked();
    }
  }
}

export type LineState =
  | { state: "connecting" }
  | { state: "connected"; line: Line }
  | { state: "needs_login"; since_ms: number }
  | { state: "needs_update"; since_ms: number }
  | { state: "unreachable"; since_ms: number; why: string };

/** A machine as `machine ls` and `ls` show it: its profile and its line now. */
export function view(core: Core, m: Machine): JsonObject {
  const st = core.lines.get(m.id) ?? { state: "connecting" };
  const v: JsonObject = { ...(m as unknown as JsonObject), state: st.state };
  if ("since_ms" in st) v["since_ms"] = st.since_ms;
  if (st.state === "unreachable") v["why"] = st.why;
  return v;
}

/** Keeps the line to every added machine up. */
export function startAll(core: Core): void {
  for (const m of core.machines) keepUp(core, m.id);
}

interface Supervisor extends Task {
  onAbort: Set<() => void>;
}

/** Dials the machine, holds the line, and dials again after a drop until it is removed. */
export function keepUp(core: Core, id: string): void {
  core.lines.set(id, { state: "connecting" });
  const task: Supervisor = {
    aborted: false,
    onAbort: new Set(),
    abort() {
      if (this.aborted) return;
      this.aborted = true;
      for (const f of [...this.onAbort]) f();
      this.onAbort.clear();
    },
  };
  core.lineTasks.get(id)?.abort();
  core.lineTasks.set(id, task);
  void supervise(core, id, task).catch((e) => core.log(`core: supervisor for ${id} failed: ${String(e)}`));
}

export function forget(core: Core, id: string): void {
  core.mirrorBytes.delete(id);
  const mirror = core.mirrors.get(id);
  core.mirrors.delete(id);
  for (const [address, record] of sorted(mirror ?? new Map())) deliver(core, "removed", address, {}, record, record);
  const st = core.lines.get(id);
  core.lines.delete(id);
  if (st?.state === "connected") st.line.close();
  core.lineTasks.get(id)?.abort();
  core.lineTasks.delete(id);
  // Viewers waiting for it won't get it back.
  for (const [key, r] of [...core.relayed]) {
    if (r.machine !== id) continue;
    core.relayed.delete(key);
    r.conn.with((out) => out.finish(r.here));
  }
}

async function supervise(core: Core, id: string, task: Supervisor): Promise<void> {
  let backoff = core.timing.firstBackoffMs;
  let login = -1;
  for (;;) {
    if (task.aborted) return;
    const found = core.machines.find((m) => m.id === id);
    if (!found) return;
    const m = { ...found };
    const down = (why: string) => {
      if (task.aborted) return;
      const prev = core.lines.get(id);
      const since_ms = prev && "since_ms" in prev ? prev.since_ms : Date.now();
      core.lines.set(
        id,
        why === "needs_login" ? { state: "needs_login", since_ms } : why === "needs_update" ? { state: "needs_update", since_ms } : { state: "unreachable", since_ms, why },
      );
      core.changed.notifyWaiters();
    };
    const hello: JsonObject = { framed: true, core: { ...core.info }, calls_you: m.name, features: [...FEATURES] };
    let dialed: Dialed | undefined;
    let failure: RpcError | undefined;
    try {
      dialed = await dial(core, m, hello, task);
    } catch (e) {
      failure = e instanceof RpcError ? e : RpcError.new("unreachable", String(e));
    }
    if (task.aborted) {
      dialed?.kill();
      return;
    }
    if (dialed) {
      const there = isObject(dialed.hello["core"]) ? dialed.hello["core"]["id"] : undefined;
      if (there !== m.id) {
        dialed.kill();
        down(`a different core answers there (${JSON.stringify(there ?? null)})`);
      } else {
        backoff = core.timing.firstBackoffMs;
        login = -1;
        // It may have been updated since it was added.
        const v = dialed.hello["version"];
        if (typeof v === "string" && v !== m.version) {
          const saved = core.machines.find((x) => x.id === id);
          if (saved) saved.version = v;
          core.saveMachines();
        }
        await hold(core, m, dialed, task);
        if (task.aborted) return;
        // Dial again at once: most drops are a restart there.
        core.lines.set(id, { state: "connecting" });
        core.changed.notifyWaiters();
        continue;
      }
    } else if (failure!.kind === "needs_login") {
      down("needs_login");
      // Slow enough that a failing key doesn't get the person banned (fail2ban, CrowdSec).
      const steps = core.timing.loginBackoffMs;
      login = Math.min(login + 1, steps.length - 1);
      await sleep(steps[login]!, task);
      continue;
    } else if (failure!.kind === "incompatible") {
      down("needs_update");
    } else {
      down(failure!.message);
    }
    await sleep(backoff, task);
    backoff = Math.min(backoff * 2, core.timing.reconnectMaxMs);
  }
}

interface Over {
  aborted: boolean;
  onAbort: Set<() => void>;
}

/** Polls `server.status` there; returns (ending the line) once the machine is removed. */
async function refreshStatus(core: Core, m: Machine, line: Line, over: Over): Promise<void> {
  for (;;) {
    if (over.aborted) return;
    try {
      const status = await line.call(m.name, "server.status", {}, core.timing.statusDeadlineMs);
      if (over.aborted) return;
      const saved = core.machines.find((s) => s.id === m.id);
      if (!saved) return;
      const s = isObject(status) ? status : {};
      saved.keeps_running_after_logout = typeof s["keeps_running_after_logout"] === "boolean" ? s["keeps_running_after_logout"] : null;
      saved.logout_linger_user = typeof s["logout_linger_user"] === "string" ? s["logout_linger_user"] : null;
    } catch {
      /* the next poll tries again */
    }
    await sleep(core.timing.statusEveryMs, over);
  }
}

/** Serves one open line until it closes. */
async function hold(core: Core, m: Machine, d: Dialed, task: Supervisor): Promise<void> {
  const line = new Line(d.link, d.hello);
  core.lines.set(m.id, { state: "connected", line });
  core.changed.notifyWaiters();
  // Everything that happens there, to keep its mirror here and tell subscribers.
  const id = line.next++;
  line.mirror.call = id;
  line.message({ jsonrpc: "2.0", id, method: "events.subscribe", params: {} });
  void reattach(core, m, line);
  const over: Over = { aborted: false, onAbort: new Set() };
  let finish!: () => void;
  const ended = new Promise<void>((r) => (finish = r));
  const end = () => {
    if (over.aborted) return;
    over.aborted = true;
    for (const f of [...over.onAbort]) f();
    finish();
  };
  task.onAbort.add(end);
  void refreshStatus(core, m, line, over).then(end);
  // It sends heartbeats: a machine silent this long is stuck, not quiet. Wall time, so a throttled timer fires late, never early.
  const silence = core.timing.machineTimeoutMs + core.timing.heartbeatMs;
  let heard = Date.now();
  let silent: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    const left = heard + silence - Date.now();
    if (left <= 0) {
      core.log(`core: ${m.name} sent nothing for ${Math.floor(silence / 1000)} s: line given up`);
      return end();
    }
    silent = setTimeout(watch, left);
  };
  silent = setTimeout(watch, silence);
  const reader = new wire.FrameReader();
  d.takeOver(
    (bytes) => {
      if (over.aborted) return;
      heard = Date.now();
      let frames: wire.Frame[];
      try {
        frames = reader.push(bytes);
      } catch {
        return end();
      }
      for (const f of frames) {
        if (over.aborted) return;
        if (!frame(core, m, line, f)) return end();
      }
    },
    () => end(),
  );
  await ended;
  clearTimeout(silent);
  task.onAbort.delete(end);
  // Killed, not waited for (hc kills the ssh child).
  d.kill();
  if (task.aborted) {
    // Dropped by `forget` or a new `keep_up`, which did what follows themselves.
    line.close();
    return;
  }
  // No longer the line to use, before anyone waiting hears it is lost.
  const st = core.lines.get(m.id);
  if (st?.state === "connected" && st.line === line) core.lines.set(m.id, { state: "connecting" });
  // Calls still waiting on it fail now ("lost the line"), not at their deadline.
  line.close();
  // Viewers here hear that the line is gone and stay open; the programs keep running there.
  const streams = [...line.streams.values()];
  line.streams.clear();
  for (const { sink, remoteCols } of streams) {
    let cols = remoteCols;
    if (cols === undefined) {
      const viewer = core.relayed.get(relayKey(sink.conn.id, sink.here));
      if (viewer && viewer.params["resize_notifications"] !== true && viewer.params["size_control"] !== true) {
        const c = viewer.params["cols"];
        if (typeof c === "number" && Number.isInteger(c) && c >= 0) cols = c;
      }
    }
    const notice = enc.encode(lostNotice(m.name, cols ?? 1));
    sink.conn.with((out) => void out.data(sink.here, notice));
  }
}

/** One frame from the machine. False: the line must close. */
function frame(core: Core, m: Machine, line: Line, f: wire.Frame): boolean {
  const { channel, kind, payload } = f;
  if (channel === 0) {
    if (kind !== wire.DATA) return true;
    let message: unknown;
    try {
      message = JSON.parse(dec.decode(payload));
    } catch {
      return true;
    }
    if (!isObject(message)) message = {};
    const msg = message as JsonObject;
    const method = msg["method"];
    if (typeof method !== "string") {
      if (msg["id"] === line.mirror.call) {
        const result = isObject(msg["result"]) ? msg["result"] : {};
        const ch = result["channel"];
        line.mirror.channel = typeof ch === "number" && Number.isInteger(ch) && ch >= 0 ? ch : undefined;
        mirrorReplace(core, m, Array.isArray(result["terminals"]) ? result["terminals"] : []);
        // Docs are not in terminal snapshots: readers must refetch after a gap.
        if (line.mirror.channel !== undefined) documentsMissed(core);
      } else {
        line.takeReply(msg);
      }
    } else if (method !== "$/cancelRequest") {
      fromMachine(m, line, msg);
    }
    return true;
  }
  if (kind === wire.DATA && line.mirror.channel === channel) {
    if (!mirrorEvents(core, m, line, payload)) return false;
    line.send(wire.encode(channel, wire.CREDIT, wire.u32le(payload.byteLength)));
    return true;
  }
  const stream = line.streams.get(channel);
  if (kind === wire.DATA) {
    if (stream) stream.sink.conn.with((out) => void out.data(stream.sink.here, payload));
  } else if ((kind === wire.RESIZE && payload.byteLength === 4) || (kind === wire.SIZE_CONTROL && payload.byteLength === 5)) {
    if (stream && (kind === wire.SIZE_CONTROL) === stream.sizeControl) {
      stream.remoteCols = wire.readU16(payload, 0);
      stream.sink.conn.with((out) => out.sizeMarker(stream.sink.here, kind, payload));
    }
  } else if (kind === wire.CLOSE) {
    if (stream) {
      line.streams.delete(channel);
      core.relayed.delete(relayKey(stream.sink.conn.id, stream.sink.here));
      stream.sink.conn.with((out) => out.finish(stream.sink.here, payload));
    }
  }
  return true;
}

/** CAN first: the line may have dropped mid-sequence, which would swallow this. */
export function lostNotice(machine: string, cols: number): string {
  const full = `[line to ${machine} lost; reconnecting...]`;
  const text = [full, "[line lost]", "lost"].find((s) => s.length <= cols) ?? "!";
  return `\x18\r\x1b[0m\x1b[2K${text}`;
}

export const MAX_MIRROR_TERMINALS = 1024;
export const MAX_MIRROR_LINE_BYTES = 1024 * 1024;
export const MAX_MIRROR_TOTAL_BYTES = 4 * 1024 * 1024;

/** hc's estimate of a value's JSON size (remote.rs:621-636). */
export function jsonBytes(v: Json | undefined): number {
  if (v === null || v === undefined) return 4;
  if (typeof v === "boolean") return v ? 4 : 5;
  if (typeof v === "number") return 16;
  if (typeof v === "string") return enc.encode(v).byteLength + 2;
  if (Array.isArray(v)) return 2 + v.reduce<number>((n, x) => n + jsonBytes(x), 0);
  return 2 + Object.entries(v).reduce((n, [k, x]) => n + enc.encode(k).byteLength + 4 + jsonBytes(x), 0);
}

function currentName(core: Core, m: Machine): string | undefined {
  return core.machines.find((c) => c.id === m.id)?.name;
}

/**
 * A machine's terminals now (after a connect, or after it says we missed
 * some): subscribers here hear what appeared, changed or went.
 * [hub] The caps apply to every machine, not only Home ones.
 */
export function mirrorReplace(core: Core, m: Machine, terminals: Json[]): void {
  const name = currentName(core, m);
  if (name === undefined) return;
  const fresh = new Map<string, JsonObject>();
  let total = 0;
  for (const t of terminals) {
    if (fresh.size >= MAX_MIRROR_TERMINALS) break;
    if (!isObject(t)) continue;
    // Only bare local terminal IDs from this machine.
    const raw = t["address"];
    if (typeof raw !== "string" || parseId(raw) === undefined) continue;
    const address = `${name}/${raw}`;
    const record = localizeIn(core, name, [], t) as JsonObject;
    record["address"] = address;
    const bytes = jsonBytes(record);
    if (total + bytes > MAX_MIRROR_TOTAL_BYTES) break;
    total += bytes;
    fresh.set(address, record);
  }
  const old = core.mirrors.get(m.id) ?? new Map<string, JsonObject>();
  core.mirrors.delete(m.id);
  for (const [address, record] of sorted(old)) {
    if (!fresh.has(address)) deliver(core, "removed", address, {}, record, record);
  }
  for (const [address, record] of sorted(fresh)) {
    const before = old.get(address);
    if (before === undefined || !jsonEqual(before, record)) deliver(core, "created", address, record, record, undefined);
  }
  core.mirrorBytes.set(m.id, total);
  core.mirrors.set(m.id, fresh);
}

export function renameMirror(core: Core, id: string, oldName: string, newName: string): void {
  const records = core.mirrors.get(id);
  if (!records) return;
  core.mirrors.delete(id);
  const renamed = new Map<string, JsonObject>();
  let total = 0;
  for (const [, r] of sorted(records)) {
    const record = structuredClone(r);
    mapAddresses(record, (s) => {
      const i = s.indexOf("/");
      return i >= 0 && s.slice(0, i) === oldName ? `${newName}/${s.slice(i + 1)}` : s;
    });
    const address = typeof record["address"] === "string" ? record["address"] : "";
    total += jsonBytes(record);
    renamed.set(address, record);
  }
  core.mirrorBytes.set(id, total);
  core.mirrors.set(id, renamed);
  for (const [address, record] of sorted(records)) deliver(core, "removed", address, {}, record, record);
  for (const [address, record] of sorted(renamed)) deliver(core, "created", address, record, record, undefined);
}

/** Event lines from a machine: applied to its mirror, passed on as seen from here. False: past the line cap. */
export function mirrorEvents(core: Core, m: Machine, line: Line, payload: Uint8Array): boolean {
  const buf = line.mirror.buf;
  if (buf.length + payload.byteLength > MAX_MIRROR_LINE_BYTES) {
    buf.clear();
    return false;
  }
  buf.push(payload);
  // Every whole line, up to the last newline.
  let whole = 0;
  const all = buf.take(buf.length);
  const lastNl = all.lastIndexOf(10);
  whole = lastNl < 0 ? 0 : lastNl + 1;
  buf.push(all.subarray(whole));
  const lines = dec.decode(all.subarray(0, whole)).split("\n").filter((l) => l !== "");
  for (const l of lines) {
    let msg: unknown;
    try {
      msg = JSON.parse(l);
    } catch {
      continue;
    }
    if (!isObject(msg)) continue;
    const params = msg["params"] ?? null;
    if (msg["method"] === "event") mirrorEvent(core, m, params);
    else if (msg["method"] === "missed") {
      const t = isObject(params) && Array.isArray(params["terminals"]) ? params["terminals"] : [];
      mirrorReplace(core, m, t);
      documentsMissed(core);
    }
  }
  return true;
}

export function mirrorEvent(core: Core, m: Machine, p: Json): void {
  const name = currentName(core, m);
  if (name === undefined) return;
  const params = isObject(p) ? p : {};
  const kind = typeof params["type"] === "string" ? params["type"] : "";
  if (kind === "doc") {
    // Only this machine, not docs it in turn watches on a third core.
    if (!("machine" in params)) {
      const data = params["data"] ?? null;
      const doc = isObject(data) && typeof data["name"] === "string" ? data["name"] : "";
      docEvent(core, doc, data, name);
    }
    return;
  }
  // A machine may only report events for its own bare `tN` terminals.
  const raw = params["terminal"];
  if (typeof raw !== "string" || parseId(raw) === undefined) return;
  const address = `${name}/${raw}`;
  const localized = localizeIn(core, name, [], params) as JsonObject;
  let data: Json = localized["data"] ?? null;
  const used = core.mirrorBytes.get(m.id) ?? 0;
  let mirror = core.mirrors.get(m.id);
  if (!mirror) core.mirrors.set(m.id, (mirror = new Map()));
  let record: JsonObject;
  let was: JsonObject | undefined;
  let next: number;
  if (kind === "created" || kind === "restarted") {
    if (!isObject(data)) return;
    if (!mirror.has(address) && mirror.size >= MAX_MIRROR_TERMINALS) return;
    data = { ...data, address };
    const prev = mirror.has(address) ? jsonBytes(mirror.get(address)) : 0;
    next = Math.max(0, used - prev) + jsonBytes(data);
    if (next > MAX_MIRROR_TOTAL_BYTES) return;
    mirror.set(address, structuredClone(data));
    record = data;
  } else if (kind === "removed") {
    const gone = mirror.get(address);
    if (!gone) return;
    mirror.delete(address);
    next = Math.max(0, used - jsonBytes(gone));
    record = gone;
    was = gone;
  } else {
    if (!isObject(data) && kind !== "foreground") return;
    const current = mirror.get(address);
    if (!current) return;
    was = structuredClone(current);
    const updated = structuredClone(current);
    apply(updated, kind, data);
    next = Math.max(0, used - jsonBytes(was)) + jsonBytes(updated);
    if (next > MAX_MIRROR_TOTAL_BYTES) return;
    mirror.set(address, updated);
    record = updated;
  }
  core.mirrorBytes.set(m.id, Math.max(0, next));
  deliver(core, kind, address, data, record, was);
}

/** An event's change, applied to a terminal record (see schema/README.md). */
export function apply(record: JsonObject, kind: string, data: Json): void {
  const d = isObject(data) ? data : {};
  const set = (keys: string[]) => {
    for (const k of keys) record[k] = d[k] ?? null;
  };
  switch (kind) {
    case "finished":
    case "lost":
      record["state"] = kind === "lost" ? "live" : "finished";
      if (kind === "lost") record["pid"] = null;
      set(["reason", "exit_code", "signal", "finished_ms"]);
      delete record["foreground"];
      return;
    case "status":
      set(["status", "records", "reported"]);
      if ("status_ms" in d) record["status_ms"] = d["status_ms"]!;
      return;
    case "turn":
      return set(["turn"]);
    case "title":
      return set(["title"]);
    case "labels":
      return set(["labels"]);
    case "keep":
      return set(["keep"]);
    case "size":
      return set(["cols", "rows"]);
    case "foreground":
      record["foreground"] = data;
      return;
  }
}

/**
 * A call or a note from a machine we dialed (remote.rs:838-912). It may reach
 * only terminals here that started work there, and the in-app core has none:
 * requests are refused, notifications dropped.
 */
function fromMachine(m: Machine, line: Line, message: JsonObject): void {
  if (!("id" in message) || message["method"] === "notes") return;
  const err = RpcError.new("denied", `${m.name} may only reach the terminals here that started its own`, "");
  line.message(response(message["id"] ?? null, { err }));
}

/** serde_json's Value equality: key order does not matter. */
export function jsonEqual(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as Json[];
    return a.length === bb.length && a.every((x, i) => jsonEqual(x, bb[i]));
  }
  const ao = a as JsonObject;
  const bo = b as JsonObject;
  const ak = Object.keys(ao);
  return ak.length === Object.keys(bo).length && ak.every((k) => k in bo && jsonEqual(ao[k], bo[k]));
}

export function bytesOf(s: string): Uint8Array {
  return enc.encode(s);
}
