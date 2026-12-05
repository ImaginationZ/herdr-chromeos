// Port of herdr-app src/mirror_sync.rs at a5b0c75000d0: latest-state CAS
// flushing of each machine's `herdr-app` document, with one request per
// machine and no operation queue.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { CALL_TIMEOUT_MS, errorKind, type Core } from "./core.ts";
import { readDocument, type Document } from "./mirror.ts";

export class Slot {
  document: Document | null = null;
  version = 0;
  available = false;
  readAttempted = false;
  connected = false;
  connectedSince: number | null = null;
  pending: Promise<unknown> | null = null;
  dirty = false;
  blocked = false;
  error: string | null = null;
  notifiedError: string | null = null;

  layout(): "ready" | "loading" | "unavailable" {
    if (this.available) return "ready";
    if (this.connected && !this.readAttempted) return "loading";
    return "unavailable";
  }

  ready(): boolean {
    return this.connected && this.pending === null && (!this.blocked || this.dirty);
  }

  connection(connected: boolean, since: number | null, reason: string | null): void {
    if (connected && (!this.connected || this.connectedSince !== since)) {
      this.blocked = false;
      this.dirty = true;
      this.available = false;
      this.readAttempted = false;
      this.error = null;
    } else if (!connected) {
      this.available = false;
      this.error = reason;
    }
    this.connected = connected;
    this.connectedSince = since;
  }
}

export interface Work {
  machine: string;
  version: number;
  write: Document | null;
}

export type Outcome =
  | { kind: "read" | "written" | "conflict"; document: Document; version: number }
  | { kind: "undecodable" | "blocked" | "unavailable"; error: string };

function rpcError(e: unknown): Outcome {
  const reason = e instanceof Error ? e.message : String(e);
  const kind = errorKind(e);
  return kind === "needs_update" || kind === "needs_login" ? { kind: "blocked", error: reason } : { kind: "unavailable", error: reason };
}

const on = (machine: string) => (machine === "" ? null : machine);
const u64 = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

async function read(core: Core, machine: string, timeout: number): Promise<Outcome> {
  let result;
  try {
    result = await core.call("doc.get", { name: "herdr-app", on: on(machine) }, timeout);
  } catch (e) {
    return rpcError(e);
  }
  let document: Document;
  try {
    document = readDocument(result?.value ?? null);
  } catch (e) {
    return { kind: "undecodable", error: `Cannot read this machine's layout: ${(e as Error).message}` };
  }
  const version = u64(result?.version);
  if (version === null) return { kind: "undecodable", error: "Layout document has no version" };
  return { kind: "read", document, version };
}

export async function round(core: Core, work: Work, timeout = CALL_TIMEOUT_MS): Promise<[string, Outcome]> {
  const deadline = Date.now() + timeout;
  if (work.write === null) return [work.machine, await read(core, work.machine, timeout)];
  const document = work.write;
  try {
    const v = await core.call("doc.set", { name: "herdr-app", on: on(work.machine), version: work.version, value: document }, timeout);
    const version = u64(v?.version);
    return [work.machine, version === null ? { kind: "undecodable", error: "Layout write returned no version" } : { kind: "written", document, version }];
  } catch (e) {
    if (errorKind(e) !== "conflict") return [work.machine, rpcError(e)];
    const r = await read(core, work.machine, Math.max(0, deadline - Date.now()));
    return [work.machine, r.kind === "read" ? { ...r, kind: "conflict" } : r];
  }
}
