// The app's own home (DESIGN.md, *Credentials*; docs/ssh-home.md): a small
// file tree in IndexedDB (app/store.ts, store `home`) under HOME, where the
// app's SSH finds `~/.ssh/config` and `~/.ssh/known_hosts` as ssh finds them
// on a laptop, and the device key's two files, `~/.ssh/id_ed25519` and its
// `.pub` (app/device-key.ts). Two more are not stored but made from the
// older WebCrypto key, where 0.6.0 or before made one:
// `~/.ssh/id_ed25519_webcrypto.pub`, its authorized_keys line, and
// `~/.ssh/id_ed25519_webcrypto`, a handle that holds none of it; removing
// the handle forgets that key.
//
// Mods get `homeReader`: read only (docs/herdr-parity.md, 9). The app's SSH
// and Settings get the AppHome itself, which also writes under ~/.ssh. This
// computer's shell (app/shell-host.ts) writes anywhere in the home, the
// device key's files among them, as a person can on a laptop, and keeps an
// empty folder as a path ending in `/`.

/** The home's path, as `home()` gives it to mods. */
export const HOME = "/home/herdr-chromeos";
export const SSH_DIR = `${HOME}/.ssh`;
export const CONFIG = `${SSH_DIR}/config`;
export const KNOWN_HOSTS = `${SSH_DIR}/known_hosts`;
export const DEVICE_KEY = `${SSH_DIR}/id_ed25519`;
export const DEVICE_KEY_PUB = `${DEVICE_KEY}.pub`;
export const OLDER_KEY = `${SSH_DIR}/id_ed25519_webcrypto`;
export const OLDER_KEY_PUB = `${OLDER_KEY}.pub`;

/** As herdr-app's readTextFile and writeTextFile: text up to 1 MiB. */
export const MAX_FILE = 1024 * 1024;

/** What the older key's files are made from: its public line and fingerprint, never the private key; and how to forget it. */
export interface OlderKeyFiles {
  line: string;
  fingerprint: string;
  forget(): Promise<void>;
}

/**
 * One stored file: its bytes (text where they are UTF-8, which is what the
 * app's own writers write) and when it last changed (ms since the epoch; 0
 * for a file stored before 0.9, kept as text alone). The in-app Linux writes
 * any bytes (app/linux/home-fs.ts).
 */
export interface HomeEntry {
  data: string | Uint8Array;
  mtime: number;
}

/** The stored files, by absolute path. IndexedDB in the app (app/store.ts), a map in tests. */
export interface HomeStore {
  /** A file's text: bytes that are not UTF-8 read with replacement characters. */
  get(path: string): Promise<string | undefined>;
  paths(): Promise<string[]>;
  /** Writes `text` (`undefined`: removes the file) if the file now holds `expected` (`undefined`: no file), in one transaction; false if it did not. */
  swap(path: string, expected: string | undefined, text: string | undefined): Promise<boolean>;
  /** A file as stored. */
  entry(path: string): Promise<HomeEntry | undefined>;
  /** Writes (`undefined`: removes) several files in one transaction. */
  apply(changes: ReadonlyArray<readonly [string, HomeEntry | undefined]>): Promise<void>;
}

/** A stored value as an entry: a plain string is a file from before 0.9. */
export function asEntry(v: unknown): HomeEntry | undefined {
  if (typeof v === "string") return { data: v, mtime: 0 };
  if (v && typeof v === "object" && "data" in v) {
    const e = v as HomeEntry;
    if (typeof e.data === "string" || e.data instanceof Uint8Array) return { data: e.data, mtime: Number(e.mtime) || 0 };
  }
  return undefined;
}

export const entryText = (e: HomeEntry | undefined): string | undefined =>
  e === undefined ? undefined : typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data);

/** Bytes as an entry's data: text where they are UTF-8. */
export function entryData(bytes: Uint8Array): string | Uint8Array {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return bytes.slice();
  }
}

/** A store in memory (tests, and the in-app Linux's /tmp): text the app writes stays a plain string, as the tests read it. */
export function memoryHomeStore(initial: Record<string, string> = {}): HomeStore & { files: Map<string, string | HomeEntry> } {
  const files = new Map<string, string | HomeEntry>(Object.entries(initial));
  return {
    files,
    get: async (path) => entryText(asEntry(files.get(path))),
    paths: async () => [...files.keys()],
    swap: async (path, expected, text) => {
      if (entryText(asEntry(files.get(path))) !== expected) return false;
      if (text === undefined) files.delete(path);
      else files.set(path, text);
      return true;
    },
    entry: async (path) => asEntry(files.get(path)),
    apply: async (changes) => {
      for (const [path, e] of changes) e === undefined ? files.delete(path) : files.set(path, e);
    },
  };
}

/** What the older key's handle reads as: where the key is, and no byte of it. */
export function olderKeyHandle(key: Pick<OlderKeyFiles, "fingerprint">): string {
  return [
    "# ~/.ssh/id_ed25519_webcrypto is a handle, not a key: the device key",
    "# Herdr on ChromeOS made up to 0.6.0, a non-extractable WebCrypto key in",
    "# this app's storage. The app's SSH offers it after ~/.ssh/id_ed25519, so",
    "# machines that know only it still let you in. Once ssh-copy-id has put",
    "# ~/.ssh/id_ed25519.pub on each of them, rm this file to forget the key.",
    `# Public key: ~/.ssh/id_ed25519_webcrypto.pub (${key.fingerprint})`,
    "",
  ].join("\n");
}

/**
 * An absolute path in the home for `p`: `~`, `~/…` or an absolute path,
 * with `.` and `..` resolved; undefined when it is outside the home.
 */
export function homePath(p: string): string | undefined {
  let full: string;
  if (p === "~") full = HOME;
  else if (p.startsWith("~/")) full = `${HOME}/${p.slice(2)}`;
  else if (p.startsWith("/")) full = p;
  else return undefined;
  const parts: string[] = [];
  for (const part of full.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  const out = `/${parts.join("/")}`;
  return out === HOME || out.startsWith(`${HOME}/`) ? out : undefined;
}

/** herdr-app's message when a compare-and-swap write finds other text (mod_files.rs:52-57). */
export const CHANGED_OUTSIDE = "The file changed outside Herdr. Reload before saving; your draft is still here.";

/** The home's read side, the only one mods are given. */
export interface HomeReader {
  /** The home's path: `home()`. */
  readonly home: string;
  /** A file's text, or null when there is none (as herdr-app's readTextFile). */
  readTextFile(path: string): Promise<string | null>;
}

export class AppHome implements HomeReader {
  readonly home = HOME;

  constructor(readonly store: HomeStore, public older?: OlderKeyFiles) {}

  #virtual(path: string): string | null | undefined {
    if (path === OLDER_KEY_PUB) return this.older ? `${this.older.line}\n` : null;
    if (path === OLDER_KEY) return this.older ? olderKeyHandle(this.older) : null;
    return undefined;
  }

  async readTextFile(path: string): Promise<string | null> {
    const full = homePath(path);
    if (!full) return null;
    const made = this.#virtual(full);
    if (made !== undefined) return made;
    return (await this.store.get(full)) ?? null;
  }

  /** Every file's absolute path, the older key's two among them (for Include's patterns). */
  async files(): Promise<string[]> {
    return (await this.entries()).filter((p) => !p.endsWith("/"));
  }

  /** As `files`, with each empty folder the shell made, as its path ending in `/`. */
  async entries(): Promise<string[]> {
    const paths = new Set(await this.store.paths());
    if (this.older) for (const p of [OLDER_KEY, OLDER_KEY_PUB]) paths.add(p);
    return [...paths].sort();
  }

  /** This computer's shell only: which paths take a write there: the home's, not the older key's two. */
  #shellWritable(path: string): string {
    const full = homePath(path);
    if (!full || full === HOME) throw new Error(`${path}: not a file in the app's home`);
    if (this.older && (full === OLDER_KEY || full === OLDER_KEY_PUB)) throw new Error(`${path} is the older WebCrypto key's: it cannot be written; rm ~/.ssh/id_ed25519_webcrypto forgets that key`);
    return full;
  }

  /**
   * This computer's shell: writes `text` (null: removes the file) if the
   * file still holds `expected` (null: none), as writeTextFile does, anywhere
   * in the home. A folder the file is in no longer needs its `/` marker.
   */
  async shellWrite(path: string, text: string | null, expected: string | null): Promise<void> {
    if (text === null && this.older && homePath(path) === OLDER_KEY) {
      // rm of the handle: the older key is forgotten, and its .pub goes with it.
      await this.older.forget();
      this.older = undefined;
      return;
    }
    const full = this.#shellWritable(path);
    if (text !== null && new TextEncoder().encode(text).length > MAX_FILE) throw new Error("Text file exceeds 1 MiB");
    if (!(await this.store.swap(full, expected ?? undefined, text ?? undefined))) throw new Error(CHANGED_OUTSIDE);
    if (text === null) return;
    for (let dir = full.slice(0, full.lastIndexOf("/")); dir.length > HOME.length; dir = dir.slice(0, dir.lastIndexOf("/"))) {
      await this.store.swap(`${dir}/`, "", undefined);
    }
  }

  /** This computer's shell: an empty folder, kept as its path ending in `/` until a file is in it. */
  async mkdir(path: string): Promise<void> {
    const full = this.#shellWritable(path);
    const all = await this.store.paths();
    if (all.some((p) => p.startsWith(`${full}/`))) return;
    if (all.includes(full)) throw new Error(`${path}: a file is there`);
    await this.store.swap(`${full}/`, undefined, "");
  }

  /**
   * The app's SSH and Settings only. Which paths take a write: under
   * `~/.ssh`, not the device key's or the older key's files (only the shell,
   * that is a person, changes those).
   */
  #writable(path: string): string {
    const full = homePath(path);
    if (!full || !full.startsWith(`${SSH_DIR}/`)) throw new Error(`${path}: the app's home takes files under ~/.ssh only`);
    if ([DEVICE_KEY, DEVICE_KEY_PUB, OLDER_KEY, OLDER_KEY_PUB].includes(full)) throw new Error(`${path} is a key's: only This computer's shell changes it`);
    return full;
  }

  /**
   * A new device key (app/device-key.ts): its private file where there is
   * none, then its `.pub` over whatever is there; false, and nothing
   * written, if a private file is there already.
   */
  async createDeviceKey(privateText: string, line: string): Promise<boolean> {
    if (!(await this.store.swap(DEVICE_KEY, undefined, privateText))) return false;
    for (;;) {
      const now = await this.store.get(DEVICE_KEY_PUB);
      if (await this.store.swap(DEVICE_KEY_PUB, now, `${line}\n`)) return true;
    }
  }

  /**
   * Writes a file if it still holds `expected` (null: if there is none), as
   * herdr-app's writeTextFile; otherwise rejects with its message.
   */
  async writeTextFile(path: string, text: string, expected: string | null): Promise<void> {
    const full = this.#writable(path);
    if (new TextEncoder().encode(text).length > MAX_FILE) throw new Error("Text file exceeds 1 MiB");
    if (!(await this.store.swap(full, expected ?? undefined, text))) throw new Error(CHANGED_OUTSIDE);
  }

  /** Changes a file from what it holds now (null: none); `change` returning undefined leaves it. Retries a lost race. */
  async update(path: string, change: (text: string | null) => string | undefined): Promise<string | null> {
    const full = this.#writable(path);
    for (;;) {
      const now = (await this.store.get(full)) ?? null;
      const next = change(now);
      if (next === undefined) return now;
      if (new TextEncoder().encode(next).length > MAX_FILE) throw new Error("Text file exceeds 1 MiB");
      if (await this.store.swap(full, now ?? undefined, next)) return next;
    }
  }
}

/** The home as mods see it: `home()` and `readTextFile`, nothing that writes. */
export function homeReader(home: AppHome): HomeReader {
  return Object.freeze({ home: home.home, readTextFile: (path: string) => home.readTextFile(path) });
}
