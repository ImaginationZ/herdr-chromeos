// Port of herdr-core crates/herdr-core/src/remote/viewers.rs at 0b968a2f4218
// (hc 0.1.23): viewer streams relayed to machines, including reattachment.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import type { Machine } from "../machines.ts";
import type { CallCtx, Line } from "../remote.ts";
import { RpcError, isObject, type Json, type JsonObject } from "../rpc.ts";
import { relayKey, type Core } from "../runtime.ts";
import * as wire from "../wire.ts";
import { deadlineFor, line as lineTo, localize } from "./route.ts";

const dec = new TextDecoder();

/** A viewer here on a terminal there. It outlives a dropped line: when the line is back, it is attached again on the same channel here. */
export interface Relayed {
  automaticInput: boolean;
  line: Line;
  there: number;
  conn: wire.Conn;
  here: number;
  /** The machine's id. */
  machine: string;
  terminal: string;
  params: JsonObject;
  activeAt: number;
  sizePending: boolean;
}

/** Why an opted-in stream was refused: a hop on the way lost resize support. */
export const RESIZE_LOST = "resize notifications lost";
export const SIZE_CONTROL_LOST = "size control lost";

let lastActive = 0;
/** `Instant::now()`: monotonic, and strictly later than any earlier one. */
export function now(): number {
  const t = performance.now();
  lastActive = t > lastActive ? t : lastActive + 1e-6;
  return lastActive;
}

/** Viewers left waiting by a dropped line to `m` get their terminal back. */
export async function reattach(core: Core, m: Machine, line: Line): Promise<void> {
  const waiting = [...core.relayed.entries()]
    .filter(([, r]) => r.machine === m.id && r.line !== line)
    .map(([key, r]) => ({ key, here: r.here, wasActiveAt: r.activeAt, sizeControl: r.params["size_control"] === true }));
  // Negotiated passive attaches preserve the existing leader on a tie. Legacy peers pick the last resumed viewer instead.
  waiting.sort((a, b) => {
    if (a.sizeControl !== b.sizeControl) return a.sizeControl ? -1 : 1;
    return a.sizeControl ? b.wasActiveAt - a.wasActiveAt : a.wasActiveAt - b.wasActiveAt;
  });
  for (const { key, here, wasActiveAt } of waiting) {
    const found = core.relayed.get(key);
    if (!found) continue;
    const r: Relayed = { ...found, params: structuredClone(found.params) };
    // The screen is painted again; the viewer already has its history.
    const params: JsonObject = { ...structuredClone(r.params), history: 0, resumed: true };
    negotiateSize(line, params);
    const deadline = deadlineFor(core, "terminal.attach", params);
    const required = ["size_control", "resize_notifications"].find((k) => r.params[k] === true);
    let reply: Json | undefined;
    let error: RpcError | undefined;
    try {
      reply = await line.callInto(m.name, "terminal.attach", params, { sink: { conn: r.conn, here }, required }, deadline);
    } catch (e) {
      error = e instanceof RpcError ? e : RpcError.internal(String(e));
    }
    const lostResize = error?.message === RESIZE_LOST;
    const lostSizeControl = error?.message === SIZE_CONTROL_LOST;
    // Gone meanwhile (the viewer detached): nothing to resume.
    const current = core.relayed.get(key);
    if (!current || current.line !== r.line) {
      if (reply !== undefined) closeRemoteViewer(line, reply);
      continue;
    }
    if (r.automaticInput && reply !== undefined && !automaticInput(line, reply)) {
      core.relayed.delete(key);
      closeRemoteViewer(line, reply);
      r.conn.with((out) => out.close(here));
      continue;
    }
    const there = isObject(reply) ? reply["channel"] : undefined;
    if (typeof there === "number" && Number.isInteger(there) && there >= 0) {
      const t = isObject(reply) && isObject(reply["terminal"]) ? reply["terminal"]["address"] : undefined;
      const terminal = typeof t === "string" ? t : current.terminal;
      const missed = current.activeAt !== wasActiveAt;
      const newer =
        missed &&
        [...core.relayed.values()].some((v) => v.line === line && v.terminal === terminal && v.params["observe"] !== true && v.activeAt > current.activeAt);
      current.line = line;
      current.there = there;
      current.terminal = terminal;
      const changedSize = current.params["cols"] !== r.params["cols"] || current.params["rows"] !== r.params["rows"];
      const sizeControl = current.params["size_control"] === true;
      current.sizePending = !sizeControl && changedSize;
      if (!jsonSame(current.params["display"], r.params["display"]) || (sizeControl && changedSize)) {
        const display = current.params["display"];
        const facts: JsonObject = isObject(display) ? { ...display } : {};
        if (sizeControl && changedSize) facts["size"] = { cols: current.params["cols"] ?? null, rows: current.params["rows"] ?? null };
        line.send(wire.encode(there, wire.FACTS, JSON.stringify(facts)));
      }
      // Only missed human activity can claim a negotiated stream.
      if (!newer && (missed || current.sizePending)) {
        resendSize(current);
        current.sizePending = false;
      }
    } else {
      core.relayed.delete(key);
      // A downgraded path must not deliver paints sized for the old contract; any other failure still hands over what arrived.
      if (lostSizeControl) r.conn.with((out) => out.close(here, '{"reason":"size_control_lost"}'));
      else if (lostResize) r.conn.with((out) => out.close(here));
      else r.conn.with((out) => out.finish(here));
    }
  }
}

function jsonSame(a: Json | undefined, b: Json | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function resendSize(viewer: Relayed): void {
  const n = (v: Json | undefined) => (typeof v === "number" && v >= 0 ? v & 0xffff : 0);
  const cols = n(viewer.params["cols"]);
  const rows = n(viewer.params["rows"]);
  viewer.line.send(wire.encode(viewer.there, wire.RESIZE, new Uint8Array([cols & 0xff, cols >> 8, rows & 0xff, rows >> 8])));
}

function closeRemoteViewer(line: Line, reply: Json): void {
  const there = isObject(reply) ? reply["channel"] : undefined;
  if (typeof there === "number" && Number.isInteger(there) && there >= 0) {
    line.streams.delete(there);
    line.send(wire.encode(there, wire.CLOSE));
  }
}

export function automaticInput(line: Line, reply: Json): boolean {
  return line.has("automatic_input") && isObject(reply) && reply["automatic_input"] === true;
}

export function negotiateSize(line: Line, params: JsonObject): void {
  for (const feature of ["size_control", "resize_notifications"]) {
    if (params[feature] === true && !line.has(feature)) params[feature] = false;
  }
}

/** Opens a viewer here on a terminal there: the stream channel there is relayed to a new channel on this connection, both ways. */
export async function attach(core: Core, conn: wire.Conn, m: Machine, params: JsonObject, ctx: CallCtx = {}): Promise<Json> {
  const line = await lineTo(core, m, ctx);
  params = { ...params };
  negotiateSize(line, params);
  const here = conn.newChannel();
  conn.with((out) => out.openPaused(here));
  const deadline = deadlineFor(core, "terminal.attach", params);
  let r: Json;
  try {
    r = await line.callInto(m.name, "terminal.attach", structuredClone(params), { sink: { conn, here }, required: undefined }, deadline, ctx);
  } catch (e) {
    conn.with((out) => out.close(here));
    throw e;
  }
  const reply: JsonObject = isObject(r) ? { ...r } : {};
  const there = typeof reply["channel"] === "number" ? reply["channel"] : 0;
  const enabled = params["observe"] === true && params["resize_notifications"] === true && reply["resize_notifications"] === true;
  reply["resize_notifications"] = enabled;
  params["resize_notifications"] = enabled;
  const sizeControl = params["size_control"] === true && reply["size_control"] === true;
  reply["size_control"] = sizeControl;
  params["size_control"] = sizeControl;
  const auto = automaticInput(line, reply);
  reply["automatic_input"] = auto;
  const t = isObject(reply["terminal"]) ? reply["terminal"]["address"] : undefined;
  const viewer: Relayed = {
    automaticInput: auto,
    line,
    there,
    conn,
    here,
    machine: m.id,
    terminal: typeof t === "string" ? t : typeof params["terminal"] === "string" ? params["terminal"] : "",
    params,
    activeAt: now(),
    sizePending: false,
  };
  conn.outbox.setRelayed(here, true);
  core.relayed.set(relayKey(conn.id, here), viewer);
  reply["channel"] = here;
  return localize(core, m.name, [], reply);
}

/** A viewer's frame for a relayed stream goes there. False: not relayed. */
export function relayIn(core: Core, conn: wire.Conn, here: number, kind: number, payload: Uint8Array): boolean {
  // Local channels never relay.
  if (!conn.outbox.isRelayed(here)) return false;
  const key = relayKey(conn.id, here);
  if (kind === wire.CLOSE) {
    const r = core.relayed.get(key);
    if (!r) return false;
    core.relayed.delete(key);
    r.line.streams.delete(r.there);
    r.line.send(wire.encode(r.there, wire.CLOSE));
    conn.with((out) => out.close(here));
    return true;
  }
  const r = core.relayed.get(key);
  if (!r) return false;
  const resize = kind === wire.RESIZE && payload.byteLength === 4;
  if (r.params["observe"] !== true && (kind === wire.DATA || resize || (kind === wire.FOCUS && payload[0] === 1))) {
    r.activeAt = now();
    if (r.sizePending && !resize) {
      resendSize(r);
      r.sizePending = false;
    }
  }
  // What a reattach after a dropped line brings back.
  if (resize) {
    r.params["cols"] = wire.readU16(payload, 0);
    r.params["rows"] = wire.readU16(payload, 2);
    r.sizePending = false;
  } else if (kind === wire.FACTS) {
    let facts: unknown;
    try {
      facts = JSON.parse(dec.decode(payload));
    } catch {
      facts = undefined;
    }
    if (isObject(facts)) {
      const size = facts["size"];
      delete facts["size"];
      if (r.params["size_control"] === true && isObject(size)) {
        const cols = size["cols"];
        const rows = size["rows"];
        const u16 = (v: Json | undefined): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff;
        if (u16(cols) && u16(rows) && cols > 0 && rows > 0) {
          r.params["cols"] = cols;
          r.params["rows"] = rows;
        }
      }
      for (const [name, value] of Object.entries(facts)) {
        if (value === null) continue;
        if (!isObject(r.params["display"])) r.params["display"] = {};
        (r.params["display"] as JsonObject)[name] = value;
      }
    }
  }
  // Read here: our stream to the viewer may send more, and so may the one there to us.
  if (kind === wire.CREDIT && payload.byteLength === 4) {
    const n = wire.readU32(payload);
    conn.with((out) => out.credit(here, n));
  }
  // While the line is down this goes nowhere: typing into a gap is lost, not queued.
  r.line.send(wire.encode(r.there, kind, payload));
  return true;
}

/** A viewer's connection closed: its relayed streams there end. */
export function connGone(core: Core, conn: wire.Conn): void {
  for (const [key, r] of [...core.relayed]) {
    if (r.conn !== conn) continue;
    core.relayed.delete(key);
    r.line.streams.delete(r.there);
    r.line.send(wire.encode(r.there, wire.CLOSE));
  }
}
