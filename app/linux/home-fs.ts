// The in-app Linux's mounts, answered in the page (docs/in-app-linux.md,
// *The home*): the app's home at /home/herdr-chromeos, over the same store
// as the app's SSH, Settings and the Go shell (app/store.ts, `home`), and a
// /tmp that every terminal shares, in memory. Each program the page starts
// has a file system of its own but its mounts (step 2's findings), so these
// are what terminals share.
//
// The SDK's host mount (patches/wasmer-sdk/0004) sends each file system
// call from the runtime's worker, which waits in Atomics.wait for the answer
// (the SDK's host-filesystem.js; the calls are its binding's,
// js/bindgen/src/host_filesystem.rs at wasmer-sdk-js-v0.19.1). Paths are
// relative to the mount.
//
// - A file open for writing is held in memory and stored whole when it is
//   closed or flushed, in one transaction: a reload or a crash keeps the
//   last whole version, never a half-written one.
// - Folders are implicit, as the Go shell keeps them: a folder exists while
//   a file is under it, and an empty one is its path ending in `/`.
// - No modes and no owners: the binding carries none, so every file reads
//   as rwxrwxrwx (Wasmer's limit, docs/in-app-linux-step1.md).
// - Nothing is cached: every call reads the store, so a write by the app's
//   SSH or Settings shows at once.

import { entryData, type HomeEntry, type HomeStore } from "../home.ts";

/** Files made, not stored: the older WebCrypto key's two (app/home.ts). */
export interface VirtualFiles {
  paths(): string[];
  read(path: string): Promise<string | null>;
  /** rm of one of them: as the Go shell's (forgets the older key). */
  remove(path: string): Promise<void>;
}

type FsError = Error & { code: string };
const fail = (code: string, message: string): FsError => Object.assign(new Error(message), { code });

interface Handle {
  key: string;
  buf: Uint8Array;
  size: number;
  dirty: boolean;
  write: boolean;
  append: boolean;
  mtime: number;
}

const enc = new TextEncoder();
const bytesOf = (e: HomeEntry): Uint8Array => (typeof e.data === "string" ? enc.encode(e.data) : e.data);
/** ms as the binding's decimal nanoseconds. */
const ns = (ms: number) => (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
const fromNs = (s: string | null | undefined) => (s == null ? undefined : Number(BigInt(s) / 1_000_000n));

export class HostFs {
  #handles = new Map<number, Handle>();
  #next = 1;

  constructor(readonly root: string, readonly store: HomeStore, readonly virtual?: VirtualFiles) {}

  #key(rel: unknown): string {
    const parts = String(rel ?? "").split("/").filter((p) => p && p !== ".");
    if (parts.includes("..")) throw fail("EACCES", `${rel}: .. is not allowed`);
    return parts.length ? `${this.root}/${parts.join("/")}` : this.root;
  }

  async #keys(): Promise<Set<string>> {
    const keys = new Set((await this.store.paths()).filter((k) => k.startsWith(`${this.root}/`)));
    for (const v of this.virtual?.paths() ?? []) keys.add(v);
    return keys;
  }

  #isDir(key: string, keys: Set<string>): boolean {
    if (key === this.root || keys.has(`${key}/`)) return true;
    for (const k of keys) if (k.startsWith(`${key}/`)) return true;
    return false;
  }

  #isVirtual(key: string): boolean {
    return this.virtual?.paths().includes(key) ?? false;
  }

  async #entry(key: string): Promise<HomeEntry | undefined> {
    if (this.#isVirtual(key)) {
      const text = await this.virtual!.read(key);
      return text === null ? undefined : { data: text, mtime: 0 };
    }
    return this.store.entry(key);
  }

  #meta(kind: "file" | "directory", size: number, mtime: number) {
    return { kind, size, accessed: ns(mtime), modified: ns(mtime), created: ns(mtime) };
  }

  #parent(key: string): string {
    return key.slice(0, key.lastIndexOf("/"));
  }

  /** The folder a file was in keeps existing once its last file goes: its `/` marker. */
  #keepParent(key: string, keys: Set<string>, changes: Array<[string, HomeEntry | undefined]>): void {
    const parent = this.#parent(key);
    if (parent.length <= this.root.length) return;
    for (const k of keys) if (k !== key && k.startsWith(`${parent}/`)) return;
    changes.push([`${parent}/`, { data: "", mtime: Date.now() }]);
  }

  async #commit(h: Handle): Promise<void> {
    if (!h.dirty) return;
    const keys = await this.#keys();
    const changes: Array<[string, HomeEntry | undefined]> = [[h.key, { data: entryData(h.buf.subarray(0, h.size)), mtime: h.mtime }]];
    // The folders it is in need no marker any more.
    for (let dir = this.#parent(h.key); dir.length > this.root.length; dir = this.#parent(dir)) if (keys.has(`${dir}/`)) changes.push([`${dir}/`, undefined]);
    await this.store.apply(changes);
    h.dirty = false;
  }

  #handle(id: unknown): Handle {
    const h = this.#handles.get(Number(id));
    if (!h) throw fail("EBADF", `no open file ${id}`);
    return h;
  }

  /** One call from the binding: its result, or a thrown error with a code. */
  async call(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "stat": {
        const key = this.#key(args[0]);
        const open = [...this.#handles.values()].find((h) => h.key === key && h.dirty);
        if (open) return this.#meta("file", open.size, open.mtime);
        const e = key === this.root ? undefined : await this.#entry(key);
        if (e) return this.#meta("file", bytesOf(e).length, e.mtime);
        if (this.#isDir(key, await this.#keys())) return this.#meta("directory", 0, 0);
        throw fail("ENOENT", `${key}: no such file`);
      }
      case "readDir": {
        const key = this.#key(args[0]);
        const keys = await this.#keys();
        if (!this.#isDir(key, keys)) throw fail(keys.has(key) ? "ENOTDIR" : "ENOENT", `${key}: not a folder`);
        const children = new Map<string, "file" | "directory">();
        for (const k of keys) {
          if (!k.startsWith(`${key}/`)) continue;
          const rest = k.slice(key.length + 1);
          if (!rest) continue;
          const slash = rest.indexOf("/");
          if (slash < 0) children.set(rest, "file");
          else children.set(rest.slice(0, slash), "directory");
        }
        const out = [];
        for (const [name, kind] of [...children].sort()) {
          if (kind === "directory") out.push({ name, ...this.#meta("directory", 0, 0) });
          else {
            const e = await this.#entry(`${key}/${name}`);
            out.push({ name, ...this.#meta("file", e ? bytesOf(e).length : 0, e?.mtime ?? 0) });
          }
        }
        return out;
      }
      case "open": {
        const [rel, , write, create, createNew, truncate, append] = args as [string, boolean, boolean, boolean, boolean, boolean, boolean];
        const key = this.#key(rel);
        const keys = await this.#keys();
        if (key === this.root || (!keys.has(key) && this.#isDir(key, keys))) throw fail("EISDIR", `${key}: a folder`);
        const e = await this.#entry(key);
        if (e && createNew) throw fail("EEXIST", `${key}: exists`);
        if (!e && !create) throw fail("ENOENT", `${key}: no such file`);
        const parent = this.#parent(key);
        if (!e && !this.#isDir(parent, keys)) throw fail("ENOENT", `${parent}: no such folder`);
        const writes = write || append;
        if (writes && this.#isVirtual(key)) throw fail("EACCES", `${key} is the older WebCrypto key's: it cannot be written`);
        const buf = e && !truncate ? bytesOf(e).slice() : new Uint8Array(0);
        const id = this.#next++;
        this.#handles.set(id, { key, buf, size: buf.length, dirty: !e || (truncate && writes), write: writes, append, mtime: e && !truncate ? e.mtime : Date.now() });
        return id;
      }
      case "read": {
        const h = this.#handle(args[0]);
        const offset = Number(args[1]);
        return h.buf.slice(Math.min(offset, h.size), Math.min(offset + Number(args[2]), h.size));
      }
      case "write": {
        const h = this.#handle(args[0]);
        if (!h.write) throw fail("EBADF", `${h.key}: not open for writing`);
        const data = args[2] instanceof Uint8Array ? args[2] : Uint8Array.from(args[2] as number[]);
        const offset = h.append ? h.size : Number(args[1]);
        const end = offset + data.length;
        if (end > h.buf.length) {
          const grown = new Uint8Array(Math.max(end, h.buf.length * 2, 4096));
          grown.set(h.buf.subarray(0, h.size));
          h.buf = grown;
        }
        h.buf.set(data, offset);
        h.size = Math.max(h.size, end);
        h.dirty = true;
        h.mtime = Date.now();
        return data.length;
      }
      case "setLen": {
        const h = this.#handle(args[0]);
        const len = Number(args[1]);
        if (len > h.buf.length) {
          const grown = new Uint8Array(len);
          grown.set(h.buf.subarray(0, h.size));
          h.buf = grown;
        } else h.buf.fill(0, len, h.size);
        h.size = len;
        h.dirty = true;
        h.mtime = Date.now();
        await this.#commit(h);
        return null;
      }
      case "fileStat": {
        const h = this.#handle(args[0]);
        return this.#meta("file", h.size, h.mtime);
      }
      case "setFileTimes": {
        const h = this.#handle(args[0]);
        const m = fromNs(args[2] as string | null);
        if (m !== undefined) {
          h.mtime = m;
          h.dirty = h.dirty || !this.#isVirtual(h.key);
        }
        return null;
      }
      case "flush":
        await this.#commit(this.#handle(args[0]));
        return null;
      case "close": {
        const h = this.#handles.get(Number(args[0]));
        // Closing twice is fine: the binding closes again when it drops a descriptor.
        if (!h) return null;
        this.#handles.delete(Number(args[0]));
        await this.#commit(h);
        return null;
      }
      case "mkdir": {
        const key = this.#key(args[0]);
        const keys = await this.#keys();
        if (keys.has(key) || this.#isDir(key, keys)) throw fail("EEXIST", `${key}: exists`);
        if (!this.#isDir(this.#parent(key), keys)) throw fail("ENOENT", `${this.#parent(key)}: no such folder`);
        await this.store.apply([[`${key}/`, { data: "", mtime: Date.now() }]]);
        return null;
      }
      case "remove": {
        const key = this.#key(args[0]);
        if (key === this.root) throw fail("EACCES", "the mount itself");
        const keys = await this.#keys();
        const changes: Array<[string, HomeEntry | undefined]> = [];
        if (keys.has(key)) {
          if (this.#isVirtual(key)) {
            await this.virtual!.remove(key);
            return null;
          }
          changes.push([key, undefined]);
        } else if (this.#isDir(key, keys)) {
          for (const k of keys) if (k.startsWith(`${key}/`) && k !== `${key}/`) throw fail("ENOTEMPTY", `${key}: not empty`);
          changes.push([`${key}/`, undefined]);
        } else throw fail("ENOENT", `${key}: no such file`);
        this.#keepParent(key, keys, changes);
        await this.store.apply(changes);
        return null;
      }
      case "rename": {
        const from = this.#key(args[0]);
        const to = this.#key(args[1]);
        if (from === to) return null;
        if (from === this.root || to === this.root) throw fail("EACCES", "the mount itself");
        const keys = await this.#keys();
        if (this.#isVirtual(from) || this.#isVirtual(to)) throw fail("EACCES", "the older WebCrypto key's files cannot be moved");
        if (!this.#isDir(this.#parent(to), keys)) throw fail("ENOENT", `${this.#parent(to)}: no such folder`);
        const changes: Array<[string, HomeEntry | undefined]> = [];
        if (keys.has(from)) {
          if (!keys.has(to) && this.#isDir(to, keys)) throw fail("EISDIR", `${to}: a folder`);
          changes.push([from, undefined], [to, await this.store.entry(from)]);
        } else if (this.#isDir(from, keys)) {
          if (to.startsWith(`${from}/`)) throw fail("EINVAL", `${to} is inside ${from}`);
          if (keys.has(to)) throw fail("ENOTDIR", `${to}: a file`);
          for (const k of keys) if (k.startsWith(`${to}/`) && k !== `${to}/`) throw fail("ENOTEMPTY", `${to}: not empty`);
          for (const k of keys) {
            if (k !== `${from}/` && !k.startsWith(`${from}/`)) continue;
            changes.push([k, undefined], [`${to}${k.slice(from.length)}`, await this.store.entry(k)]);
          }
          if (keys.has(`${to}/`) && !changes.some(([k]) => k === `${to}/`)) changes.push([`${to}/`, undefined]);
        } else throw fail("ENOENT", `${from}: no such file`);
        this.#keepParent(from, keys, changes);
        await this.store.apply(changes);
        for (const h of this.#handles.values()) if (h.key === from) h.key = to;
        return null;
      }
      case "setTimes": {
        const key = this.#key(args[0]);
        const m = fromNs(args[2] as string | null);
        const e = await this.store.entry(key);
        if (e && m !== undefined) await this.store.apply([[key, { ...e, mtime: m }]]);
        else if (!e && !this.#isDir(key, await this.#keys())) throw fail("ENOENT", `${key}: no such file`);
        return null;
      }
      case "sync":
        for (const h of this.#handles.values()) await this.#commit(h);
        return null;
      default:
        throw fail("ENOTSUP", `${method}: not supported`);
    }
  }

  /** Forgets every open file, unstored (the worker that had them open is gone). */
  reset(): void {
    this.#handles.clear();
  }
}

/** The SDK's request (host-filesystem.js): a reply goes into its SharedArrayBuffer, which wakes the waiting worker. */
export interface HostFsRequest {
  type: "wasmer-filesystem-rpc";
  mount: number;
  method: string;
  args: unknown[];
  response: SharedArrayBuffer;
  binary?: boolean;
}

const HEADER_BYTES = 8;

/** As the SDK's respondToHostFileSystem: bytes as they are when the worker takes them, else JSON. */
export function respond(request: HostFsRequest, result: { value: unknown } | { error: { code: string; message: string } }): void {
  const control = new Int32Array(request.response, 0, 2);
  const value = "value" in result ? result.value : undefined;
  let binary = request.binary === true && value instanceof Uint8Array;
  let bytes = binary ? (value as Uint8Array) : enc.encode(JSON.stringify(value instanceof Uint8Array ? { value: Array.from(value) } : result));
  if (bytes.length > request.response.byteLength - HEADER_BYTES) {
    binary = false;
    bytes = enc.encode(JSON.stringify({ error: { code: "EIO", message: "reply too large" } }));
  }
  new Uint8Array(request.response, HEADER_BYTES, bytes.length).set(bytes);
  control[1] = bytes.length;
  Atomics.store(control, 0, binary ? 2 : 1);
  Atomics.notify(control, 0);
}
