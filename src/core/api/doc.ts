// Port of herdr-core crates/herdr-core/src/api/doc.rs at 0b968a2f4218
// (hc 0.1.23): the core's own documents, opaque JSON with a version.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { checkName } from "../addr.ts";
import { docEvent } from "../events.ts";
import { Params, RpcError, q, type Json, type JsonObject } from "../rpc.ts";
import type { Core, Doc } from "../runtime.ts";

export function docGet(core: Core, params: Json): JsonObject {
  const name = new Params(params).string("name");
  checkName(name);
  const doc = core.docs.get(name);
  return { value: doc?.value ?? null, version: doc?.version ?? 0 };
}

function allDocs(core: Core): Record<string, Doc> {
  const out: Record<string, Doc> = {};
  for (const name of [...core.docs.keys()].sort()) out[name] = core.docs.get(name)!;
  return out;
}

export function docSet(core: Core, params: Json): Promise<JsonObject> {
  const p = new Params(params);
  const name = p.string("name");
  if (!("value" in p.p)) throw RpcError.invalidParams("missing field `value`");
  const value = p.p["value"]!;
  const version = p.u64("version");
  // hc holds its state lock across the write: one doc.set at a time.
  const run = async (): Promise<JsonObject> => {
    checkName(name);
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 1024 * 1024) {
      throw RpcError.invalidParams("document exceeds 1 MiB of JSON");
    }
    const current = core.docs.get(name)?.version ?? 0;
    if (version !== current) {
      throw RpcError.new("conflict", `document ${q(name)} is at version ${current}, not ${version}`, "read doc.get and retry with its version");
    }
    const next = current + 1;
    const previous = core.docs.get(name);
    core.docs.set(name, { value, version: next });
    try {
      await core.storage.saveDocs(allDocs(core));
    } catch (e) {
      if (previous) core.docs.set(name, previous);
      else core.docs.delete(name);
      throw RpcError.internal(`cannot save document: ${e instanceof Error ? e.message : String(e)}`);
    }
    docEvent(core, name, { name, version: next }, undefined);
    return { version: next };
  };
  const done = core.docLock.then(run, run);
  core.docLock = done.catch(() => {});
  return done;
}
