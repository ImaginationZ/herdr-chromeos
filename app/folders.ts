// Folders the person picks in ChromeOS's picker, mounted in This computer's
// shell at /mnt/<name> (PLAN.md, *After M5: ChromeOS's own files in This
// computer*, step 1; docs/herdr-parity.md, deviation 9; docs/ssh-home.md,
// *Folders picked in ChromeOS*). Each is a File System Access handle
// (`showDirectoryPicker`, or `showOpenFilePicker` for herdr-app's
// `pickFiles`), kept in IndexedDB (the core's store, key `folders`), so a
// reload keeps the mount; Chrome keeps its permission while the person lets
// it ("Allow on every visit"), and asks again otherwise. Files have no Unix
// modes and folders no symbolic links: what the handles give is all there
// is. A write replaces a file whole (`createWritable`, which Chrome writes
// to a swap file and moves into place on close).
//
// Three readers use them: the shell (`shellMounts`, the Go host's `mounts`,
// go/wasm/mounts.go), herdr-app's mods (`readTextFile`, `pickFolder`,
// `pickFiles`, `watchFolder`, through src/herdr), and the shell run with
// no terminal for the mods' exec on this computer (Files' listing).

import type { HomeReader } from "./home.ts";
import type { Kv } from "./store.ts";

/** Where the picked folders are: /mnt/<name>. */
export const MNT = "/mnt";
/** The largest file the shell reads whole. */
export const MAX_SHELL_FILE = 64 * 1024 * 1024;
/** As herdr-app's readTextFile: text up to 1 MiB. */
const MAX_TEXT = 1024 * 1024;
const CHANGED = "The file changed outside Herdr. Reload before saving; your draft is still here.";

// File System Access, as far as this file uses it (Chrome's; OPFS's in tests).
// deno-lint-ignore no-explicit-any
type Handle = any;
type Access = "granted" | "prompt" | "denied" | "gone";

/** One mount as it is kept: its name under /mnt and its handle. */
export interface SavedMount {
  name: string;
  handle: Handle;
}

/** One mount as the shell and the mods see it. */
export interface MountInfo {
  name: string;
  /** The folder's (or file's) own name in ChromeOS's files. */
  label: string;
  dir: boolean;
  access: Access;
}

export interface MountStore {
  load(): Promise<SavedMount[]>;
  save(list: SavedMount[]): Promise<void>;
}

/** The mounts in the in-app core's store (app/store.ts), key `folders`: no new database version. */
export function kvMountStore(kv: Kv): MountStore {
  return {
    load: async () => {
      const v = await kv.get("folders");
      return Array.isArray(v) ? (v as SavedMount[]).filter((m) => m && typeof m.name === "string" && m.handle) : [];
    },
    save: (list) => kv.put("folders", list),
  };
}

export function memoryMountStore(): MountStore {
  let saved: SavedMount[] = [];
  return { load: async () => [...saved], save: async (list) => void (saved = [...list]) };
}

/** ChromeOS's pickers. Each rejects with an AbortError when the person cancels. */
export interface Pickers {
  directory(prompt?: string): Promise<Handle>;
  files(multiple: boolean, prompt?: string): Promise<Handle[]>;
}

export const chromePickers: Pickers = {
  directory: () => (globalThis as Handle).showDirectoryPicker({ id: "herdr-mount", mode: "readwrite" }),
  files: (multiple) => (globalThis as Handle).showOpenFilePicker({ id: "herdr-files", multiple }),
};

/**
 * Runs `act` where Chrome lets it open a picker or a permission prompt: at
 * once while the page has a user activation (a key typed, a click), else
 * from a button the person presses (`ask`). Resolves undefined when the
 * person declines.
 */
export type Activate = <T>(why: { title: string; text: string; action: string }, act: () => Promise<T>) => Promise<T | undefined>;

export const directActivate: Activate = (_why, act) => act();

export interface FoldersOptions {
  pickers?: Pickers;
  activate?: Activate;
  /** A mount's permission; by default the handle's own (`queryPermission`). A test build revokes through this. */
  permission?: (name: string, handle: Handle) => Promise<PermissionState | undefined>;
}

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

/** A DOMException from File System Access as the shell's errno-like code. */
function coded(e: unknown, path: string, isDirOp = false): Error {
  if ((e as { code?: unknown })?.code && typeof (e as { code: unknown }).code === "string") return e as Error;
  const name = (e as { name?: string })?.name;
  switch (name) {
    case "NotFoundError":
      return fail("ENOENT", `${path}: No such file or directory`);
    case "TypeMismatchError":
      return isDirOp ? fail("ENOTDIR", `${path}: Not a directory`) : fail("EISDIR", `${path}: Is a directory`);
    case "InvalidModificationError":
      return fail("ENOTEMPTY", `${path}: Directory not empty`);
    case "NotAllowedError":
    case "SecurityError":
      return fail("EREVOKED", "permission to the folder was revoked");
    case "AbortError":
      return fail("ECANCELED", "no folder picked");
  }
  return e instanceof Error ? e : new Error(String(e));
}

const isDir = (h: Handle) => h?.kind === "directory";

/** A name for /mnt: no slash, not `.` or `..`, not empty. */
function checkName(name: string): string {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) throw fail("EINVAL", `${JSON.stringify(name)} cannot be a name in ${MNT}`);
  return name;
}

export class Folders {
  #list: SavedMount[] | undefined;
  readonly pickers: Pickers;
  readonly activate: Activate;

  constructor(
    readonly store: MountStore,
    readonly opts: FoldersOptions = {},
  ) {
    this.pickers = opts.pickers ?? chromePickers;
    this.activate = opts.activate ?? directActivate;
  }

  async #mounts(): Promise<SavedMount[]> {
    this.#list ??= (await this.store.load()).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return this.#list;
  }

  async #save(list: SavedMount[]): Promise<void> {
    this.#list = [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    await this.store.save(this.#list);
  }

  async #find(name: string): Promise<SavedMount> {
    const m = (await this.#mounts()).find((x) => x.name === name);
    if (!m) throw fail("ENOENT", `${MNT}/${name}: No such file or directory`);
    return m;
  }

  async #permission(m: SavedMount): Promise<PermissionState> {
    const own = await this.opts.permission?.(m.name, m.handle);
    if (own) return own;
    if (typeof m.handle.queryPermission !== "function") return "granted";
    return m.handle.queryPermission({ mode: "readwrite" });
  }

  /** Whether the picked folder (or file) is still in ChromeOS's files. */
  async #exists(m: SavedMount): Promise<boolean> {
    try {
      if (isDir(m.handle)) await m.handle.keys().next();
      else await m.handle.getFile();
      return true;
    } catch (e) {
      return (e as { name?: string })?.name !== "NotFoundError";
    }
  }

  async #info(m: SavedMount): Promise<MountInfo> {
    let access: Access = await this.#permission(m);
    if (access === "granted" && !(await this.#exists(m))) access = "gone";
    return { name: m.name, label: String(m.handle.name ?? m.name), dir: isDir(m.handle), access };
  }

  /** Every mount, in name order, with its permission. */
  async list(): Promise<MountInfo[]> {
    return Promise.all((await this.#mounts()).map((m) => this.#info(m)));
  }

  /** Asks Chrome for the mount's permission where the person can answer (a prompt), and says how it stands. */
  async #request(m: SavedMount, ask: boolean): Promise<PermissionState> {
    const now = await this.#permission(m);
    if (now === "granted" || !ask || typeof m.handle.requestPermission !== "function") return now;
    const asked = await this.activate(
      { title: `Allow ${MNT}/${m.name}`, text: `Chrome asks again before This computer's shell reads and writes "${m.handle.name}" in ChromeOS's files.`, action: "Allow" },
      () => m.handle.requestPermission({ mode: "readwrite" }) as Promise<PermissionState>,
    );
    return (await this.opts.permission?.(m.name, m.handle)) ?? asked ?? now;
  }

  /** Asks for a mount's permission again (`mount /mnt/NAME` for a mount there). */
  async allow(name: string): Promise<MountInfo> {
    const m = await this.#find(name);
    if ((await this.#request(m, true)) !== "granted") throw fail("EREVOKED", "permission to the folder was revoked");
    const info = await this.#info(m);
    if (info.access === "gone") throw fail("EGONE", "the folder is no longer in ChromeOS's files");
    return info;
  }

  /** A free name for a handle: its own, then name-2, name-3. */
  async #freeName(label: string): Promise<string> {
    const taken = new Set((await this.#mounts()).map((m) => m.name));
    const base = checkName(label.replace(/[/\0]/g, "_") || "folder");
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    return name;
  }

  async #add(name: string | undefined, handle: Handle, reuse: boolean): Promise<MountInfo> {
    const list = await this.#mounts();
    if (reuse) {
      for (const m of list) if (isDir(m.handle) === isDir(handle) && (await m.handle.isSameEntry?.(handle))) return this.#info(m);
    }
    if (name) {
      checkName(name);
      if (list.some((m) => m.name === name)) throw fail("EEXIST", `${MNT}/${name}: File exists`);
    } else name = await this.#freeName(String(handle.name ?? ""));
    const m = { name, handle };
    await this.#save([...list, m]);
    return this.#info(m);
  }

  /**
   * Opens ChromeOS's folder picker and mounts the folder chosen at
   * /mnt/<name> (no name: the folder's own, made unique). `reuse`: a
   * folder mounted already resolves its mount (pickFolder).
   */
  async pick(name?: string, o: { reuse?: boolean; prompt?: string } = {}): Promise<MountInfo> {
    if (name) {
      checkName(name);
      if ((await this.#mounts()).some((m) => m.name === name)) throw fail("EEXIST", `${MNT}/${name}: File exists`);
    }
    let handle: Handle;
    try {
      handle = await this.activate(
        { title: name ? `Pick a folder for ${MNT}/${name}` : "Pick a folder", text: "ChromeOS's picker opens; the folder chosen there is mounted in This computer's shell.", action: "Pick a folder" },
        () => this.pickers.directory(o.prompt),
      );
    } catch (e) {
      throw coded(e, MNT);
    }
    if (!handle) throw fail("ECANCELED", "no folder picked");
    return this.#add(name, handle, o.reuse ?? false);
  }

  /** herdr-app's pickFiles: ChromeOS's file picker; each file chosen is mounted at /mnt/<its name>. */
  async pickFiles(multiple: boolean, prompt?: string): Promise<MountInfo[] | null> {
    let handles: Handle[] | undefined;
    try {
      handles = await this.activate({ title: multiple ? "Pick files" : "Pick a file", text: "ChromeOS's picker opens.", action: multiple ? "Pick files" : "Pick a file" }, () =>
        this.pickers.files(multiple, prompt),
      );
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") return null;
      throw coded(e, MNT);
    }
    if (!handles?.length) return null;
    const out: MountInfo[] = [];
    for (const h of handles) out.push(await this.#add(undefined, h, true));
    return out;
  }

  /** Forgets a mount; the folder stays in ChromeOS's files. */
  async unmount(name: string): Promise<void> {
    await this.#find(name);
    await this.#save((await this.#mounts()).filter((m) => m.name !== name));
  }

  // ---- files in a mount -------------------------------------------------

  /** The mount a path is in, with permission, and the names below it. */
  async #at(path: string, ask: boolean): Promise<{ m: SavedMount; parts: string[] }> {
    if (path !== MNT && !path.startsWith(`${MNT}/`)) throw fail("ENOENT", `${path}: No such file or directory`);
    const parts = path.slice(MNT.length).split("/").filter((p) => p !== "" && p !== ".");
    if (parts.includes("..")) throw fail("EINVAL", `${path}: not a clean path`);
    const name = parts.shift();
    if (!name) throw fail("EISDIR", `${MNT}: Is a directory`);
    const m = await this.#find(name);
    if ((await this.#request(m, ask)) !== "granted") throw fail("EREVOKED", "permission to the folder was revoked");
    if (!isDir(m.handle) && parts.length) throw fail("ENOTDIR", `${MNT}/${name}: Not a directory`);
    return { m, parts };
  }

  /** A NotFoundError on the mount's own folder means the folder is gone. */
  async #gone(m: SavedMount, e: unknown, path: string, isDirOp = false): Promise<Error> {
    const err = coded(e, path, isDirOp);
    if ((err as { code?: string }).code === "ENOENT" && !(await this.#exists(m))) return fail("EGONE", "the folder is no longer in ChromeOS's files");
    return err;
  }

  /** The folder handle at parts (from the mount's folder). */
  async #dir(root: Handle, parts: string[], create = false): Promise<Handle> {
    let d = root;
    for (const p of parts) d = await d.getDirectoryHandle(p, { create });
    return d;
  }

  /** The handle at a path: a file or a folder. */
  async #handle(path: string, ask: boolean): Promise<{ m: SavedMount; h: Handle }> {
    const { m, parts } = await this.#at(path, ask);
    if (!parts.length) return { m, h: m.handle };
    try {
      const parent = await this.#dir(m.handle, parts.slice(0, -1));
      const last = parts.at(-1)!;
      try {
        return { m, h: await parent.getFileHandle(last) };
      } catch (e) {
        if ((e as { name?: string })?.name !== "TypeMismatchError") throw e;
        return { m, h: await parent.getDirectoryHandle(last) };
      }
    } catch (e) {
      throw await this.#gone(m, e, path, true);
    }
  }

  async stat(path: string, ask = false): Promise<{ name: string; dir: boolean; size: number }> {
    const { m, h } = await this.#handle(path, ask);
    if (isDir(h)) return { name: h.name, dir: true, size: 0 };
    try {
      return { name: h.name, dir: false, size: (await h.getFile()).size };
    } catch (e) {
      throw await this.#gone(m, e, path);
    }
  }

  async readDir(path: string, ask = false): Promise<{ name: string; dir: boolean; size: number }[]> {
    const { m, h } = await this.#handle(path, ask);
    if (!isDir(h)) throw fail("ENOTDIR", `${path}: Not a directory`);
    try {
      const out: Promise<{ name: string; dir: boolean; size: number }>[] = [];
      for await (const [name, child] of h.entries()) {
        out.push(isDir(child) ? Promise.resolve({ name, dir: true, size: 0 }) : child.getFile().then((f: File) => ({ name, dir: false, size: f.size }), () => ({ name, dir: false, size: 0 })));
      }
      return (await Promise.all(out)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (e) {
      throw await this.#gone(m, e, path);
    }
  }

  async #bytes(m: SavedMount, h: Handle, path: string, limit: number, tooLarge: string): Promise<Uint8Array> {
    if (isDir(h)) throw fail("EISDIR", `${path}: Is a directory`);
    try {
      const file: File = await h.getFile();
      if (file.size > limit) throw fail("EFBIG", tooLarge);
      return new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      throw await this.#gone(m, e, path);
    }
  }

  async readFile(path: string, ask = false): Promise<Uint8Array> {
    const { m, h } = await this.#handle(path, ask);
    return this.#bytes(m, h, path, MAX_SHELL_FILE, `${path}: larger than the shell reads (64 MiB)`);
  }

  /** herdr-app's readTextFile for a path in a mount: its text, or null when there is none; it never asks. */
  async readTextFile(path: string): Promise<string | null> {
    let got: { m: SavedMount; h: Handle };
    try {
      got = await this.#handle(path, false);
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return null;
      throw e;
    }
    if (isDir(got.h)) return null;
    const bytes = await this.#bytes(got.m, got.h, path, MAX_TEXT, "Text file exceeds 1 MiB");
    return new TextDecoder().decode(bytes);
  }

  /** Replaces a file whole if it still holds `expected` (null: if there is none). */
  async writeFile(path: string, data: Uint8Array, expected: Uint8Array | null, ask = false): Promise<void> {
    const { m, parts } = await this.#at(path, ask);
    try {
      let file: Handle;
      if (!parts.length) {
        if (isDir(m.handle)) throw fail("EISDIR", `${path}: Is a directory`);
        file = m.handle;
      } else {
        const parent = await this.#dir(m.handle, parts.slice(0, -1));
        const last = parts.at(-1)!;
        let had: Handle | undefined;
        try {
          had = await parent.getFileHandle(last);
        } catch (e) {
          if ((e as { name?: string })?.name !== "NotFoundError") throw e;
        }
        if (!had && expected !== null) throw fail("ECHANGED", CHANGED);
        file = had ?? (await parent.getFileHandle(last, { create: true }));
        if (had && expected === null) throw fail("ECHANGED", CHANGED);
      }
      if (expected !== null) {
        const now = new Uint8Array(await (await file.getFile()).arrayBuffer());
        if (now.length !== expected.length || now.some((b, i) => b !== expected[i])) throw fail("ECHANGED", CHANGED);
      }
      const w = await file.createWritable();
      await w.write(data);
      await w.close();
    } catch (e) {
      throw await this.#gone(m, e, path);
    }
  }

  async remove(path: string, recursive: boolean, ask = false): Promise<void> {
    const { m, parts } = await this.#at(path, ask);
    if (!parts.length) throw fail("EPERM", `${path} is a folder picked in ChromeOS: umount forgets it`);
    try {
      const parent = await this.#dir(m.handle, parts.slice(0, -1));
      await parent.removeEntry(parts.at(-1)!, { recursive });
    } catch (e) {
      throw await this.#gone(m, e, path);
    }
  }

  async mkdir(path: string, ask = false): Promise<void> {
    const { m, parts } = await this.#at(path, ask);
    if (!parts.length) throw fail("EEXIST", `${path}: File exists`);
    try {
      const parent = await this.#dir(m.handle, parts.slice(0, -1));
      const last = parts.at(-1)!;
      for (const get of ["getFileHandle", "getDirectoryHandle"]) {
        try {
          await parent[get](last);
          throw fail("EEXIST", `${path}: File exists`);
        } catch (e) {
          const n = (e as { name?: string })?.name;
          if (n !== "NotFoundError" && n !== "TypeMismatchError") throw e;
        }
      }
      await parent.getDirectoryHandle(last, { create: true });
    } catch (e) {
      throw await this.#gone(m, e, path, true);
    }
  }

  /** Moves a file within one mount (`FileSystemFileHandle.move`); EXDEV where Chrome cannot, and the shell copies. */
  async rename(from: string, to: string, ask = false): Promise<void> {
    const a = await this.#at(from, ask);
    const b = await this.#at(to, ask);
    if (a.m !== b.m || !a.parts.length || !b.parts.length) throw fail("EXDEV", "cannot move in place");
    const { h } = await this.#handle(from, ask);
    if (isDir(h) || typeof h.move !== "function") throw fail("EXDEV", "cannot move in place");
    try {
      const parent = await this.#dir(b.m.handle, b.parts.slice(0, -1));
      await h.move(parent, b.parts.at(-1)!);
    } catch (e) {
      const n = (e as { name?: string })?.name;
      if (n === "NotSupportedError" || n === "TypeError" || n === "InvalidModificationError") throw fail("EXDEV", "cannot move in place");
      throw await this.#gone(a.m, e, from);
    }
  }

  /** The Go host's `mounts` (go/wasm/mounts.go). `ask`: a terminal the person types in, where Chrome may ask again. */
  shellMounts(ask: boolean): object {
    return {
      list: () => this.list(),
      pick: (name: string) => this.pick(name || undefined),
      allow: (name: string) => this.allow(name),
      unmount: (name: string) => this.unmount(name),
      stat: (p: string) => this.stat(p, ask),
      readDir: (p: string) => this.readDir(p, ask),
      readFile: (p: string) => this.readFile(p, ask),
      writeFile: (p: string, data: Uint8Array, expected: Uint8Array | null) => this.writeFile(p, data, expected, ask),
      remove: (p: string, recursive: boolean) => this.remove(p, recursive, ask),
      mkdir: (p: string) => this.mkdir(p, ask),
      rename: (a: string, b: string) => this.rename(a, b, ask),
    };
  }

  /**
   * herdr-app's watchFolder for a path in a mount, where Chrome has
   * `FileSystemObserver`: resolves the changed paths once something changes.
   * Undefined where there is no observer (the mods poll on a timer too).
   */
  watch(path: string): { done: Promise<string[]>; cancel(): void } | undefined {
    const Observer = (globalThis as Handle).FileSystemObserver;
    if (typeof Observer !== "function" || !path.startsWith(`${MNT}/`)) return undefined;
    let settle: (paths: string[]) => void = () => {};
    const done = new Promise<string[]>((ok) => (settle = ok));
    let observer: Handle;
    const finish = (paths: string[]) => {
      observer?.disconnect?.();
      settle(paths);
    };
    observer = new Observer((records: Handle[]) => {
      finish(records.map((r) => `${path}/${(r.relativePathComponents ?? []).join("/")}`.replace(/\/$/, "")));
    });
    // A folder that cannot be watched settles nothing until cancelled: the mods' watch loops would spin on [].
    void this.#handle(path, false)
      .then(({ h }) => observer.observe(h, { recursive: true }))
      .catch(() => observer?.disconnect?.());
    return { done, cancel: () => finish([]) };
  }
}

/** This computer's files as mods read them: the app's home, and /mnt's picked folders. */
export function thisComputerFiles(home: HomeReader, folders: Folders): HomeReader {
  return Object.freeze({
    home: home.home,
    readTextFile: (path: string) => (path === MNT || path.startsWith(`${MNT}/`) ? folders.readTextFile(path) : home.readTextFile(path)),
  });
}
