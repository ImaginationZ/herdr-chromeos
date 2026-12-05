// The app's own home (DESIGN.md, *Credentials*; docs/ssh-home.md): a small
// file tree in IndexedDB (app/store.ts, store `home`) under HOME, where the
// app's SSH finds `~/.ssh/config` and `~/.ssh/known_hosts` as ssh finds them
// on a laptop. Two files are not stored but made from the device key:
// `~/.ssh/id_ed25519.pub`, its authorized_keys line, and `~/.ssh/id_ed25519`,
// a handle that says where the key is and holds none of it.
//
// Mods get `homeReader`: read only (docs/herdr-parity.md, 9). The app's SSH
// and Settings get the AppHome itself, which also writes.

/** The home's path, as `home()` gives it to mods. */
export const HOME = "/home/herdr-chromeos";
export const SSH_DIR = `${HOME}/.ssh`;
export const CONFIG = `${SSH_DIR}/config`;
export const KNOWN_HOSTS = `${SSH_DIR}/known_hosts`;
export const DEVICE_KEY = `${SSH_DIR}/id_ed25519`;
export const DEVICE_KEY_PUB = `${DEVICE_KEY}.pub`;

/** As herdr-app's readTextFile and writeTextFile: text up to 1 MiB. */
export const MAX_FILE = 1024 * 1024;

/** What the device key's files are made from: its public line and fingerprint, never the private key. */
export interface DeviceKeyFiles {
  line: string;
  fingerprint: string;
}

/** The stored files, by absolute path. IndexedDB in the app (app/store.ts), a map in tests. */
export interface HomeStore {
  get(path: string): Promise<string | undefined>;
  paths(): Promise<string[]>;
  /** Writes `text` if the file now holds `expected` (`undefined`: no file), in one transaction; false if it did not. */
  swap(path: string, expected: string | undefined, text: string): Promise<boolean>;
}

export function memoryHomeStore(initial: Record<string, string> = {}): HomeStore & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  return {
    files,
    get: async (path) => files.get(path),
    paths: async () => [...files.keys()],
    swap: async (path, expected, text) => {
      if (files.get(path) !== expected) return false;
      files.set(path, text);
      return true;
    },
  };
}

/** What the private key's file reads as: where the key is, and no byte of it. */
export function deviceKeyHandle(key: DeviceKeyFiles): string {
  return [
    "# ~/.ssh/id_ed25519 in Herdr on ChromeOS is a handle, not a key.",
    "# The device key is a non-extractable WebCrypto key in this app's storage:",
    "# the app's SSH signs with it, and no page, mod or file can read it.",
    `# Public key: ~/.ssh/id_ed25519.pub (${key.fingerprint})`,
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

  constructor(readonly store: HomeStore, readonly device?: DeviceKeyFiles) {}

  #virtual(path: string): string | null | undefined {
    if (path === DEVICE_KEY_PUB) return this.device ? `${this.device.line}\n` : null;
    if (path === DEVICE_KEY) return this.device ? deviceKeyHandle(this.device) : null;
    return undefined;
  }

  async readTextFile(path: string): Promise<string | null> {
    const full = homePath(path);
    if (!full) return null;
    const made = this.#virtual(full);
    if (made !== undefined) return made;
    return (await this.store.get(full)) ?? null;
  }

  /** Every file's absolute path, the device key's two among them (for Include's patterns). */
  async files(): Promise<string[]> {
    const paths = new Set(await this.store.paths());
    if (this.device) for (const p of [DEVICE_KEY, DEVICE_KEY_PUB]) paths.add(p);
    return [...paths].sort();
  }

  /** The app's SSH and Settings only. Which paths take a write: under `~/.ssh`, not the device key's two. */
  #writable(path: string): string {
    const full = homePath(path);
    if (!full || !full.startsWith(`${SSH_DIR}/`)) throw new Error(`${path}: the app's home takes files under ~/.ssh only`);
    if (full === DEVICE_KEY || full === DEVICE_KEY_PUB) throw new Error(`${path} is the device key's: the app makes it, and it cannot be written`);
    return full;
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
