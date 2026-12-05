// app/device-key.ts: the key is made once and kept, its line is one OpenSSH
// reads, and testsshd lets it log in only once that line is authorized.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import { COMMENT, deviceKey, type KeyStore } from "../app/device-key.ts";
import { AppHome, memoryHomeStore } from "../app/home.ts";
import { KnownHosts } from "../app/known-hosts.ts";
import { SshLines } from "../app/machine.ts";
import { loadWasm, nodeCarrier, splitAddress, startTestSshd, within, type Fixture } from "./support.ts";

function memoryStore(): KeyStore & { puts: number } {
  let pair: CryptoKeyPair | undefined;
  return {
    puts: 0,
    async get() {
      return pair;
    },
    async put(p) {
      this.puts++;
      pair = p;
    },
  };
}

let f: Fixture;
beforeAll(async () => {
  Reflect.set(globalThis, "localStorage", {
    m: new Map<string, string>(),
    getItem(k: string) {
      return this.m.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      this.m.set(k, v);
    },
  });
  await loadWasm();
  f = await startTestSshd();
});
afterAll(async () => f?.stop());

describe("deviceKey", () => {
  test("made once, then the same key", async () => {
    const store = memoryStore();
    const a = await deviceKey(store);
    const b = await deviceKey(store);
    expect(store.puts).toBe(1);
    expect(b.line).toBe(a.line);
    expect(a.line).toMatch(new RegExp(`^ssh-ed25519 [A-Za-z0-9+/]+=* ${COMMENT}$`));
  });

  test("the private half cannot be read", async () => {
    const store = memoryStore();
    await deviceKey(store);
    const pair = (await store.get())!;
    expect(pair.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", pair.privateKey)).rejects.toThrow();
  });

  test("ssh-keygen reads the line and prints the same fingerprint", async () => {
    const key = await deviceKey(memoryStore());
    const dir = await mkdtemp(join(tmpdir(), "herdr-device-key-"));
    try {
      const file = join(dir, "key.pub");
      await writeFile(file, key.line + "\n");
      const out = Bun.spawnSync(["ssh-keygen", "-lf", file]);
      expect(out.exitCode).toBe(0);
      expect(out.stdout.toString()).toContain(key.fingerprint);
      expect(out.stdout.toString()).toContain("(ED25519)");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("logs in to hc only once its line is authorized", async () => {
    const key = await deviceKey(memoryStore());
    const [host, port] = splitAddress(f.address);
    const config = { host, port, user: "tester" };
    const hostKeys = new KnownHosts(new AppHome(memoryHomeStore()));
    const links = () =>
      new SshLines({ signer: key, hostKeys, openCarrier: nodeCarrier, confirm: async () => true });
    await expect(links().check(config)).rejects.toThrow(/unable to authenticate/);
    await appendFile(f.authorizedKeys, key.line + "\n");
    const l = links();
    const link = await l.link(config);
    const hc = await within(HcConnection.open(link), 15_000, "hello");
    hc.close();
    l.release();
  });
});
