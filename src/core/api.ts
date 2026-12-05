// Port of herdr-core crates/herdr-core/src/api.rs at 0b968a2f4218 (hc 0.1.23):
// the method table and the handlers a core with no terminals answers itself
// (hello, server.status, terminal.list, events.subscribe, machine.*,
// api.rs:194-264, 287-333, 606-827). Calls that name a machine never get here:
// server.ts routes them first.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { checkName, local, splitOnce } from "./addr.ts";
import { docGet, docSet } from "./api/doc.ts";
import { Filter, matching, subscribe, subscribed, heartbeatLine } from "./events.ts";
import { checkTarget, defaultName, hello as probe, sshTarget, unknown, type Machine } from "./machines.ts";
import { forget, keepUp, renameMirror, view, Dropped, type CallCtx } from "./remote.ts";
import { dialed, forward } from "./remote/route.ts";
import { Params, RpcError, isObject, q, type Json, type JsonObject } from "./rpc.ts";
import { GENERATION, VERSION, sleep, type Core } from "./runtime.ts";
import type { Conn } from "./wire.ts";

/**
 * [hub] hc's FEATURES (api.rs:17-29) without `restart_environment` (no
 * server.restart), `put_chunks` (no terminal.put_* pieces) and `home`.
 */
export const FEATURES = ["framed", "attach", "events", "status", "shell", "resize_notifications", "automatic_input", "size_control"] as const;

/** The methods this core serves, itself or by routing them to a machine. */
export const METHODS = [
  "hello",
  "server.status",
  "terminal.run",
  "templates.list",
  "terminal.list",
  "terminal.get",
  "terminal.kill",
  "terminal.rm",
  "terminal.keep",
  "terminal.label",
  "terminal.read",
  "terminal.attach",
  "terminal.send",
  "terminal.wait",
  "terminal.keys",
  "terminal.interrupt",
  "terminal.put",
  "machine.exec",
  "file.read",
  "file.write",
  "file.edit",
  "doc.get",
  "doc.set",
  "events.subscribe",
  "machine.add",
  "machine.list",
  "machine.connect",
  "machine.rename",
  "machine.rm",
] as const;

/** One call: the core plus the connection it came on. */
export interface Call {
  core: Core;
  /** The framed connection, if any. */
  conn: Conn | undefined;
  ctx: CallCtx;
}

export async function dispatch(call: Call, method: string, params: Json): Promise<Json> {
  const { core } = call;
  switch (method) {
    case "hello":
      return hello(core, params);
    case "server.status":
      new Params(params);
      return serverStatus(core);
    case "templates.list":
      new Params(params);
      // [hub] Templates live in each machine's config; hc does not route this call.
      return { templates: [] };
    case "terminal.list":
      return terminalList(call, params);
    case "events.subscribe":
      return eventsSubscribe(call, params);
    case "doc.get":
      return docGet(core, params);
    case "doc.set":
      return docSet(core, params);
    case "machine.add":
      return machineAdd(core, params);
    case "machine.list":
      new Params(params);
      return { machines: core.machines.map((m) => view(core, m)) };
    case "machine.connect":
      return machineConnect(call, params);
    case "machine.rename":
      return machineRename(core, params);
    case "machine.rm":
      return machineRm(core, params);
    case "terminal.run":
    case "machine.exec":
    case "file.read":
    case "file.write":
    case "file.edit":
      new Params(params);
      throw needsTarget(core);
    case "terminal.wait":
      return localWait(core, params);
    default:
      if ((METHODS as readonly string[]).includes(method)) return localTerminal(core, params);
      throw RpcError.unknownMethod(method);
  }
}

/** [hub] This core runs nothing itself: a call that would run here names a machine instead. */
function needsTarget(core: Core): RpcError {
  const names = core.machines.map((m) => m.name);
  return RpcError.new(
    "needs_target",
    "this core has no terminals or files of its own; name a machine with on",
    names.length ? `machines: ${names.join(", ")}` : "no machines yet: hc machine add <ssh-target>",
  );
}

/** `resolve` (api.rs:198-201) on a core with no terminals: the address is checked, then not found. */
function resolve(core: Core, address: string): never {
  const id = local(address, core.info.id, core.info.name);
  throw RpcError.new("not_found", `no terminal ${q(id)}`, "see `hc ls --all`");
}

function localTerminal(core: Core, params: Json): never {
  resolve(core, new Params(params).string("terminal"));
}

function localWait(core: Core, params: Json): never {
  const p = new Params(params);
  const terminal = p.optString("terminal");
  if (p.p["children"] !== undefined && p.p["children"] !== null) {
    if (terminal !== undefined) resolve(core, terminal);
    // [hub] No terminal here is anyone's parent (hc: `children_of`, api/waiting.rs:116-129).
    throw RpcError.new("needs_target", "whose children?", "name the parent");
  }
  if (terminal === undefined) throw RpcError.invalidParams("give a terminal, or children");
  resolve(core, terminal);
}

function hello(core: Core, params: Json): JsonObject {
  const p = new Params(params);
  const g = p.p["generation"];
  if (g !== undefined && g !== null) {
    if (typeof g !== "number" || !Number.isInteger(g) || g < 0) throw RpcError.invalidParams(`invalid type: ${JSON.stringify(g)}, expected u32`);
    if (g !== GENERATION) {
      throw RpcError.new("unsupported_generation", `protocol generation ${g} not supported`, `this core speaks generation ${GENERATION}`);
    }
  }
  return {
    generation: GENERATION,
    version: VERSION,
    core: { ...core.info },
    framed: p.bool("framed"),
    methods: [...METHODS],
    features: [...FEATURES],
    keeps_running_after_logout: null,
    logout_linger_user: null,
  };
}

/** [hub] There is no process or holder; the zeros are true. */
function serverStatus(core: Core): JsonObject {
  return {
    core: { ...core.info },
    version: VERSION,
    pid: 0,
    uptime_ms: Date.now() - core.started,
    holder: null,
    holders: [],
    live: 0,
    finished: 0,
    installed_by: null,
    keeps_running_after_logout: null,
    logout_linger_user: null,
  };
}

async function terminalList(call: Call, params: Json): Promise<JsonObject> {
  const { core } = call;
  const p = new Params(params);
  const all = p.bool("all");
  const labels = p.stringMap("labels");
  const machines = [...core.machines];
  const terminals: Json[] = [];
  let hidden = 0;
  // Each machine at once, each given a moment: a slow one never holds up the list.
  const asks = machines.map(async (m) => {
    const drop = new AbortController();
    const timer = setTimeout(() => drop.abort(), core.timing.listTimeoutMs);
    try {
      return await forward(core, m, "terminal.list", { all, labels }, { drop: drop.signal });
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      drop.abort();
    }
  });
  for (const r of await Promise.all(asks)) {
    if (!isObject(r)) continue;
    if (Array.isArray(r["terminals"])) terminals.push(...r["terminals"]);
    const h = r["hidden_finished"];
    hidden += typeof h === "number" && Number.isInteger(h) && h >= 0 ? h : 0;
  }
  return { terminals, hidden_finished: hidden, machines: machines.map((m) => view(core, m)) };
}

function eventsSubscribe(call: Call, params: Json): JsonObject {
  const { core, conn } = call;
  const p = new Params(params);
  // A terminal on a machine is named as it is here; one here, by its id.
  const address = (t: string): string => {
    const split = splitOnce(t);
    if (split && core.machines.some((x) => x.name === split[0])) return t;
    resolve(core, t);
  };
  const t = p.optString("terminal");
  const c = p.optString("children_of");
  const filter = new Filter({
    terminal: t === undefined ? undefined : address(t),
    childrenOf: c === undefined ? undefined : address(c),
    labels: p.stringMap("labels"),
    docs: p.stringList("docs"),
  });
  if (!conn) {
    // [hub] No plain-mode event feed (hc: server.rs:387-420).
    throw RpcError.new("needs_framed", "events need a framed connection here", "send hello with framed: true first");
  }
  const channel = conn.newChannel();
  conn.with((out) => out.open(channel));
  const terminals = matching(core, filter);
  subscribe(core, { filter, conn, channel });
  const seq = core.events.seq;
  heartbeat(core, conn, channel);
  return { seq, terminals, channel };
}

/** Heartbeats on a framed event channel until it is gone (server.rs:422-441). */
function heartbeat(core: Core, conn: Conn, channel: number): void {
  void (async () => {
    for (;;) {
      await sleep(core.timing.heartbeatMs, conn.stop);
      if (!subscribed(core, conn, channel)) return;
      const line = new TextEncoder().encode(heartbeatLine(core.events.seq));
      // Only into an empty queue: queued events already say it's alive.
      conn.with((out) => {
        if (out.queued(channel) === 0) out.data(channel, line);
      });
    }
  })();
}

/** A machine name that is free: valid, not another machine's, not this core's own. */
function freeName(core: Core, name: string): void {
  checkName(name);
  if (name === core.info.name || name === core.info.id || core.machines.some((m) => m.name === name)) {
    throw RpcError.new("name_taken", `${q(name)} is already a machine here`, "pick another with --name");
  }
}

function isFree(core: Core, name: string): boolean {
  try {
    freeName(core, name);
    return true;
  } catch {
    return false;
  }
}

async function machineAdd(core: Core, params: Json): Promise<JsonObject> {
  const p = new Params(params);
  const target0 = p.optString("target");
  const via = p.optString("via");
  if ((target0 === undefined) === (via === undefined)) throw RpcError.invalidParams("give either target or via");
  // [hub] The app's link reaches the machine: no command of hc's own.
  if (via !== undefined) throw RpcError.invalidParams("this core reaches machines only through the app's links");
  const target = sshTarget(target0!);
  checkTarget(target);
  const session = p.optString("session");
  if (session !== undefined) {
    checkName(session);
    // [hub] A session changes the remote command, which the app's link owns.
    throw RpcError.invalidParams("this core has no sessions on machines");
  }
  const temporary = p.bool("temporary");
  const given = p.optString("name");
  const name = (): string => {
    if (given !== undefined) {
      freeName(core, given);
      return given;
    }
    const made = defaultName(target, (n) => !isFree(core, n));
    if (made === undefined) throw RpcError.invalidParams(`can't make a name from ${q(target)}`).withHint("give one with --name");
    return made;
  };
  const first = name();
  const h = await probe(core, { name: first, target, id: "" });
  const text = (k: string) => {
    const c = h["core"];
    const v = isObject(c) ? c[k] : undefined;
    return typeof v === "string" ? v : "";
  };
  const machine: Machine = {
    name: name(),
    target,
    via: false,
    temporary,
    session: null,
    id: text("id"),
    host: text("name"),
    version: typeof h["version"] === "string" ? h["version"] : "",
    keeps_running_after_logout: typeof h["keeps_running_after_logout"] === "boolean" ? h["keeps_running_after_logout"] : null,
    logout_linger_user: typeof h["logout_linger_user"] === "string" ? h["logout_linger_user"] : null,
  };
  if (machine.id === core.info.id) {
    throw RpcError.invalidParams(`${machine.target} is this core`).withHint("add another machine, or another --session");
  }
  const m = core.machines.find((x) => x.id === machine.id);
  if (m) {
    // Reached another way yet the same core: a copy of that machine's disk.
    if (m.target !== machine.target || m.via !== machine.via) {
      throw RpcError.new(
        "already_added",
        `${machine.target} answers as ${m.name}'s core: it looks like a copy of ${m.name}`,
        "on the copy, stop hc and delete its core.json in hc's state folder, then add it again",
      );
    }
    throw RpcError.new("already_added", `that core is already added as ${m.name}`, `rename it: hc machine rename ${m.name} <name>`);
  }
  core.machines.push(machine);
  core.saveMachines();
  keepUp(core, machine.id);
  return { ...(machine as unknown as JsonObject) };
}

function find(core: Core, name: string): Machine {
  const m = core.machines.find((x) => x.name === name);
  if (!m) throw unknown(core.machines, name);
  return m;
}

async function machineConnect(call: Call, params: Json): Promise<JsonObject> {
  const { core } = call;
  const m = find(core, new Params(params).string("machine"));
  if (core.lines.get(m.id)?.state !== "connected") {
    keepUp(core, m.id);
    try {
      await dialed(core, m.id, call.ctx);
    } catch (e) {
      if (!(e instanceof Dropped)) throw e;
    }
  }
  return view(core, m);
}

function machineRename(core: Core, params: Json): JsonObject {
  const p = new Params(params);
  const machine = p.string("machine");
  const newName = p.string("new_name");
  const m = find(core, machine);
  if (newName !== machine) freeName(core, newName);
  m.name = newName;
  if (newName !== machine) renameMirror(core, m.id, machine, newName);
  core.saveMachines();
  return { ...(m as unknown as JsonObject) };
}

function machineRm(core: Core, params: Json): JsonObject {
  const name = new Params(params).string("machine");
  const i = core.machines.findIndex((x) => x.name === name);
  if (i < 0) throw unknown(core.machines, name);
  const [gone] = core.machines.splice(i, 1);
  forget(core, gone!.id);
  core.saveMachines();
  return { removed: gone!.name };
}
