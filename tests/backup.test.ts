// app/backup.ts: an export is plain files, and an import in another install
// brings the home (the device key among it), the machines and the layouts back.

import { describe, expect, test } from "bun:test";
import { BACKUP_PREFIX, exportTo, importFrom } from "../app/backup.ts";
import { deviceKey } from "../app/device-key.ts";
import { AppHome, CONFIG, DEVICE_KEY, DEVICE_KEY_PUB, HOME, memoryHomeStore } from "../app/home.ts";
import type { Kv } from "../app/store.ts";

/** A folder as File System Access gives one, in memory. */
class MemDir {
  kind = "directory" as const;
  entries = new Map<string, MemDir | MemFile>();
  constructor(readonly name: string) {}
  async getDirectoryHandle(name: string, o?: { create?: boolean }) {
    const e = this.entries.get(name);
    if (e instanceof MemDir) return e;
    if (e || !o?.create) throw new DOMException(name, "NotFoundError");
    const d = new MemDir(name);
    this.entries.set(name, d);
    return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }) {
    const e = this.entries.get(name);
    if (e instanceof MemFile) return e;
    if (e || !o?.create) throw new DOMException(name, "NotFoundError");
    const f = new MemFile(name);
    this.entries.set(name, f);
    return f;
  }
  async *[Symbol.asyncIterator]() {
    yield* this.entries.entries();
  }
}
class MemFile {
  kind = "file" as const;
  text = "";
  constructor(readonly name: string) {}
  async getFile() {
    return new File([this.text], this.name);
  }
  async createWritable() {
    let next = "";
    return { write: async (t: string) => void (next += t), close: async () => void (this.text = next) };
  }
}

function memoryKv(): Kv & { m: Map<string, unknown> } {
  const m = new Map<string, unknown>();
  return { m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)) };
}

const asDir = (d: MemDir) => d as unknown as FileSystemDirectoryHandle;

describe("export and import", () => {
  test("another install gets the home, the key, the machines and the layouts", async () => {
    const home = new AppHome(memoryHomeStore({ [CONFIG]: "Host devbox\n  User me\n", [`${HOME}/notes/`]: "" }));
    const key = await deviceKey(home);
    const core = memoryKv();
    await core.put("machines", [{ name: "devbox", target: "devbox" }]);
    await core.put("docs", { "herdr-app": { layout: 1 } });
    await core.put("identity", { id: "this-install" });

    const picked = new MemDir("Backups");
    const out = await exportTo(asDir(picked), home, core, new Date("2026-12-07T10:00:00Z"));
    expect(out.folder).toBe(`${BACKUP_PREFIX}2026-12-07`);
    const folder = picked.entries.get(out.folder) as MemDir;
    const ssh = (await (await folder.getDirectoryHandle("home")).getDirectoryHandle(".ssh")) as MemDir;
    expect((ssh.entries.get("id_ed25519") as MemFile).text).toStartWith("-----BEGIN OPENSSH PRIVATE KEY-----");
    expect((ssh.entries.get("config") as MemFile).text).toBe("Host devbox\n  User me\n");
    expect([...folder.entries.keys()].sort()).toEqual(["README.txt", "core", "home"]);
    // A second export the same day goes next to the first.
    expect((await exportTo(asDir(picked), home, core, new Date("2026-12-07T11:00:00Z"))).folder).toBe(`${BACKUP_PREFIX}2026-12-07-2`);

    // Another install: its own key and a stray file, both replaced.
    const other = new AppHome(memoryHomeStore({ [`${HOME}/stray`]: "x" }));
    await deviceKey(other);
    const otherCore = memoryKv();
    await otherCore.put("identity", { id: "other-install" });
    await importFrom(asDir(folder), other, otherCore);
    expect(await other.readTextFile(DEVICE_KEY)).toBe(await home.readTextFile(DEVICE_KEY));
    expect(await other.readTextFile(DEVICE_KEY_PUB)).toBe(`${key.line}\n`);
    expect(await other.readTextFile(`${HOME}/stray`)).toBeNull();
    expect(await other.entries()).toContain(`${HOME}/notes/`);
    expect((await deviceKey(other)).line).toBe(key.line);
    expect(otherCore.m.get("machines")).toEqual([{ name: "devbox", target: "devbox" }]);
    expect(otherCore.m.get("docs")).toEqual({ "herdr-app": { layout: 1 } });
    expect(otherCore.m.get("identity")).toEqual({ id: "other-install" });
  });

  test("a folder that is no export is refused, and nothing changes", async () => {
    const home = new AppHome(memoryHomeStore({ [CONFIG]: "Host a\n" }));
    const core = memoryKv();
    await expect(importFrom(asDir(new MemDir("Downloads")), home, core)).rejects.toThrow(/not a Herdr backup/);
    expect(await home.readTextFile(CONFIG)).toBe("Host a\n");
  });
});
