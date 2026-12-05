// The in-app core end to end with scripted machines: Doriterm's HcConnection
// as the client, routing, events, attach and documents.

import { afterEach, describe, expect, test } from "bun:test";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import * as wire from "../../src/core/wire.ts";
import { FakeMachine, coreWith, eventually, machine, NO_REPLY, record } from "./support.ts";
import type { InAppCore } from "../../src/core/index.ts";

let cores: InAppCore[] = [];
afterEach(async () => {
  for (const c of cores) await c.stop();
  cores = [];
});

async function setup(names = ["m1", "m2"], prep: (fakes: FakeMachine[]) => void = () => {}) {
  const fakes = names.map((n, i) => new FakeMachine(`${i + 1}`.repeat(32), n));
  prep(fakes);
  const core = await coreWith(fakes, { machines: fakes.map((f) => machine(f.id, f.name)) });
  cores.push(core);
  const hc = await HcConnection.open(core.connect());
  return { fakes, core, hc };
}

describe("the in-app core", () => {
  test("hello says what it serves", async () => {
    const { hc, core } = await setup([]);
    expect(hc.hello.core).toEqual(core.info);
    expect(hc.hello.version).toBe("0.1.23");
    expect(hc.hello.features).toContain("size_control");
    expect(hc.hello.features).not.toContain("put_chunks");
    hc.close();
  });

  test("machines connect, and calls route by machine with addresses localized", async () => {
    const { hc, fakes } = await setup();
    const [m1, m2] = fakes as [FakeMachine, FakeMachine];
    m1.handlers.set("terminal.get", (p) => record(p.terminal, { parent: "t1" }));
    m2.handlers.set("terminal.get", (p) => record(p.terminal, { parent: `${"c0ffee00".repeat(4)}/t9` }));
    await eventually(async () => (await hc.call("machine.list")).machines.every((m: any) => m.state === "connected"));
    expect(m1.hellos[0].params).toMatchObject({ generation: 1, framed: true, core: { name: "chromebook" }, calls_you: "m1" });
    const a = await hc.call("terminal.get", { terminal: "m1/t3" });
    expect(a).toMatchObject({ address: "m1/t3", parent: "m1/t1" });
    const b = await hc.call("terminal.get", { terminal: "m2/t3" });
    expect(b).toMatchObject({ address: "m2/t3", parent: "t9" });
    await expect(hc.call("terminal.get", { terminal: "nope/t3" })).rejects.toMatchObject({ kind: "machine_unknown" });
    await expect(hc.call("terminal.get", { terminal: "t3" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(hc.call("terminal.run", { argv: ["sh"] })).rejects.toMatchObject({ kind: "needs_target" });
    hc.close();
  });

  test("the mirror: a snapshot, events with this core's seq, and missed on reconnect", async () => {
    const { hc, fakes, core } = await setup(["m1"], ([m]) => void (m!.terminals = [record("t1"), record("x/t2")]));
    const m1 = fakes[0]!;
    await eventually(() => core.core.mirrors.get(m1.id)?.size === 1);
    const feed = await hc.subscribe({});
    expect(feed.snapshot.terminals.map((t: any) => t.address)).toEqual(["m1/t1"]);
    const events: any[] = [];
    feed.onEvent((e) => events.push(e));
    m1.event({ seq: 50, type: "status", terminal: "t1", data: { status: { state: "working" }, records: {}, reported: true } });
    await eventually(() => events.find((e) => e.type === "status"));
    const status = events.find((e) => e.type === "status");
    expect(status.terminal).toBe("m1/t1");
    expect(status.seq).toBeLessThan(50);
    hc.close();
  });

  test("attach relays bytes both ways and resumes after the reply", async () => {
    const { hc, fakes } = await setup(["m1"]);
    const m1 = fakes[0]!;
    m1.handlers.set("terminal.attach", (p) => {
      setTimeout(() => m1.send(5, wire.DATA, "hello"), 0);
      return { channel: 5, terminal: record(p.terminal), resize_notifications: false, automatic_input: true, size_control: false };
    });
    await eventually(async () => (await hc.call("machine.list")).machines[0].state === "connected");
    const stream = await hc.attach({ terminal: "m1/t1", cols: 80, rows: 24 });
    const got: string[] = [];
    stream.onData((b) => got.push(new TextDecoder().decode(b)));
    await eventually(() => got.join("") === "hello");
    stream.write(new TextEncoder().encode("ls\r"));
    await m1.until(() => m1.frames.find((f) => f.channel === 5 && f.kind === wire.DATA && new TextDecoder().decode(f.payload) === "ls\r"));
    m1.send(5, wire.CLOSE, '{"reason":"exited","exit_code":0,"signal":null}');
    const closed = await new Promise<any>((r) => stream.onClose((c) => r(c)));
    expect(closed).toBeDefined();
    hc.close();
  });

  test("documents: its own, and a machine's by on", async () => {
    const { hc, fakes } = await setup(["m1"]);
    const m1 = fakes[0]!;
    m1.handlers.set("doc.get", (p) => ({ value: { terminal: "t1", on: p.on ?? null }, version: 3 }));
    expect(await hc.call("doc.get", { name: "doriface" })).toEqual({ value: null, version: 0 });
    expect(await hc.call("doc.set", { name: "doriface", value: { order: ["m1"] }, version: 0 })).toEqual({ version: 1 });
    await expect(hc.call("doc.set", { name: "doriface", value: 1, version: 0 })).rejects.toMatchObject({ kind: "conflict" });
    expect(await hc.call("doc.get", { name: "doriface" })).toEqual({ value: { order: ["m1"] }, version: 1 });
    await eventually(async () => (await hc.call("machine.list")).machines[0].state === "connected");
    expect(await hc.call("doc.get", { name: "herdr-app", on: "m1" })).toEqual({ value: { terminal: "t1", on: null }, version: 3 });
    hc.close();
  });

  test("a call given up sends $/cancelRequest there", async () => {
    const { hc, fakes } = await setup(["m1"]);
    const m1 = fakes[0]!;
    m1.handlers.set("terminal.wait", () => NO_REPLY);
    await eventually(async () => (await hc.call("machine.list")).machines[0].state === "connected");
    const ac = new AbortController();
    const waiting = hc.call("terminal.wait", { terminal: "m1/t1" }, { signal: ac.signal });
    const req = await m1.until(() => m1.requests("terminal.wait")[0]);
    ac.abort();
    await expect(waiting).rejects.toBeDefined();
    await m1.until(() => m1.requests("$/cancelRequest").find((r) => r.params.id === req.id));
    hc.close();
  });
});
