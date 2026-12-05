// The app's two homes (docs/herdr-parity.md, deviations 4 and 9):
// - appHome(): herdr-app's ~/.config/herdr-app as a virtual folder in the
//   app's own storage, writable: settings.json, keys.json, layouts/, themes/,
//   view.json, shared.json, layouts/.state/. Writes follow herdr-app
//   src/mod_files.rs (a5b0c75000d0): at most 1 MiB, compare-and-swap on the
//   text the writer last read, `null` creating a new file only.
// - home(): the app's own read-only home, with `.ssh/config` (empty until
//   deviation 4 decides who writes it).
// Both are kept in a synchronous key-value store (memory in tests,
// localStorage in the app), one key per file.

import MAIN_LAYOUT from "../../upstream/herdr-app/defaults/layouts/main.json" with { type: "text" };
import ATOM from "../../upstream/herdr-app/defaults/themes/atom-one-dark.json" with { type: "text" };
import WIN98 from "../../upstream/herdr-app/defaults/themes/win98.json" with { type: "text" };
import { DEFAULT_KEYS } from "./keys.ts";

export const APP_HOME = "/herdr-app";
/** home(): the app's home, the same path as app/home.ts HOME (its reader is wired at boot integration). */
export const HOME = "/home/herdr-chromeos";
export const LIMIT = 1024 * 1024;

export interface KeyValue {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
  keys(): string[];
}

export function memoryKeyValue(): KeyValue & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k) ?? null,
    set: (k, v) => (v === null ? map.delete(k) : map.set(k, v)),
    keys: () => [...map.keys()],
  };
}

/** The browser's localStorage under one prefix. */
export function browserKeyValue(storage: Storage, prefix = "herdr-app:"): KeyValue {
  return {
    get: (k) => storage.getItem(prefix + k),
    set: (k, v) => (v === null ? storage.removeItem(prefix + k) : storage.setItem(prefix + k, v)),
    keys: () => Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)),
  };
}

/** Herdr's shipped files, installed where missing (`install_layouts`, `install_themes`, keys.rs `load`). */
const SHIPPED: Record<string, string> = {
  "layouts/main.json": MAIN_LAYOUT as unknown as string,
  "themes/atom-one-dark.json": ATOM as unknown as string,
  "themes/win98.json": WIN98 as unknown as string,
  "keys.json": DEFAULT_KEYS,
};

const byteLength = (s: string) => new TextEncoder().encode(s).length;

export class AppHome {
  readonly kv: KeyValue;
  /** Called with a path after it changed (the window's file watch). */
  onChange: (path: string) => void = () => {};

  constructor(kv: KeyValue) {
    this.kv = kv;
    for (const [path, text] of Object.entries(SHIPPED)) {
      // Herdr's own layouts are replaced at start; keys.json and themes only when missing.
      if (path.startsWith("layouts/") || this.read(path) === null) this.put(path, text);
    }
    if (this.kv.get("home:.ssh/config") === null) this.kv.set("home:.ssh/config", "");
  }

  /** A path under appHome() relative to it, or null. */
  static relative(path: string): string | null {
    if (path === APP_HOME) return "";
    return path.startsWith(`${APP_HOME}/`) ? path.slice(APP_HOME.length + 1) : null;
  }

  read(rel: string): string | null {
    return this.kv.get(`file:${rel}`);
  }

  /** The app's own home, read only. */
  readHome(rel: string): string | null {
    return this.kv.get(`home:${rel}`);
  }

  /** The app's own files, written without a check (view.json, shared.json, layout state). */
  put(rel: string, text: string | null): void {
    this.kv.set(`file:${rel}`, text);
    this.onChange(rel);
  }

  /** `mod_files::write`: only if the file still holds `expected`; null creates a new one. */
  write(rel: string, text: string, expected: string | null): void {
    if (byteLength(text) > LIMIT) throw new Error("Text file exceeds 1 MiB");
    const now = this.read(rel);
    if (expected === null) {
      if (now !== null) throw new Error("The file changed outside Herdr. Reload before saving; your draft is still here.");
    } else if (now !== expected) {
      throw new Error("The file changed outside Herdr. Reload before saving; your draft is still here.");
    }
    this.put(rel, text);
  }

  list(prefix: string): string[] {
    return this.kv.keys().filter((k) => k.startsWith(`file:${prefix}`)).map((k) => k.slice(5)).sort();
  }
}
