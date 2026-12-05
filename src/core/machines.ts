// Port of herdr-core crates/herdr-core/src/machines.rs at 0b968a2f4218
// (hc 0.1.23): machine profiles, their names, and the dial and hello over a
// line (machines.rs:21-183, 290-446). ssh itself (the command, ControlMaster,
// login, install, the Windows probe) is the app's link, not ported.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { checkName, idShaped, validName } from "./addr.ts";
import type { ByteLink } from "./link.ts";
import { RpcError, isObject, q, type JsonObject } from "./rpc.ts";
import { GENERATION, type Core } from "./runtime.ts";

export interface Machine {
  /** What this core calls it: `rohan` in `rohan/t7`. */
  name: string;
  /** How it is reached: the app's key for `openLink`. */
  target: string;
  via: boolean;
  temporary: boolean;
  session: string | null;
  /** The other core's permanent id. */
  id: string;
  /** What that core calls itself. */
  host: string;
  /** Its hc version when last seen. */
  version: string;
  keeps_running_after_logout: boolean | null;
  logout_linger_user: string | null;
}

export function updateHint(name: string): string {
  return `hc machine update ${name}`;
}

/** No machine by that name: the error lists the ones there are. */
export function unknown(machines: Machine[], name: string): RpcError {
  const names = machines.map((m) => m.name);
  const hint = names.length === 0 ? "no machines yet: hc machine add <ssh-target>" : `machines: ${names.join(", ")}`;
  return RpcError.new("machine_unknown", `unknown machine ${q(name)}`, hint);
}

/** `can@rohan:2222` in the form ssh takes it (`ssh://can@rohan:2222`). */
export function sshTarget(target: string): string {
  const at = target.lastIndexOf("@");
  const host = at < 0 ? target : target.slice(at + 1);
  const i = host.indexOf(":");
  if (i >= 0) {
    const h = host.slice(0, i);
    const port = host.slice(i + 1);
    if (!target.startsWith("ssh://") && h !== "" && port !== "" && /^[0-9]+$/.test(port)) return `ssh://${target}`;
  }
  return target;
}

/** A free name from the target's host: `can@rohan.lan` -> `rohan`; IPs stay whole. */
export function defaultName(target: string, taken: (name: string) => boolean): string | undefined {
  const t = target.startsWith("ssh://") ? target.slice(6) : target;
  const at = t.lastIndexOf("@");
  const host = (at < 0 ? t : t.slice(at + 1)).split(":")[0]!.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const ip = host.split(".").every((part) => part !== "" && /^[0-9]+$/.test(part));
  let name = ip ? host : host.split(".")[0]!;
  if (name.length > 32) name = name.slice(0, 32).replace(/-+$/, "");
  if (!idShaped(name) && !validName(name)) return undefined;
  const base = name;
  let number = 1;
  while (idShaped(name) || taken(name)) {
    number++;
    const suffix = `-${number}`;
    name = `${base.slice(0, Math.min(base.length, 32 - suffix.length)).replace(/-+$/, "")}${suffix}`;
  }
  return name;
}

/** A target goes to the app's link as one word: never an option, never two words. */
export function checkTarget(target: string): void {
  if (target === "" || target.startsWith("-") || /[\s\p{Cc}]/u.test(target)) {
    throw RpcError.invalidParams(`bad ssh target ${q(target)}`);
  }
}

/** What the pipe's line says when there is no hc there. */
export const NOT_HERE = "herdr-core is not installed here";

function unreachable(target: string, why: string): RpcError {
  return RpcError.new(
    "unreachable",
    `cannot reach ${target}: ${why}`,
    `check that \`ssh ${target}\` logs in without a password prompt (keys or an agent)`,
  );
}

/** ssh refused us a login only a person can give (`machines.rs:302-308`), or Go's ssh said so. */
export function wantsLogin(err: string): boolean {
  return (
    err.includes("Too many authentication failures") ||
    (err.includes("Permission denied") && ["publickey", "keyboard-interactive", "password"].some((k) => err.includes(k))) ||
    err.includes("unable to authenticate")
  );
}

/**
 * Why a dial failed, from what the app's link says: a `kind` it set, or the
 * words hc reads in ssh's stderr and exit status (`machines.rs:381-425`).
 */
export function classify(target: string, error: unknown): RpcError {
  if (error instanceof RpcError) return error;
  const kind = typeof error === "object" && error !== null ? (error as { kind?: unknown }).kind : undefined;
  const text = error instanceof Error ? error.message : String(error ?? "");
  if (kind === "hc_missing" || (kind === undefined && (text.includes(NOT_HERE) || /\bstatus 127\b/.test(text)))) {
    return RpcError.new("hc_missing", `hc is not installed on ${target}`, `in a terminal, \`hc machine add ${target}\` offers to copy this hc there`);
  }
  if (kind === "needs_login" || (kind === undefined && wantsLogin(text))) {
    return RpcError.new("needs_login", `${target} wants a login typed by a person (a password or a code)`, `run \`hc machine add ${target}\` in a terminal`);
  }
  const why = text.split("\n").filter((l) => l.trim() !== "").at(-1)?.trim() ?? "the connection closed";
  return unreachable(target, why || "the connection closed");
}

/** An open line to the core there, past its hello. Bytes after the hello reply are framed. */
export interface Dialed {
  link: ByteLink;
  hello: JsonObject;
  /** Takes over the link: bytes held since the hello first, then each chunk; `onEnd` once. */
  takeOver(onData: (bytes: Uint8Array) => void, onEnd: (error: Error | undefined) => void): void;
  /** Ends the link at once (hc kills the ssh child). */
  kill(): void;
}

export function kill(link: ByteLink): void {
  try {
    if (link.abort) link.abort();
    else link.close();
  } catch {
    /* already gone */
  }
}

/** Dials and says hello, with `hello` added to its params (`framed`, who we are). */
export async function dial(core: Core, m: Pick<Machine, "name" | "target" | "id">, hello: JsonObject, abort?: { aborted: boolean; onAbort?: Set<() => void> }): Promise<Dialed> {
  const target = m.target;
  // hc's 20 s covers ssh's own connect too (it spawns ssh and reads the
  // hello reply): here the link's opening counts against the same time.
  const started = Date.now();
  const noAnswer = () => unreachable(target, `no answer within ${Math.floor(core.timing.helloTimeoutMs / 1000)} s`);
  let link: ByteLink;
  try {
    link = await opened(core.openLink(m), core.timing.helloTimeoutMs, abort);
  } catch (e) {
    if (e === TIMED_OUT) throw noAnswer();
    if (e === GIVEN_UP) throw unreachable(target, "the dial was given up");
    throw classify(target, e);
  }
  const params: JsonObject = { generation: GENERATION, ...hello };
  const req = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params });
  const dec = new TextDecoder();
  let held: Uint8Array[] = [];
  let lineBuf = "";
  let pendingBytes = new Uint8Array(0);
  let onData: ((b: Uint8Array) => void) | undefined;
  let onEnd: ((e: Error | undefined) => void) | undefined;
  let ended: { error: Error | undefined } | undefined;
  let settle: ((v: { reply?: JsonObject; error?: Error | undefined; timeout?: boolean }) => void) | undefined;
  let replied = false;

  link.onData((bytes) => {
    if (replied) {
      if (onData) onData(bytes);
      else held.push(bytes.slice());
      return;
    }
    // Lines until the reply: a login may print a banner first.
    const all = new Uint8Array(pendingBytes.byteLength + bytes.byteLength);
    all.set(pendingBytes);
    all.set(bytes, pendingBytes.byteLength);
    let start = 0;
    for (;;) {
      const nl = all.indexOf(10, start);
      if (nl < 0) break;
      lineBuf = dec.decode(all.subarray(start, nl));
      start = nl + 1;
      let reply: unknown;
      try {
        reply = JSON.parse(lineBuf);
      } catch {
        continue;
      }
      if (isObject(reply) && reply["id"] === 1) {
        replied = true;
        const rest = all.slice(start);
        if (rest.byteLength > 0) held.push(rest);
        settle?.({ reply });
        return;
      }
    }
    pendingBytes = all.slice(start);
  });
  link.onClose((error) => {
    ended = { error };
    if (!replied) settle?.({ error: error ?? new Error("") });
    else onEnd?.(error);
  });
  const result = await new Promise<{ reply?: JsonObject; error?: Error | undefined; timeout?: boolean }>((resolve) => {
    const timer = setTimeout(() => resolve({ timeout: true }), Math.max(0, core.timing.helloTimeoutMs - (Date.now() - started)));
    const stop = () => resolve({ error: new Error("the dial was given up") });
    abort?.onAbort?.add(stop);
    settle = (v) => {
      clearTimeout(timer);
      abort?.onAbort?.delete(stop);
      resolve(v);
    };
    if (ended && !replied) settle({ error: ended.error ?? new Error("") });
    try {
      link.send(new TextEncoder().encode(`${req}\n`));
    } catch {
      /* the close says why */
    }
  });
  if (result.timeout) {
    kill(link);
    throw noAnswer();
  }
  if (!result.reply) {
    kill(link);
    throw classify(target, result.error);
  }
  const reply = result.reply;
  const error = reply["error"];
  if (error !== undefined) {
    kill(link);
    if (isObject(error) && isObject(error["data"]) && error["data"]["kind"] === "unsupported_generation") {
      throw RpcError.new("incompatible", `hc on ${target} speaks another protocol generation`, `in a terminal, \`hc machine add ${target}\` offers to update it`);
    }
    throw RpcError.fromJson(error);
  }
  return {
    link,
    hello: isObject(reply["result"]) ? reply["result"] : {},
    takeOver(data, end) {
      onData = data;
      onEnd = end;
      const early = held;
      held = [];
      for (const b of early) data(b);
      if (ended) end(ended.error);
    },
    kill: () => kill(link),
  };
}

const TIMED_OUT = Symbol("timed out");
const GIVEN_UP = Symbol("given up");

/** The opened link, unless the time runs out or the dial is given up first; a link that opens late is closed. */
function opened(open: Promise<ByteLink>, ms: number, abort?: { aborted: boolean; onAbort?: Set<() => void> }): Promise<ByteLink> {
  if (abort?.aborted) {
    void open.then(kill, () => {});
    return Promise.reject(GIVEN_UP);
  }
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      abort?.onAbort?.delete(stop);
      f();
    };
    const timer = setTimeout(() => finish(() => reject(TIMED_OUT)), ms);
    const stop = () => finish(() => reject(GIVEN_UP));
    abort?.onAbort?.add(stop);
    open.then(
      (link) => (done ? kill(link) : finish(() => resolve(link))),
      (e) => finish(() => reject(e)),
    );
  });
}

/** Dials, says hello and hangs up: the other core's hello, or why not. */
export async function hello(core: Core, m: Pick<Machine, "name" | "target" | "id">): Promise<JsonObject> {
  const d = await dial(core, m, {});
  d.kill();
  return d.hello;
}

export function checkSession(session: string): void {
  checkName(session);
}
