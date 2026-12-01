// End to end below the UI: Doriterm's packages/client, unchanged, over
// SshByteLink → Go SSH in WebAssembly → a TCP socket → testsshd → a real,
// isolated `hc connect`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import { FirstPaint } from "../upstream/doriterm/packages/client/src/first-paint.ts";
import { SshByteLink } from "../src/ssh/ssh-link.ts";
import { SshMachine } from "../src/ssh/ssh.ts";
import { loadWasm, machineFor, nodeCarrier, splitAddress, startTestSshd, within, type Fixture } from "./support.ts";

const STEP = 15_000;
let f: Fixture;

beforeAll(async () => {
  await loadWasm();
  f = await startTestSshd();
});
afterAll(async () => f?.stop());

async function openHc(machine: SshMachine) {
  return within(HcConnection.open(await SshByteLink.open(machine)), STEP, "hc hello");
}

describe("Doriterm's client over SSH", () => {
  test("hello, run a shell, attach, type, see the output, kill it", async () => {
    const { machine } = await machineFor(f);
    try {
      const hc = await openHc(machine);
      expect(hc.hello.generation).toBe(1);
      expect((await hc.call("terminal.list", {}, { timeoutMs: STEP })).terminals).toEqual([]);
      const sh = await hc.call("terminal.run", { argv: ["/bin/sh"], env: { PS1: "$ " } }, { timeoutMs: STEP });
      const stream = await hc.attach({ terminal: sh.address, cols: 80, rows: 24 });
      const paint = new FirstPaint();
      const painted = new Promise<void>((r) => stream.onData((b) => paint.read(b) === "painted" && r()));
      let screen = "";
      const dec = new TextDecoder();
      const saw = new Promise<void>((r) =>
        stream.onData((b) => {
          screen += dec.decode(b, { stream: true });
          if (/^herdr-ssh-ok\r?$/m.test(screen)) r();
        }),
      );
      await within(painted, STEP, "first paint");
      expect(stream.write("echo herdr-ssh-ok\n")).toBe(true);
      await within(saw, STEP, "typed output");
      expect(stream.resize(100, 30)).toBe(true);
      await hc.call("terminal.kill", { terminal: sh.address }, { timeoutMs: STEP });
      hc.close();
    } finally {
      machine.close();
    }
  });

  test("several hc connections share one SSH connection", async () => {
    const { machine } = await machineFor(f);
    try {
      const conns = await Promise.all([openHc(machine), openHc(machine), openHc(machine)]);
      const ids = new Set(conns.map((c) => c.hello.core.id));
      expect(ids.size).toBe(1); // the same core
      for (const c of conns) expect((await c.call("server.status", {}, { timeoutMs: STEP })).version).toBe(c.hello.version);
      for (const c of conns) c.close();
    } finally {
      machine.close();
    }
  });

  test("a changed host key fails closed before any channel opens", async () => {
    const [host, port] = splitAddress(f.address);
    const carrier = await nodeCarrier(host, port);
    let asked = 0;
    const attempt = SshMachine.connect({
      carrier,
      address: f.address,
      user: "tester",
      privateKey: f.key,
      checkHostKey: async (info) => {
        asked++;
        expect(info.type).toBe("ssh-ed25519");
        expect(info.address).toBe(f.address);
        return false;
      },
    });
    await expect(attempt).rejects.toThrow(/host key rejected/);
    expect(asked).toBe(1);
  });

  test("a wrong private key is refused", async () => {
    const [host, port] = splitAddress(f.address);
    const carrier = await nodeCarrier(host, port);
    // A key the server does not know, made now: no key material lives in the repository.
    const other = new TextEncoder().encode(
      generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    );
    const attempt = SshMachine.connect({
      carrier, address: f.address, user: "tester", privateKey: other,
      checkHostKey: async (info) => info.fingerprint === f.fingerprint,
    });
    await expect(attempt).rejects.toThrow(/unable to authenticate|no supported methods/);
  });

  test("a dropped socket closes the link with an error and the connection", async () => {
    const { machine, carrier } = await machineFor(f);
    const link = await SshByteLink.open(machine);
    const hc = await within(HcConnection.open(link), STEP, "hello");
    const linkClosed = new Promise<Error | undefined>((r) => link.onClose(r));
    carrier.socket.destroy(); // the network goes away
    const error = await within(linkClosed, STEP, "link close");
    expect(error).toBeInstanceOf(Error);
    await expect(hc.call("terminal.list", {}, { timeoutMs: 2_000 })).rejects.toThrow();
    await within(machine.done, STEP, "machine done");
  });

  test("a write after the link closed throws instead of vanishing", async () => {
    const { machine } = await machineFor(f);
    try {
      const link = await SshByteLink.open(machine);
      link.close();
      expect(() => link.send(new Uint8Array([1]))).toThrow(/closed/);
    } finally {
      machine.close();
    }
  });

  test("probe answers while connected", async () => {
    const { machine } = await machineFor(f);
    try {
      await within(machine.probe(), STEP, "probe");
    } finally {
      machine.close();
    }
  });
});
