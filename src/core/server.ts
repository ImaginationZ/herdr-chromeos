// Port of herdr-core crates/herdr-core/src/server.rs at 0b968a2f4218
// (hc 0.1.23): one client connection, plain then framed (server.rs:195-265,
// 325-358, 443-680), with hc's cancellation (server.rs:16-54, 548-600). The
// socket, the daemon, plain event feeds and Home peers are not ported.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { dispatch } from "./api.ts";
import { unsubscribe } from "./events.ts";
import type { ByteLink } from "./link.ts";
import { Dropped, type CallCtx } from "./remote.ts";
import { forward, route } from "./remote/route.ts";
import { attach, connGone, relayIn } from "./remote/viewers.ts";
import { RpcError, isObject, response, type Json, type JsonObject } from "./rpc.ts";
import type { Core } from "./runtime.ts";
import * as wire from "./wire.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

interface Handled {
  reply: JsonObject | undefined;
  framed: boolean;
}

/** How a request may be cancelled (`Cancellation::for_request`, `Inflight::spawn`). */
function cancellation(request: JsonObject): "cooperative" | "abort" | undefined {
  const method = request["method"];
  const params = isObject(request["params"]) ? request["params"] : {};
  if (method === "terminal.send" || (method === "terminal.run" && params["wait"] === true)) return "cooperative";
  if (method === "machine.exec" || method === "terminal.put" || method === "terminal.wait") return "abort";
  return undefined;
}

class Inflight {
  readonly #calls: Array<{ id: string; mode: "cooperative" | "abort"; controller: AbortController }> = [];

  /** The context a request runs in; undefined for a request nothing cancels. */
  start(request: JsonObject): { ctx: CallCtx; done: () => void } {
    const mode = cancellation(request);
    if (!mode) return { ctx: {}, done: () => {} };
    const entry = { id: JSON.stringify(request["id"] ?? null), mode, controller: new AbortController() };
    this.#calls.push(entry);
    const signal = entry.controller.signal;
    return {
      ctx: mode === "cooperative" ? { cancel: signal } : { drop: signal },
      done: () => {
        const i = this.#calls.indexOf(entry);
        if (i >= 0) this.#calls.splice(i, 1);
      },
    };
  }

  cancel(id: string | undefined): void {
    for (const c of [...this.#calls]) if (id === undefined || c.id === id) c.controller.abort();
  }
}

/** Serves one client on `link` until it closes. */
export function serve(core: Core, link: ByteLink): void {
  let plainBuf = new Uint8Array(0);
  let busy = false;
  let closed = false;
  let framed: { conn: wire.Conn; reader: wire.FrameReader; end: () => void; frames: (b: Uint8Array) => void } | undefined;
  const plainInflight = new Inflight();

  const send = (bytes: Uint8Array): boolean => {
    try {
      link.send(bytes);
      return true;
    } catch {
      return false;
    }
  };

  const pump = async () => {
    if (busy) return;
    busy = true;
    try {
      while (!framed && !closed) {
        const nl = plainBuf.indexOf(10);
        if (nl < 0) break;
        const line = plainBuf.subarray(0, nl + 1);
        plainBuf = plainBuf.slice(nl + 1);
        const text = dec.decode(line);
        if (text.trim() === "") continue;
        let request: Json = null;
        try {
          request = JSON.parse(text);
        } catch {
          /* handle answers parse_error */
        }
        const { ctx, done } = plainInflight.start(isObject(request) ? request : {});
        const handled = await handle(core, undefined, text, ctx);
        done();
        if (closed) return;
        if (handled.reply) send(enc.encode(`${JSON.stringify(handled.reply)}\n`));
        if (handled.framed) {
          const rest = plainBuf;
          plainBuf = new Uint8Array(0);
          framed = framedConnection(core, link, () => (closed = true));
          if (rest.byteLength > 0) framed.frames(rest);
        }
      }
    } finally {
      busy = false;
    }
  };

  link.onData((bytes) => {
    if (closed) return;
    if (framed) return framed.frames(bytes);
    const all = new Uint8Array(plainBuf.byteLength + bytes.byteLength);
    all.set(plainBuf);
    all.set(bytes, plainBuf.byteLength);
    plainBuf = all;
    void pump();
  });
  link.onClose(() => {
    if (closed) return;
    closed = true;
    if (framed) framed.end();
    else plainInflight.cancel(undefined);
  });
}

function framedConnection(core: Core, link: ByteLink, onEnd: () => void) {
  const conn = new wire.Conn();
  const reader = new wire.FrameReader();
  const inflight = new Inflight();
  let ended = false;
  let flushing = false;

  const end = () => {
    if (ended) return;
    ended = true;
    onEnd();
    unsubscribe(core, conn, undefined);
    connGone(core, conn);
    core.local?.detach(conn, undefined);
    conn.gone = true;
    conn.stop.aborted = true;
    for (const f of [...conn.stop.onAbort]) f();
    conn.stop.onAbort.clear();
    inflight.cancel(undefined);
    try {
      link.close();
    } catch {
      /* already closed */
    }
  };

  // The writer: whatever the outbox hands out, control first, then streams by credit.
  conn.onWake = () => {
    if (flushing || ended) return;
    flushing = true;
    queueMicrotask(() => {
      flushing = false;
      if (ended) return;
      for (;;) {
        const frame = conn.outbox.nextFrame();
        if (!frame) break;
        try {
          link.send(frame);
        } catch {
          return end();
        }
      }
    });
  };
  conn.onOverflow = () => {
    core.log("core: a client stopped reading its replies: disconnected");
    queueMicrotask(end);
  };

  const onFrame = (f: wire.Frame) => {
    const { channel, kind, payload } = f;
    if (channel !== 0 && relayIn(core, conn, channel, kind, payload)) return;
    if (channel !== 0 && kind !== wire.CREDIT && kind !== wire.CLOSE && core.local?.frame(conn, channel, kind, payload)) return;
    if (channel === 0) {
      if (kind !== wire.DATA) return;
      let request: Json = null;
      try {
        request = JSON.parse(dec.decode(payload));
      } catch {
        /* handle answers parse_error */
      }
      const req = isObject(request) ? request : {};
      if (req["method"] === "$/cancelRequest") {
        const p = isObject(req["params"]) ? req["params"] : {};
        inflight.cancel(JSON.stringify(p["id"] ?? null));
        return;
      }
      // Calls run side by side so a slow one never holds up typing.
      const { ctx, done } = inflight.start(req);
      void handle(core, conn, payload, ctx).then((handled) => {
        done();
        if (!handled.reply || conn.gone) return;
        const reply = handled.reply;
        conn.with((out) => {
          out.control(wire.encode(0, wire.DATA, JSON.stringify(reply)));
          const result = reply["result"];
          const ch = isObject(result) ? result["channel"] : undefined;
          if (typeof ch === "number" && Number.isInteger(ch) && ch >= 0) out.resume(ch);
        });
      });
      return;
    }
    if (kind === wire.CREDIT && payload.byteLength === 4) {
      const n = wire.readU32(payload);
      conn.with((out) => out.credit(channel, n));
    } else if (kind === wire.CLOSE) {
      unsubscribe(core, conn, channel);
      core.local?.detach(conn, channel);
      conn.with((out) => out.close(channel));
    }
    // DATA, AUTOMATIC_INPUT, RESIZE, FOCUS, FACTS on a channel that is no viewer's: nothing to do.
  };

  return {
    conn,
    reader,
    end,
    frames(bytes: Uint8Array) {
      if (ended) return;
      let frames: wire.Frame[];
      try {
        frames = reader.push(bytes);
      } catch {
        return end();
      }
      for (const f of frames) {
        if (ended) return;
        onFrame(f);
      }
    },
  };
}

/** One message: routed to a machine, or answered here (server.rs:633-680). */
export async function handle(core: Core, conn: wire.Conn | undefined, message: Uint8Array | string, ctx: CallCtx): Promise<Handled> {
  const text = typeof message === "string" ? message : dec.decode(message);
  let request: Json;
  try {
    request = JSON.parse(text);
  } catch (e) {
    return { reply: response(null, { err: RpcError.parseError(e instanceof Error ? e.message : String(e)) }), framed: false };
  }
  const req: JsonObject = isObject(request) ? request : {};
  const method = req["method"];
  if (typeof method !== "string") {
    return { reply: response(req["id"] ?? null, { err: RpcError.invalidRequest("missing method") }), framed: false };
  }
  const params = req["params"] ?? null;
  let result: { ok: Json } | { err: RpcError };
  try {
    const to = route(core, method, params);
    let value: Json;
    if (to && method === "terminal.attach") {
      if (!conn) throw RpcError.new("needs_framed", "attach needs a framed connection", "send hello with framed: true first, or use `hc attach`");
      value = await attach(core, conn, to.machine, to.params, ctx);
    } else if (to) {
      value = await forward(core, to.machine, method, to.params, ctx);
    } else {
      value = await dispatch({ core, conn, ctx }, method, params);
    }
    result = { ok: value };
  } catch (e) {
    // An aborted call (machine.exec, terminal.put, terminal.wait) gets no reply.
    if (e instanceof Dropped) return { reply: undefined, framed: false };
    if (e instanceof RpcError) result = { err: e };
    else {
      core.log(`core: ${method} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      result = { err: RpcError.internal(e instanceof Error ? e.message : String(e)) };
    }
  }
  if (ctx.drop?.aborted) return { reply: undefined, framed: false };
  const framed = "ok" in result && method === "hello" && isObject(result.ok) && result.ok["framed"] === true;
  // Requests without an id are notifications: no reply.
  const reply = "id" in req ? response(req["id"] ?? null, result) : undefined;
  return { reply, framed };
}
