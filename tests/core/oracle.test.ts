// The oracle: the same client calls against a real, isolated hc that added
// two machines and against the in-app core that added two of its own, with
// ids, timestamps, ports and scratch paths normalized. Where they still
// differ, docs/in-app-core.md says why ("Differences found by the oracle test").

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { ProcessLink } from "../../upstream/doriterm/packages/client/src/process-link.ts";
import { startCore, memoryStorage, type InAppCore } from "../../src/core/index.ts";
import { within } from "../support.ts";
import { startMachines, type Machines } from "./machines-ssh.ts";

const STEP = 20_000;
const hcBin = Bun.which("hc");

interface Side {
  hc: HcConnection;
  ids: Map<string, string>;
  events: any[];
  transcript: [string, unknown][];
}

let scratch: string;
let hubEnv: Record<string, string>;
let hubMachines: Machines;
let coreMachines: Machines;
let core: InAppCore;
const hub = {} as Side;
const app = {} as Side;

function hcCommand(args: string[]) {
  return Bun.spawn([hcBin!, ...args], { cwd: scratch, env: hubEnv, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
}

async function hcRun(args: string[]): Promise<string> {
  const p = hcCommand(args);
  void p.stdin.end();
  const [out, err, status] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (status !== 0) throw new Error(`hc ${args.join(" ")}: status ${status}: ${err}`);
  return out;
}

function via(m: Machines, i: 0 | 1): string {
  const [host, port] = m.fixtures[i].address.split(":");
  return `ssh -p ${port} -i ${m.keyPath} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR tester@${host}`;
}

beforeAll(async () => {
  if (!hcBin) throw new Error("no hc on PATH");
  scratch = await mkdtemp(join(tmpdir(), "hc-oracle-"));
  hubEnv = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: scratch,
    HC_SESSION: "herdr-chromeos-oracle",
    HC_SOCKET: join(scratch, "s.sock"),
    XDG_STATE_HOME: join(scratch, "state"),
    XDG_RUNTIME_DIR: join(scratch, "run"),
    XDG_CONFIG_HOME: join(scratch, "config"),
  };
  [hubMachines, coreMachines] = await Promise.all([startMachines(), startMachines()]);
  await hcRun(["machine", "add", "--via", via(hubMachines, 0), "--name", "m1"]);
  await hcRun(["machine", "add", "--via", via(hubMachines, 1), "--name", "m2"]);
  hub.hc = await within(HcConnection.open(new ProcessLink(hcCommand(["connect"]))), STEP, "hub hello");

  core = await startCore({ storage: memoryStorage(), openLink: coreMachines.openLink, name: "oracle", log: () => {} });
  app.hc = await within(HcConnection.open(core.connect()), STEP, "in-app hello");
  for (const [i, name] of [[0, "m1"], [1, "m2"]] as const) await app.hc.call("machine.add", { target: coreMachines.fixtures[i].address, name }, { timeoutMs: STEP });

  for (const side of [hub, app]) {
    side.events = [];
    side.transcript = [];
    side.ids = new Map([[side.hc.hello.core.id, "<core>"]]);
    for (;;) {
      const { machines } = await side.hc.call("machine.list");
      if (machines.length === 2 && machines.every((m: any) => m.state === "connected")) {
        for (const m of machines) side.ids.set(m.id, `<${m.name}>`);
        break;
      }
      await Bun.sleep(50);
    }
  }
}, 60_000);

afterAll(async () => {
  hub.hc?.close();
  app.hc?.close();
  await core?.stop();
  if (scratch) await hcRun(["server", "stop"]).catch(() => {});
  await Promise.all([hubMachines?.stop(), coreMachines?.stop()]);
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

/** Replaces what differs between any two runs: ids, times, ports, scratch paths, pids. */
function normalize(side: Side, v: unknown, key = ""): unknown {
  if (typeof v === "string") {
    let s = v;
    for (const [id, name] of side.ids) s = s.replaceAll(id, name);
    s = s.replace(/\/tmp\/[^\s"']*/g, "<path>").replace(/127\.0\.0\.1:\d+/g, "<addr>");
    if (key === "target") return "<target>";
    return s;
  }
  if (typeof v === "number" && (/(_ms|_at|^ms|seq|pid|^since)$/.test(key) || key === "uptime")) return "<n>";
  if (Array.isArray(v)) return v.map((x) => normalize(side, x));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      if (k === "via") continue; // the hub reaches its machines by command, the in-app core by ssh target
      out[k] = normalize(side, (v as any)[k], k);
    }
    return out;
  }
  return v;
}

async function step(side: Side, name: string, f: () => Promise<unknown>): Promise<any> {
  try {
    const r = await f();
    side.transcript.push([name, normalize(side, r)]);
    return r;
  } catch (e: any) {
    side.transcript.push([name, { error: e.kind ?? e.code ?? e.name, message: normalize(side, e.message) }]);
    return undefined;
  }
}

async function until(p: () => Promise<boolean> | boolean, what: string) {
  const end = Date.now() + STEP;
  while (!(await p())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${STEP} ms`);
    await Bun.sleep(25);
  }
}

async function scenario(side: Side): Promise<void> {
  const { hc } = side;
  const call = (name: string, method: string, params: object = {}) => step(side, name, () => hc.call(method, params, { timeoutMs: STEP }));
  const feed = await hc.subscribe({});
  feed.onEvent((e) => side.events.push(e));

  await call("machine.list", "machine.list");
  await call("run on m1", "terminal.run", { argv: ["/bin/sh"], env: { PS1: "$ " }, on: "m1", labels: { role: "oracle" } });
  await call("run on m2", "terminal.run", { argv: ["/bin/sh"], env: { PS1: "$ " }, on: "m2" });
  await until(() => side.events.filter((e) => e.type === "created").length >= 2, "created events");
  await call("list", "terminal.list", {});
  await call("list by label", "terminal.list", { labels: { role: "oracle" } });
  await call("get m1/t1", "terminal.get", { terminal: "m1/t1" });
  await call("get by id", "terminal.get", { terminal: `${[...side.ids].find(([, n]) => n === "<m2>")![0]}/t1` });
  await call("get unknown machine", "terminal.get", { terminal: "nowhere/t1" });
  await call("get unknown terminal", "terminal.get", { terminal: "m1/t9" });
  await call("get bad address", "terminal.get", { terminal: "a/b/c" });
  await call("send", "terminal.send", { terminal: "m1/t1", text: "echo oracle-$((6*7))\r" });
  await until(async () => JSON.stringify(await hc.call("terminal.read", { terminal: "m1/t1" })).includes("oracle-42"), "echo");
  await call("label", "terminal.label", { terminal: "m1/t1", labels: { extra: "yes" } });
  await call("keys", "terminal.keys", { terminal: "m2/t1", keys: ["enter"] });
  await call("wait", "terminal.wait", { terminal: "m2/t1", timeout: 0.3 });
  await call("exec", "machine.exec", { on: "m1", argv: ["sh", "-c", "echo out; echo err >&2; exit 3"] });
  await call("exec unknown machine", "machine.exec", { on: "nowhere", argv: ["true"] });
  await call("file.write", "file.write", { on: "m1", path: "oracle.txt", data: btoa("one\ntwo\n") });
  await call("file.read", "file.read", { on: "m1", path: "oracle.txt" });
  await call("file.read missing", "file.read", { on: "m1", path: "nothing-here.txt" });
  await call("file.edit", "file.edit", { on: "m1", path: "oracle.txt", edits: [{ old: "two", new: "three" }] });
  await call("file.read edited", "file.read", { on: "m1", path: "oracle.txt" });
  await call("file.edit no match", "file.edit", { on: "m1", path: "oracle.txt", edits: [{ old: "two", new: "four" }] });

  // Documents: a machine's and the core's own.
  await call("doc.get m1 empty", "doc.get", { name: "oracle", on: "m1" });
  await call("doc.set m1", "doc.set", { name: "oracle", value: { a: 1 }, version: 0, on: "m1" });
  await call("doc.set m1 stale", "doc.set", { name: "oracle", value: { a: 2 }, version: 0, on: "m1" });
  await call("doc.get m1", "doc.get", { name: "oracle", on: "m1" });
  await call("doc.set own", "doc.set", { name: "oracle-own", value: [1, 2], version: 0 });
  await call("doc.get own", "doc.get", { name: "oracle-own" });
  await call("doc.set own stale", "doc.set", { name: "oracle-own", value: [3], version: 0 });
  await call("doc.set own bad name", "doc.set", { name: "Bad Name", value: 1, version: 0 });

  // Machines.
  await call("add taken name", "machine.add", { target: "127.0.0.1:1", name: "m1" });
  await call("add bad name", "machine.add", { target: "127.0.0.1:1", name: "Bad" });
  await call("rename to taken", "machine.rename", { machine: "m2", new_name: "m1" });
  await call("rename", "machine.rename", { machine: "m2", new_name: "box" });
  await until(() => side.events.some((e) => e.type === "created" && e.terminal === "box/t1"), "renamed");
  await call("get after rename", "terminal.get", { terminal: "box/t1" });
  await call("get old name", "terminal.get", { terminal: "m2/t1" });
  await call("rename unknown", "machine.rename", { machine: "nowhere", new_name: "x" });

  // Attach: the reply, and what comes on the stream.
  const reply = await step(side, "attach", async () => {
    const s = await hc.attach({ terminal: "m1/t1", cols: 60, rows: 20 });
    let text = "";
    s.onData((b) => (text += new TextDecoder().decode(b)));
    s.write(new TextEncoder().encode("echo attached-$((2*3))\r"));
    await until(() => text.includes("attached-6\r\n"), "attached echo");
    s.resize(70, 22);
    await until(async () => (await hc.call("terminal.get", { terminal: "m1/t1" })).cols === 70, "resize");
    s.close();
    return { terminal: s.terminal };
  });
  void reply;
  await step(side, "attach unknown", () => hc.attach({ terminal: "m1/t9", cols: 60, rows: 20 }));

  await call("kill m1/t1", "terminal.kill", { terminal: "m1/t1" });
  await until(() => side.events.some((e) => e.type === "finished" && e.terminal === "m1/t1"), "finished");
  await call("rm m1/t1", "terminal.rm", { terminal: "m1/t1" });
  await call("kill box/t1", "terminal.kill", { terminal: "box/t1" });
  await call("machine.rm", "machine.rm", { machine: "box" });
  await until(() => side.events.some((e) => e.type === "removed" && e.terminal === "box/t1"), "removed on rm");
  await call("machine.rm unknown", "machine.rm", { machine: "box" });
  await call("machine.list after", "machine.list");
  await call("list after", "terminal.list", { all: true });
  feed.close();
}

/** Calls on the core itself, and a machine gone: where the two may differ by design. */
async function onTheCore(side: Side, machines: Machines): Promise<void> {
  const { hc } = side;
  const call = (name: string, method: string, params: object = {}) => step(side, name, () => hc.call(method, params, { timeoutMs: STEP }));
  await call("server.status", "server.status");
  await call("templates.list", "templates.list");
  await call("run here", "terminal.run", { argv: ["/bin/true"] });
  await call("exec here", "machine.exec", { argv: ["true"] });
  await call("file.read here", "file.read", { path: "/etc/hostname" });
  await call("get here", "terminal.get", { terminal: "t1" });
  await call("get by core name", "terminal.get", { terminal: `${hc.hello.core.name}/t1` });
  await call("list here", "terminal.list", { all: true });
  await call("wait here", "terminal.wait", { terminal: "t1", timeout: 0.1 });
  await call("unknown method", "no.such.method");
  await call("bad params", "terminal.get", { terminal: 7 });
  await call("connect unknown", "machine.connect", { machine: "nowhere" });
  // The line to m1 goes; its sshd no longer answers.
  await machines.fixtures[0].stop();
  await until(async () => (await hc.call("machine.list")).machines[0].state !== "connected", "m1 down");
  await call("connect m1 down", "machine.connect", { machine: "m1" });
  await call("get m1 down", "terminal.get", { terminal: "m1/t2" });
  await call("list m1 down", "terminal.list", {});
}

/** The events a client saw, in order, without the noise only timing decides. */
function eventLog(side: Side): unknown[] {
  return side.events
    .filter((e) => !["activity", "status", "title", "resized", "doc"].includes(e.type) || (e.type === "doc" && e.data?.name?.startsWith("oracle")))
    .map((e) => normalize(side, { type: e.type, terminal: e.terminal, machine: e.machine, doc: e.type === "doc" ? e.data?.name : undefined }));
}

/** Compares the steps from `from` on: equal, or as KNOWN says they differ. */
function compare(from: number): void {
  const names = (side: Side) => side.transcript.slice(from).map(([n]) => n);
  expect(names(app)).toEqual(names(hub));
  for (let i = from; i < hub.transcript.length; i++) {
    const [name, want] = hub.transcript[i]!;
    const got = app.transcript[i]![1];
    const known = KNOWN[name];
    if (known) known(want, got);
    else expect({ [name]: got }).toEqual({ [name]: want });
  }
}

function dump(file: string, v: unknown) {
  if (process.env["ORACLE_DUMP"]) return Bun.write(join(process.env["ORACLE_DUMP"], file), JSON.stringify(v, null, 1));
}

describe("the oracle: a real hc that added two machines", () => {
  test("hello", async () => {
    await dump("hello.json", { hub: hub.hc.hello, app: app.hc.hello });
    const pick = (h: any) => ({ version: h.version, generation: h.generation, framed: h.framed, keeps: h.keeps_running_after_logout, linger: h.logout_linger_user });
    expect(pick(app.hc.hello)).toEqual(pick(hub.hc.hello));
    const minus = (a: string[], b: string[]) => a.filter((x) => !b.includes(x)).sort();
    // [hub] Left out: what the in-app core does not do. The released hc
    // 0.1.23 has no size_control yet; herdr-core 0b968a2f4218 has (and home).
    expect(minus(hub.hc.hello.features, app.hc.hello.features)).toEqual(["put_chunks", "restart_environment"]);
    expect(minus(app.hc.hello.features, hub.hc.hello.features)).toEqual(["size_control"]);
    expect(minus(hub.hc.hello.methods, app.hc.hello.methods)).toEqual(["rpc.discover", "server.restart", "server.stop", "terminal.put_abort", "terminal.put_begin", "terminal.put_chunk", "terminal.put_finish"]);
    expect(minus(app.hc.hello.methods, hub.hc.hello.methods)).toEqual([]);
  });

  test("the same calls, the same answers, the same events", async () => {
    await scenario(hub);
    await scenario(app);
    await dump("hub.json", { t: hub.transcript, e: eventLog(hub) });
    await dump("app.json", { t: app.transcript, e: eventLog(app) });
    compare(0);
    expect(eventLog(app)).toEqual(eventLog(hub));
  }, 120_000);
});

describe("the oracle: calls on the core itself, and a machine gone", () => {
  test("the same where they can be, the documented difference where not", async () => {
    const from = hub.transcript.length;
    await onTheCore(hub, hubMachines);
    await onTheCore(app, coreMachines);
    await dump("hub2.json", hub.transcript.slice(from));
    await dump("app2.json", app.transcript.slice(from));
    compare(from);
  }, 120_000);
});

/** `v` without the keys named, deep. */
function without(v: any, keys: string[]): any {
  if (Array.isArray(v)) return v.map((x) => without(x, keys));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => !keys.includes(k)).map(([k, x]) => [k, without(x, keys)]));
  return v;
}

const NEEDS_TARGET = { error: "needs_target", message: "this core has no terminals or files of its own; name a machine with on" };
const NO_T1 = { error: "not_found", message: 'no terminal "t1"' };

/** Steps whose answers differ by design; each is in docs/in-app-core.md. */
const KNOWN: Record<string, (hub: any, app: any) => void> = {
  // The core's own name: the hub's is its host's, the in-app core's the app's.
  "server.status": (h, a) => expect(without(a, ["name"])).toEqual(without(h, ["name"])),
  // [hub] Nothing runs on the in-app core itself.
  "run here": (_, a) => expect(a).toEqual(NEEDS_TARGET),
  "exec here": (_, a) => expect(a).toEqual(NEEDS_TARGET),
  "file.read here": (_, a) => expect(a).toEqual(NEEDS_TARGET),
  "get here": (h, a) => (expect(h.address).toBe("t1"), expect(a).toEqual(NO_T1)),
  "get by core name": (h, a) => (expect(h.address).toBe("t1"), expect(a).toEqual(NO_T1)),
  "wait here": (h, a) => (expect(h.terminal).toBe("t1"), expect(a).toEqual(NO_T1)),
  "list here": (h, a) => {
    expect(a.machines).toEqual(h.machines);
    expect(h.terminals.map((t: any) => t.address)).toEqual(["t1"]);
    expect(a.terminals).toEqual([]);
  },
  // How a link fails is told in the link's own words: ssh's stderr there,
  // the socket's error here.
  "connect m1 down": (h, a) => {
    expect(without(a, ["why"])).toEqual(without(h, ["why"]));
    expect(a.why).toMatch(/^cannot reach ssh:\/\/<addr>: /);
  },
  "get m1 down": (h, a) => {
    expect(a.error).toBe(h.error);
    expect(a.message).toMatch(/^m1 is unreachable: cannot reach ssh:\/\/<addr>: /);
  },
  "list m1 down": (h, a) => {
    expect(without(a.machines, ["why"])).toEqual(without(h.machines, ["why"]));
    expect([a.terminals, a.hidden_finished]).toEqual([[], 0]); // the hub's own finished t1 is hidden there
    expect([h.terminals, h.hidden_finished]).toEqual([[], 1]);
  },
};
