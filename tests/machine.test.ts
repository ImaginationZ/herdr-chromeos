// app/machine.ts and app/session.ts against testsshd: host key pinning and
// its fail-closed rule, the in-app core's lines on SSH, connecting again
// after a drop, revalidating after a wake, and letting go while hidden.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import { configOf, HostKeyChangedError, SshLines, targetOf, type MachineConfig, type Pin } from "../app/machine.ts";
import { deviceKey } from "../app/device-key.ts";
import { addMachine, AppCore, call } from "../app/session.ts";
import { coreStorage, PinStore, type Kv } from "../app/store.ts";
import { memoryStorage, startCore } from "../src/core/index.ts";
import { loadWasm, nodeCarrier, splitAddress, startTestSshd, within, type Fixture } from "./support.ts";

const STEP = 15_000;
let f: Fixture;
let config: MachineConfig;

beforeAll(async () => {
  await loadWasm();
  f = await startTestSshd();
  const [host, port] = splitAddress(f.address);
  config = { host, port, user: "tester" };
});
afterAll(async () => f?.stop());

function memoryKv(): Kv & { m: Map<string, unknown> } {
  const m = new Map<string, unknown>();
  return { m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)) };
}

function mapPins(initial: Record<string, Pin> = {}) {
  const m = new Map(Object.entries(initial));
  return { m, get: (a: string) => m.get(a), set: (a: string, p: Pin) => void m.set(a, p) };
}

function lines(opts: { confirm?: () => Promise<boolean>; pins?: ReturnType<typeof mapPins> } = {}) {
  const carriers: Awaited<ReturnType<typeof nodeCarrier>>[] = [];
  let asked = 0;
  const pins = opts.pins ?? mapPins();
  const l = new SshLines({
    privateKey: f.key,
    pins,
    idleMs: 200,
    openCarrier: async (host, port) => {
      const c = await nodeCarrier(host, port);
      carriers.push(c);
      return c;
    },
    confirm: async () => {
      asked++;
      return (opts.confirm ?? (async () => true))();
    },
  });
  return { l, pins, carriers, asked: () => asked };
}

async function app(l: SshLines) {
  const core = await startCore({ storage: memoryStorage(), openLink: l.openLink, name: "test", log: () => {} });
  return new AppCore(core, l, 3_000);
}

async function until(probe: () => boolean | Promise<boolean>, what: string, ms = STEP): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("targets", () => {
  test("a config and its target round-trip, IPv6 included", () => {
    expect(targetOf({ host: "devbox.lan", port: 22, user: "z" })).toBe("ssh://z@devbox.lan:22");
    expect(configOf("ssh://z@devbox.lan:22")).toEqual({ host: "devbox.lan", port: 22, user: "z" });
    expect(configOf(targetOf({ host: "::1", port: 2222, user: "z" }))).toEqual({ host: "::1", port: 2222, user: "z" });
    expect(() => configOf("devbox")).toThrow(/user@host:port/);
  });
});

describe("SshLines", () => {
  test("asks once, pins the key, and does not ask again", async () => {
    const a = lines();
    await a.l.check(config);
    expect(a.asked()).toBe(1);
    expect(a.pins.get(f.address)?.fingerprint).toBe(f.fingerprint);
    const b = lines({ pins: a.pins, confirm: async () => Promise.reject(new Error("must not be asked: the key is pinned")) });
    await b.l.check(config);
    expect(b.asked()).toBe(0);
  });

  test("a declined key is not pinned and the connection fails", async () => {
    const a = lines({ confirm: async () => false });
    await expect(a.l.check(config)).rejects.toThrow(/host key rejected/);
    expect(a.pins.m.size).toBe(0);
  });

  test("a changed key fails closed without asking", async () => {
    const a = lines({ pins: mapPins({ [f.address]: { type: "ssh-ed25519", fingerprint: "SHA256:somethingelse" } }) });
    await expect(a.l.check(config)).rejects.toBeInstanceOf(HostKeyChangedError);
    expect(a.asked()).toBe(0);
  });

  test("the lines of one machine share one connection, closed once none is left", async () => {
    const a = lines();
    const one = await a.l.link(config);
    const two = await a.l.link(config);
    expect(a.carriers.length).toBe(1);
    one.close();
    two.close();
    await until(() => a.l.open === 0, "idle connection closed");
  });

  test("after a drop, the next line connects again", async () => {
    const a = lines();
    const first = await a.l.link(config);
    a.carriers[0]!.socket.destroy();
    await until(() => a.l.open === 0, "dropped");
    const second = await a.l.link(config);
    expect(a.carriers.length).toBe(2);
    first.close();
    second.close();
  });
});

describe("AppCore", () => {
  test("adds a machine; Doriterm's client sees its terminals under its name", async () => {
    const a = lines();
    const s = await app(a.l);
    const name = await addMachine(s, config);
    expect(name).toBe("127.0.0.1");
    expect(a.carriers.length).toBe(1);
    const hc = await within(HcConnection.open(await s.openHcLink()), STEP, "hello");
    const list = await hc.call("terminal.list", {});
    expect(list.machines.map((m: any) => [m.name, m.state])).toEqual([["127.0.0.1", "connected"]]);
    expect(await addMachine(s, config)).toBe("127.0.0.1"); // already added
    hc.close();
    await s.core.stop();
  });

  test("release lets go of the lines and links; links wait for resume", async () => {
    const a = lines();
    const s = await app(a.l);
    await addMachine(s, config);
    const hc = await within(HcConnection.open(await s.openHcLink()), STEP, "hello");
    const closed = new Promise<void>((r) => hc.onClose?.(() => r()) ?? r());
    s.release();
    expect(s.paused).toBe(true);
    await within(closed, STEP, "client closed by release");
    await until(() => a.l.open === 0, "SSH let go");
    let opened = false;
    const waiting = s.openHcLink().then((l) => ((opened = true), l));
    await new Promise((r) => setTimeout(r, 500));
    expect(opened).toBe(false);
    s.resume();
    const again = await within(HcConnection.open(await waiting), STEP, "hello again");
    await until(async () => (await again.call("machine.list")).machines[0].state === "connected", "line up again");
    expect(a.carriers.length).toBe(2);
    again.close();
    await s.core.stop();
  });

  test("an attempt abandoned while released opens nothing when resumed", async () => {
    const a = lines();
    const s = await app(a.l);
    s.release();
    const controller = new AbortController();
    const attempt = s.openHcLink(controller.signal);
    controller.abort(new Error("the attempt's deadline"));
    await expect(attempt).rejects.toThrow(/deadline/);
    s.resume();
    await new Promise((r) => setTimeout(r, 300));
    expect(s.clients).toBe(0);
    await s.core.stop();
  });

  test("revalidate: a live connection keeps its link; a dead one closes it", async () => {
    const a = lines();
    const s = await app(a.l);
    await addMachine(s, config);
    const hc = await within(HcConnection.open(await s.openHcLink()), STEP, "hello");
    await s.revalidate();
    expect(hc.closed).toBe(false);
    expect((await hc.call("machine.list")).machines.length).toBe(1);
    const closed = new Promise<void>((r) => hc.onClose?.(() => r()) ?? r());
    a.carriers.at(-1)!.socket.destroy();
    await s.revalidate();
    await within(closed, STEP, "client closed after a lost connection");
    await s.core.stop();
  });

  test("a key the machine has not authorized: the add fails, a saved machine is needs_login", async () => {
    const a = lines();
    const s = await app(a.l);
    await addMachine(s, config);
    const saved = s.core.core.machines.map((m) => ({ ...m }));
    await s.core.stop();
    const key = await deviceKey({ get: async () => undefined, put: async () => {} });
    const other = new SshLines({ ...a.l.opts, privateKey: undefined, signer: key });
    const t = await app(other);
    await expect(addMachine(t, config)).rejects.toThrow(/unable to authenticate/);
    await t.core.stop();
    const core = await startCore({ storage: memoryStorage({ machines: saved }), openLink: other.openLink, name: "test", log: () => {} });
    await until(async () => (await call(core, "machine.list")).machines[0].state === "needs_login", "needs_login");
    await core.stop();
  });
});

describe("store", () => {
  test("the core's storage and the pins round-trip through a key-value store", async () => {
    const kv = memoryKv();
    const storage = coreStorage(kv);
    expect(await storage.load()).toEqual({});
    await storage.saveCore({ id: "0".repeat(32), name: "x" });
    await storage.saveDocs({ d: { value: 1, version: 1 } });
    expect(await storage.load()).toEqual({ core: { id: "0".repeat(32), name: "x" }, docs: { d: { value: 1, version: 1 } } });
    const pins = await PinStore.load(kv);
    await pins.set("h:22", { type: "ssh-ed25519", fingerprint: "SHA256:x" });
    expect((await PinStore.load(kv)).get("h:22")).toEqual({ type: "ssh-ed25519", fingerprint: "SHA256:x" });
  });
});
