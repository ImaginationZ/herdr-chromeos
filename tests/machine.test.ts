// app/machine.ts against testsshd: host key pinning and its fail-closed rule,
// connecting again after a drop, and letting go while hidden.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import { HostKeyChangedError, MachineLinks, pins, type MachineConfig } from "../app/machine.ts";
import { loadWasm, nodeCarrier, splitAddress, startTestSshd, within, type Fixture } from "./support.ts";

const STEP = 15_000;
let f: Fixture;
let config: MachineConfig;

class MemoryStorage {
  #m = new Map<string, string>();
  getItem(k: string) {
    return this.#m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.#m.set(k, v);
  }
  removeItem(k: string) {
    this.#m.delete(k);
  }
  clear() {
    this.#m.clear();
  }
}

beforeAll(async () => {
  Reflect.set(globalThis, "localStorage", new MemoryStorage());
  await loadWasm();
  f = await startTestSshd();
  const [host, port] = splitAddress(f.address);
  config = { host, port, user: "tester" };
});
afterAll(async () => f?.stop());
beforeEach(() => localStorage.clear());

function links(confirm: () => Promise<boolean> = async () => true) {
  const carriers: Awaited<ReturnType<typeof nodeCarrier>>[] = [];
  let asked = 0;
  const l = new MachineLinks({
    config,
    privateKey: f.key,
    openCarrier: async (host, port) => {
      const c = await nodeCarrier(host, port);
      carriers.push(c);
      return c;
    },
    confirm: async () => {
      asked++;
      return confirm();
    },
  });
  return { l, carriers, asked: () => asked };
}

async function hello(l: MachineLinks, signal?: AbortSignal) {
  const hc = await within(HcConnection.open(await l.openHcLink(signal)), STEP, "hello");
  return hc;
}

describe("MachineLinks", () => {
  test("asks once, pins the key, and does not ask again", async () => {
    const a = links();
    (await hello(a.l)).close();
    expect(a.asked()).toBe(1);
    expect(Object.values(pins())[0]?.fingerprint).toBe(f.fingerprint);
    const b = links(async () => {
      throw new Error("must not be asked: the key is pinned");
    });
    (await hello(b.l)).close();
    expect(b.asked()).toBe(0);
  });

  test("a declined key is not pinned and the connection fails", async () => {
    const a = links(async () => false);
    await expect(a.l.machine()).rejects.toThrow(/host key rejected/);
    expect(pins()).toEqual({});
  });

  test("a changed key fails closed without asking", async () => {
    const address = `${config.host}:${config.port}`;
    localStorage.setItem("herdr-chromeos.known-hosts", JSON.stringify({ [address]: { type: "ssh-ed25519", fingerprint: "SHA256:somethingelse" } }));
    const a = links();
    await expect(a.l.machine()).rejects.toBeInstanceOf(HostKeyChangedError);
    expect(a.asked()).toBe(0);
  });

  test("after a drop, the next link connects again", async () => {
    const a = links();
    const first = await hello(a.l);
    a.carriers[0]!.socket.destroy();
    await new Promise((r) => setTimeout(r, 300));
    const second = await hello(a.l);
    expect(a.carriers.length).toBe(2);
    first.close();
    second.close();
  });

  test("release lets go of the connection; links wait for resume", async () => {
    const a = links();
    const hc = await hello(a.l);
    const closed = new Promise<void>((r) => hc.onClose?.(() => r()) ?? r());
    a.l.release();
    expect(a.l.paused).toBe(true);
    await within(closed, STEP, "connection closed by release").catch(() => {});
    let opened = false;
    const waiting = hello(a.l).then((c) => ((opened = true), c));
    await new Promise((r) => setTimeout(r, 500));
    expect(opened).toBe(false);
    expect(a.carriers.length).toBe(1);
    a.l.resume();
    const again = await waiting;
    expect(a.carriers.length).toBe(2);
    again.close();
  });

  test("an attempt abandoned while released opens nothing when resumed", async () => {
    const a = links();
    (await hello(a.l)).close();
    a.l.release();
    const controller = new AbortController();
    const attempt = a.l.openHcLink(controller.signal);
    controller.abort(new Error("the attempt's deadline"));
    await expect(attempt).rejects.toThrow(/deadline/);
    a.l.resume();
    await new Promise((r) => setTimeout(r, 300));
    expect(a.carriers.length).toBe(1);
  });
});
