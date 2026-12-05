// The app's own storage in IndexedDB (database `herdr-chromeos`): the device
// key (app/device-key.ts, store `keys`) and, from version 2, the in-app
// core's identity, machines and documents and the pinned host keys (store
// `core`). An update keeps both stores; a version 1 database, as 0.3.0 left
// it, gains `core` and keeps its key.

import type { CoreStorage, Saved } from "../src/core/index.ts";
import type { Pin } from "./machine.ts";

const DB = "herdr-chromeos";
const VERSION = 2;
export const KEYS = "keys";
const CORE = "core";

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
    for (const name of [KEYS, CORE]) if (!r.result.objectStoreNames.contains(name)) r.result.createObjectStore(name);
  };
  return request(r);
}

/** A key-value view of one store: every call opens and closes the database, so no connection blocks an upgrade. */
export interface Kv {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

export function kv(store: string, factory: IDBFactory = indexedDB): Kv {
  return {
    async get(key) {
      const db = await openDb(factory);
      try {
        return await request(db.transaction(store).objectStore(store).get(key));
      } finally {
        db.close();
      }
    },
    async put(key, value) {
      const db = await openDb(factory);
      try {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put(value, key);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    },
  };
}

export const coreKv = (factory?: IDBFactory): Kv => kv(CORE, factory);

/** The in-app core's storage (docs/in-app-core.md, *What the app supplies*) over a key-value store. */
export function coreStorage(store: Kv): CoreStorage {
  return {
    async load(): Promise<Saved> {
      const [core, machines, docs] = await Promise.all([store.get("identity"), store.get("machines"), store.get("docs")]);
      return {
        ...(core && typeof core === "object" ? { core: core as Saved["core"] } : {}),
        ...(Array.isArray(machines) ? { machines: machines as Saved["machines"] } : {}),
        ...(docs && typeof docs === "object" ? { docs: docs as Saved["docs"] } : {}),
      };
    },
    saveCore: (info) => store.put("identity", info),
    saveMachines: (machines) => store.put("machines", machines),
    saveDocs: (docs) => store.put("docs", docs),
  };
}

/** Pinned host keys by `host:port`, kept in memory and written through. */
export class PinStore {
  #pins: Record<string, Pin>;
  #saving: Promise<void> = Promise.resolve();

  private constructor(readonly store: Kv, pins: Record<string, Pin>) {
    this.#pins = pins;
  }

  static async load(store: Kv): Promise<PinStore> {
    const raw = await store.get("known-hosts");
    return new PinStore(store, isPins(raw) ? { ...raw } : {});
  }

  get(address: string): Pin | undefined {
    return this.#pins[address];
  }

  all(): Record<string, Pin> {
    return { ...this.#pins };
  }

  set(address: string, pin: Pin): Promise<void> {
    this.#pins = { ...this.#pins, [address]: { type: pin.type, fingerprint: pin.fingerprint } };
    const snapshot = this.#pins;
    this.#saving = this.#saving.then(() => this.store.put("known-hosts", snapshot));
    return this.#saving;
  }
}

export function isPins(v: unknown): v is Record<string, Pin> {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v).every((p) => typeof p === "object" && p !== null && typeof p.type === "string" && typeof p.fingerprint === "string")
  );
}
