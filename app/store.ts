// The app's own storage in IndexedDB (database `herdr-chromeos`): the device
// key (app/device-key.ts, store `keys`); from version 2, the in-app core's
// identity, machines and documents (store `core`); from version 3, the files
// of the app's home (app/home.ts, store `home`, by absolute path; each file a
// string before 0.9, then `{ data, mtime }`, its data text or bytes). An update
// only adds stores: a version 1 database, as 0.3.0 left it, gains `core` and
// `home` and keeps its key; a version 2 one gains `home` and keeps the rest.
// The pins version 2 kept in `core` (`known-hosts`) are left there, moved
// into ~/.ssh/known_hosts once (app/boot.ts). This computer's terminals
// (after 0.4.0) are one more key in `core` (`terminals`), and its `herdr-app`
// layout document one more entry of `docs`: a version 3 database, as 0.4.0
// left it, keeps every store and key, and needs no upgrade.

import type { CoreStorage, Saved } from "../src/core/index.ts";
import { asEntry, entryText, type HomeStore } from "./home.ts";
import type { Pin } from "./machine.ts";

const DB = "herdr-chromeos";
const VERSION = 3;
export const KEYS = "keys";
const CORE = "core";
export const HOME_STORE = "home";

export function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Opens the database, creating the stores a newer version adds. */
export function openDb(factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  const r = factory.open(DB, VERSION);
  r.onupgradeneeded = () => {
    for (const name of [KEYS, CORE, HOME_STORE]) if (!r.result.objectStoreNames.contains(name)) r.result.createObjectStore(name);
  };
  return request(r);
}

/** A key-value view of one store: every call opens and closes the database, so no connection blocks an upgrade. */
export interface Kv {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export function kv(store: string, factory: IDBFactory = indexedDB): Kv {
  const write = async (change: (s: IDBObjectStore) => void) => {
    const db = await openDb(factory);
    try {
      const tx = db.transaction(store, "readwrite");
      change(tx.objectStore(store));
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    async get(key) {
      const db = await openDb(factory);
      try {
        return await request(db.transaction(store).objectStore(store).get(key));
      } finally {
        db.close();
      }
    },
    put: (key, value) => write((s) => s.put(value, key)),
    delete: (key) => write((s) => s.delete(key)),
  };
}

export const coreKv = (factory?: IDBFactory): Kv => kv(CORE, factory);

/** The in-app core's storage (docs/in-app-core.md, *What the app supplies*) over a key-value store. */
export function coreStorage(store: Kv): CoreStorage {
  return {
    async load(): Promise<Saved> {
      const [core, machines, docs, terminals] = await Promise.all([store.get("identity"), store.get("machines"), store.get("docs"), store.get("terminals")]);
      return {
        ...(core && typeof core === "object" ? { core: core as Saved["core"] } : {}),
        ...(Array.isArray(machines) ? { machines: machines as Saved["machines"] } : {}),
        ...(docs && typeof docs === "object" ? { docs: docs as Saved["docs"] } : {}),
        ...(terminals && typeof terminals === "object" ? { terminals: terminals as Saved["terminals"] } : {}),
      };
    },
    saveCore: (info) => store.put("identity", info),
    saveMachines: (machines) => store.put("machines", machines),
    saveDocs: (docs) => store.put("docs", docs),
    saveTerminals: (terminals) => store.put("terminals", terminals),
  };
}

/** The host keys version 2 pinned by `host:port` in the core's store (`known-hosts`), now only read to move them. */
export async function savedPins(store: Kv): Promise<Record<string, Pin>> {
  const raw = await store.get("known-hosts");
  return isPins(raw) ? { ...raw } : {};
}

/** The home's files in IndexedDB; a compare-and-swap is one readwrite transaction. */
export function homeStore(factory: IDBFactory = indexedDB): HomeStore {
  const run = async <T>(mode: IDBTransactionMode, body: (s: IDBObjectStore) => Promise<T>): Promise<T> => {
    const db = await openDb(factory);
    try {
      const tx = db.transaction(HOME_STORE, mode);
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
      const result = await body(tx.objectStore(HOME_STORE));
      await done;
      return result;
    } finally {
      db.close();
    }
  };
  return {
    get: (path) => run("readonly", async (s) => entryText(asEntry(await request(s.get(path))))),
    entry: (path) => run("readonly", async (s) => asEntry(await request(s.get(path)))),
    apply: (changes) =>
      run("readwrite", async (s) => {
        for (const [path, e] of changes) e === undefined ? s.delete(path) : s.put(e, path);
      }),
    paths: () => run("readonly", async (s) => (await request(s.getAllKeys())).map(String)),
    swap: (path, expected, text) =>
      run(
        "readwrite",
        (s) =>
          // The put is made in the get's success callback, while the transaction is still active.
          new Promise<boolean>((resolve, reject) => {
            const r = s.get(path);
            r.onerror = () => reject(r.error);
            r.onsuccess = () => {
              const now = entryText(asEntry(r.result));
              if (now !== expected) return resolve(false);
              if (text === undefined) s.delete(path);
              else s.put({ data: text, mtime: Date.now() }, path);
              resolve(true);
            };
          }),
      ),
  };
}

export function isPins(v: unknown): v is Record<string, Pin> {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v).every((p) => typeof p === "object" && p !== null && typeof p.type === "string" && typeof p.fingerprint === "string")
  );
}
