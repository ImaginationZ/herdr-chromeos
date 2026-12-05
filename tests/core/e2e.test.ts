// The in-app core end to end: Doriterm's HcConnection, unchanged, against the
// in-app core, which reaches two real, isolated hc machines (testsshd) over
// this project's SSH in WebAssembly with one device key.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import type { EventFeed } from "../../upstream/doriterm/packages/client/src/event-feed.ts";
import { startCore, memoryStorage, type InAppCore } from "../../src/core/index.ts";
import { within } from "../support.ts";
import { startMachines, type Machines } from "./machines-ssh.ts";

const STEP = 15_000;
let ms: Machines;
let core: InAppCore;
let hc: HcConnection;
const storage = memoryStorage();

beforeAll(async () => {
  ms = await startMachines();
  core = await startCore({ storage, openLink: ms.openLink, name: "Test Chromebook", log: () => {} });
  hc = await within(HcConnection.open(core.connect()), STEP, "hello");
});
afterAll(async () => {
  hc?.close();
  await core?.stop();
  await ms?.stop();
});

async function until<T>(probe: () => Promise<T | undefined | false> | T | undefined | false, what: string, ms = STEP): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false) return v as T;
    if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function screen(stream: Awaited<ReturnType<HcConnection["attach"]>>): { text: () => string } {
  let text = "";
  const dec = new TextDecoder();
  stream.onData((b) => (text += dec.decode(b)));
  return { text: () => text };
}

describe("the in-app core with two machines over SSH", () => {
  let feed: EventFeed;
  const events: any[] = [];

  test("hello: its own identity", () => {
    expect(hc.hello.core.name).toBe("test-chromebook");
    expect(hc.hello.core.id).toMatch(/^[0-9a-f]{32}$/);
    expect(storage.state.core).toEqual(hc.hello.core);
  });

  test("machine.add both, by the same device key; they connect", async () => {
    const [f1, f2] = ms.fixtures;
    const a = await hc.call("machine.add", { target: f1.address, name: "m1" }, { timeoutMs: STEP });
    const b = await hc.call("machine.add", { target: f2.address, name: "m2" }, { timeoutMs: STEP });
    expect(a).toMatchObject({ name: "m1", target: `ssh://${f1.address}`, via: false, version: "0.1.23" });
    expect(b.id).not.toBe(a.id);
    await expect(hc.call("machine.add", { target: f1.address, name: "again" }, { timeoutMs: STEP })).rejects.toMatchObject({ kind: "already_added" });
    await expect(hc.call("machine.add", { target: f1.address, name: "m2" })).rejects.toMatchObject({ kind: "name_taken" });
    await until(async () => (await hc.call("machine.list")).machines.every((m: any) => m.state === "connected"), "connected");
    await core.core.saved();
    expect(storage.state.machines?.map((m) => m.name)).toEqual(["m1", "m2"]);
    feed = await hc.subscribe({});
    feed.onEvent((e) => events.push(e));
  });

  test("overlapping terminal ids on two machines never cross", async () => {
    const one = await hc.call("terminal.run", { argv: ["/bin/sh"], env: { PS1: "$ " }, on: "m1" }, { timeoutMs: STEP });
    const two = await hc.call("terminal.run", { argv: ["/bin/sh"], env: { PS1: "$ " }, on: "m2" }, { timeoutMs: STEP });
    expect(one.address).toBe("m1/t1");
    expect(two.address).toBe("m2/t1");
    await until(() => events.some((e) => e.type === "created" && e.terminal === "m1/t1") && events.some((e) => e.type === "created" && e.terminal === "m2/t1"), "created events");
    const list = await hc.call("terminal.list", {});
    expect(list.terminals.map((t: any) => t.address).sort()).toEqual(["m1/t1", "m2/t1"]);
    expect(list.machines.map((m: any) => [m.name, m.state])).toEqual([["m1", "connected"], ["m2", "connected"]]);

    const s1 = await hc.attach({ terminal: "m1/t1", cols: 80, rows: 24 });
    const s2 = await hc.attach({ terminal: "m2/t1", cols: 80, rows: 24 });
    expect(s1.terminal.address).toBe("m1/t1");
    const v1 = screen(s1);
    const v2 = screen(s2);
    s1.write(new TextEncoder().encode("echo on-one\r"));
    s2.write(new TextEncoder().encode("echo on-two\r"));
    await until(() => v1.text().includes("on-one\r\n") && v2.text().includes("on-two\r\n"), "echoes");
    expect(v1.text()).not.toContain("on-two");
    expect(v2.text()).not.toContain("on-one");
    s1.resize(100, 30);
    await until(async () => (await hc.call("terminal.get", { terminal: "m1/t1" })).cols === 100, "resize there");
    s1.close();
    s2.close();
  });

  test("documents: the core's own and each machine's", async () => {
    expect(await hc.call("doc.set", { name: "doriface", value: { order: ["m2", "m1"] }, version: 0 })).toEqual({ version: 1 });
    await until(() => storage.state.docs?.["doriface"]?.version === 1, "saved");
    const there = await hc.call("doc.get", { name: "herdr-app", on: "m1" });
    expect(there.version).toBe(0);
    await hc.call("doc.set", { name: "herdr-app", value: { address: "t1" }, version: 0, on: "m1" });
    expect(await hc.call("doc.get", { name: "herdr-app", on: "m1" })).toEqual({ value: { address: "t1" }, version: 1 });
    expect(await hc.call("doc.get", { name: "herdr-app", on: "m2" })).toEqual({ value: null, version: 0 });
    await until(() => events.find((e) => e.type === "doc" && e.machine === "m1" && e.data.name === "herdr-app"), "the machine's doc event");
    expect(events.find((e) => e.type === "doc" && e.machine === undefined && e.data.name === "doriface")).toBeDefined();
  });

  test("rename: the mirror moves, the terminals answer under the new name", async () => {
    events.length = 0;
    await hc.call("machine.rename", { machine: "m2", new_name: "box" });
    await until(() => events.some((e) => e.type === "removed" && e.terminal === "m2/t1") && events.some((e) => e.type === "created" && e.terminal === "box/t1"), "rename events");
    expect((await hc.call("terminal.get", { terminal: "box/t1" })).address).toBe("box/t1");
    await expect(hc.call("terminal.get", { terminal: "m2/t1" })).rejects.toMatchObject({ kind: "machine_unknown" });
  });

  test("kill, and remove a machine", async () => {
    const killed = await hc.call("terminal.kill", { terminal: "m1/t1" }, { timeoutMs: STEP });
    expect(killed.state).toBe("finished");
    await until(() => events.find((e) => e.type === "finished" && e.terminal === "m1/t1"), "finished event");
    await hc.call("terminal.kill", { terminal: "box/t1" }, { timeoutMs: STEP });
    events.length = 0;
    expect(await hc.call("machine.rm", { machine: "box" })).toEqual({ removed: "box" });
    await until(() => events.find((e) => e.type === "removed" && e.terminal === "box/t1"), "removed on rm");
    expect((await hc.call("machine.list")).machines.map((m: any) => m.name)).toEqual(["m1"]);
  });
});
