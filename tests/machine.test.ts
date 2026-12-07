// app/machine.ts and app/session.ts against testsshd: host keys in the app's
// ~/.ssh/known_hosts and the fail-closed rule, targets through its
// ~/.ssh/config, the in-app core's lines on SSH, connecting again after a
// drop, revalidating after a wake, and letting go while hidden.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import { configOf, HostKeyChangedError, SshLines, targetOf, type MachineConfig } from "../app/machine.ts";
import { deviceKey } from "../app/device-key.ts";
import { AppHome, CONFIG, KNOWN_HOSTS, memoryHomeStore } from "../app/home.ts";
import { KnownHosts } from "../app/known-hosts.ts";
import { addMachine, AppCore, call } from "../app/session.ts";
import { resolveTarget } from "../app/ssh-config.ts";
import { coreStorage, savedPins, type Kv } from "../app/store.ts";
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
  return { m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => void m.delete(k) };
}

const knownHostsName = () => `[${config.host}]:${config.port}`;

/** A home that knows testsshd's key already (a pin, as an update brings), so each connection is one carrier. */
async function knownHome(): Promise<AppHome> {
  const home = new AppHome(memoryHomeStore());
  await new KnownHosts(home).migrate({ [f.address]: { type: "ssh-ed25519", fingerprint: f.fingerprint } });
  return home;
}

function lines(opts: { confirm?: () => Promise<boolean>; home?: AppHome } = {}) {
  const carriers: Awaited<ReturnType<typeof nodeCarrier>>[] = [];
  let asked = 0;
  const home = opts.home ?? new AppHome(memoryHomeStore());
  const l = new SshLines({
    privateKey: f.key,
    hostKeys: new KnownHosts(home),
    resolve: (target) => resolveTarget(home, target),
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
  return { l, home, carriers, asked: () => asked };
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
  test("asks once, writes the key to known_hosts, and does not ask again", async () => {
    const a = lines();
    await a.l.check(config);
    expect(a.asked()).toBe(1);
    // Asked with no connection held (no handshake timeout runs meanwhile), then connected again with the key known.
    expect(a.carriers.length).toBe(2);
    const text = (await a.home.readTextFile(KNOWN_HOSTS))!;
    expect(text).toStartWith(`${knownHostsName()} ssh-ed25519 AAAA`);
    const b = lines({ home: a.home, confirm: async () => Promise.reject(new Error("must not be asked: the key is known")) });
    await b.l.check(config);
    expect(b.asked()).toBe(0);
    expect(await a.home.readTextFile(KNOWN_HOSTS)).toBe(text);
  });

  test("a declined key is not written and the connection fails", async () => {
    const a = lines({ confirm: async () => false });
    await expect(a.l.check(config)).rejects.toThrow(/was not trusted/);
    expect(await a.home.readTextFile(KNOWN_HOSTS)).toBeNull();
  });

  test("a changed key fails closed without asking", async () => {
    const home = new AppHome(memoryHomeStore());
    await home.writeTextFile(KNOWN_HOSTS, `${knownHostsName()} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB\n`, null);
    const a = lines({ home });
    await expect(a.l.check(config)).rejects.toBeInstanceOf(HostKeyChangedError);
    expect(a.asked()).toBe(0);
  });

  test("a pin from before known_hosts: the pinned key passes without asking; another fails closed", async () => {
    const home = new AppHome(memoryHomeStore());
    await new KnownHosts(home).migrate({ [f.address]: { type: "ssh-ed25519", fingerprint: "SHA256:somethingelse" } });
    const a = lines({ home });
    await expect(a.l.check(config)).rejects.toThrow(/changed \(known ssh-ed25519 SHA256:somethingelse/);
    const ok = new AppHome(memoryHomeStore());
    await new KnownHosts(ok).migrate({ [f.address]: { type: "ssh-ed25519", fingerprint: f.fingerprint } });
    const b = lines({ home: ok, confirm: async () => Promise.reject(new Error("must not be asked: the key is pinned")) });
    await b.l.check(config);
    expect(await ok.readTextFile(KNOWN_HOSTS)).toContain(`\n${knownHostsName()} ssh-ed25519 AAAA`);
  });

  test("the lines of one machine share one connection, closed once none is left", async () => {
    const a = lines({ home: await knownHome() });
    const one = await a.l.link(config);
    const two = await a.l.link(config);
    expect(a.carriers.length).toBe(1);
    one.close();
    two.close();
    await until(() => a.l.open === 0, "idle connection closed");
  });

  test("after a drop, the next line connects again", async () => {
    const a = lines({ home: await knownHome() });
    const first = await a.l.link(config);
    a.carriers[0]!.socket.destroy();
    await until(() => a.l.open === 0, "dropped");
    const second = await a.l.link(config);
    expect(a.carriers.length).toBe(2);
    first.close();
    second.close();
  });

  test("a TCP connect that never answers (no network yet after a wake) gives up, and the next line connects", async () => {
    const home = await knownHome();
    let opens = 0;
    const l = new SshLines({
      privateKey: f.key,
      hostKeys: new KnownHosts(home),
      resolve: (target) => resolveTarget(home, target),
      idleMs: 200,
      connectTimeoutMs: 300,
      openCarrier: (host, port) => (opens++ === 0 ? new Promise(() => {}) : nodeCarrier(host, port)),
    });
    await expect(within(l.link(config), 3_000, "the first link")).rejects.toThrow(/no answer within/);
    const second = await within(l.link(config), STEP, "the second link");
    expect(opens).toBe(2);
    second.close();
  });
});

describe("AppCore", () => {
  test("adds a typed machine as a Host; Doriterm's client sees its terminals under its name", async () => {
    const a = lines({ home: await knownHome() });
    const s = await app(a.l);
    const name = await addMachine(s, config, a.home);
    expect(name).toBe("127.0.0.1");
    expect(await a.home.readTextFile(CONFIG)).toBe(`Host 127.0.0.1\n  HostName 127.0.0.1\n  User tester\n  Port ${config.port}\n`);
    expect(s.core.core.machines.map((m) => [m.name, m.target])).toEqual([["127.0.0.1", "127.0.0.1"]]);
    expect(a.carriers.length).toBe(1);
    const hc = await within(HcConnection.open(await s.openHcLink()), STEP, "hello");
    const list = await hc.call("terminal.list", {});
    expect(list.machines.map((m: any) => [m.name, m.state])).toEqual([["127.0.0.1", "connected"]]);
    expect(await addMachine(s, config, a.home)).toBe("127.0.0.1"); // already added
    expect(s.core.core.machines.length).toBe(1);
    hc.close();
    await s.core.stop();
  });

  test("release lets go of the lines and links; links wait for resume", async () => {
    const a = lines({ home: await knownHome() });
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
    const a = lines({ home: await knownHome() });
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
    const a = lines({ home: await knownHome() });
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

  test("a machine added before ssh config (ssh://user@host:port) still connects", async () => {
    const a = lines({ home: await knownHome() });
    const s = await app(a.l);
    expect(await addMachine(s, config)).toBe("127.0.0.1");
    expect(s.core.core.machines[0]!.target).toBe(targetOf(config));
    await until(async () => (await call(s.core, "machine.list")).machines[0].state === "connected", "connected");
    await s.core.stop();
  });

  test("a key the machine has not authorized: the add fails, a saved machine is needs_login", async () => {
    const a = lines({ home: await knownHome() });
    const s = await app(a.l);
    await addMachine(s, config, a.home);
    const saved = s.core.core.machines.map((m) => ({ ...m }));
    await s.core.stop();
    const key = await deviceKey({ get: async () => undefined, put: async () => {} });
    const other = new SshLines({ ...a.l.opts, privateKey: undefined, signer: key });
    const t = await app(other);
    await expect(addMachine(t, config, a.home)).rejects.toThrow(/unable to authenticate/);
    await t.core.stop();
    const core = await startCore({ storage: memoryStorage({ machines: saved }), openLink: other.openLink, name: "test", log: () => {} });
    await until(async () => (await call(core, "machine.list")).machines[0].state === "needs_login", "needs_login");
    await core.stop();
  });
});

describe("store", () => {
  test("the core's storage round-trips through a key-value store; version 2's pins are read", async () => {
    const kv = memoryKv();
    const storage = coreStorage(kv);
    expect(await storage.load()).toEqual({});
    await storage.saveCore({ id: "0".repeat(32), name: "x" });
    await storage.saveDocs({ d: { value: 1, version: 1 } });
    expect(await storage.load()).toEqual({ core: { id: "0".repeat(32), name: "x" }, docs: { d: { value: 1, version: 1 } } });
    expect(await savedPins(kv)).toEqual({});
    await kv.put("known-hosts", { "h:22": { type: "ssh-ed25519", fingerprint: "SHA256:x" } });
    expect(await savedPins(kv)).toEqual({ "h:22": { type: "ssh-ed25519", fingerprint: "SHA256:x" } });
    await kv.put("known-hosts", { "h:22": { type: 1 } });
    expect(await savedPins(kv)).toEqual({});
  });
});
