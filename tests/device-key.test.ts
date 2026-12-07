// app/device-key.ts: the key is made once in the home and kept, its files are
// ones OpenSSH reads, testsshd lets it log in only once its line is
// authorized, and the older WebCrypto key still logs in after it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import { COMMENT, deviceKey, olderKey } from "../app/device-key.ts";
import { AppHome, DEVICE_KEY, DEVICE_KEY_PUB, memoryHomeStore } from "../app/home.ts";
import { KnownHosts } from "../app/known-hosts.ts";
import { SshLines } from "../app/machine.ts";
import { loadWasm, nodeCarrier, splitAddress, startTestSshd, within, type Fixture } from "./support.ts";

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
  test("made once in the home, then the same key", async () => {
    const home = new AppHome(memoryHomeStore());
    const a = await deviceKey(home);
    const b = await deviceKey(home);
    expect(b.line).toBe(a.line);
    expect(a.line).toMatch(new RegExp(`^ssh-ed25519 [A-Za-z0-9+/]+=* ${COMMENT}$`));
    expect(await home.files()).toEqual([DEVICE_KEY, DEVICE_KEY_PUB]);
  });

  test("ssh-keygen reads the private file: the same line and fingerprint", async () => {
    const home = new AppHome(memoryHomeStore());
    const key = await deviceKey(home);
    const dir = await mkdtemp(join(tmpdir(), "herdr-device-key-"));
    try {
      const file = join(dir, "id_ed25519");
      await writeFile(file, key.privateKey, { mode: 0o600 });
      const pub = Bun.spawnSync(["ssh-keygen", "-y", "-f", file]);
      expect(pub.exitCode).toBe(0);
      expect(pub.stdout.toString().trim().split(" ").slice(0, 2)).toEqual(key.line.split(" ").slice(0, 2));
      const fp = Bun.spawnSync(["ssh-keygen", "-lf", file]);
      expect(fp.stdout.toString()).toContain(key.fingerprint);
      expect(fp.stdout.toString()).toContain("(ED25519)");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("logs in to hc only once its line is authorized", async () => {
    const home = new AppHome(memoryHomeStore());
    const key = await deviceKey(home);
    const [host, port] = splitAddress(f.address);
    const config = { host, port, user: "tester" };
    const hostKeys = new KnownHosts(new AppHome(memoryHomeStore()));
    const links = () => new SshLines({ keys: async () => ({ privateKey: key.privateKey }), hostKeys, openCarrier: nodeCarrier, confirm: async () => true });
    await expect(links().check(config)).rejects.toThrow(/unable to authenticate/);
    await appendFile(f.authorizedKeys, key.line + "\n");
    const l = links();
    const link = await l.link(config);
    const hc = await within(HcConnection.open(link), 15_000, "hello");
    hc.close();
    l.release();
  });

  test("the older WebCrypto key, offered after the file's, logs in where only it is authorized", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const older = (await olderKey({ get: async () => pair, put: async () => {}, remove: async () => {} }))!;
    expect(await olderKey({ get: async () => undefined, put: async () => {}, remove: async () => {} })).toBeUndefined();
    const fresh = await deviceKey(new AppHome(memoryHomeStore()));
    const [host, port] = splitAddress(f.address);
    const config = { host, port, user: "tester" };
    await appendFile(f.authorizedKeys, older.line + "\n");
    const l = new SshLines({ keys: async () => ({ privateKey: fresh.privateKey, signers: [older] }), hostKeys: new KnownHosts(new AppHome(memoryHomeStore())), openCarrier: nodeCarrier, confirm: async () => true });
    const hc = await within(HcConnection.open(await l.link(config)), 15_000, "hello");
    hc.close();
    l.release();
  });
});
