// Port of herdr-core crates/herdr-core/src/remote/run.rs at 0b968a2f4218
// (hc 0.1.23): `forward_once` (run.rs:90-121). Callback grants (`RunGrant`,
// run.rs:8-88) are not ported: they are for parent terminals here.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { updateHint, type Machine } from "../machines.ts";
import type { CallCtx } from "../remote.ts";
import { RpcError, type Json, type JsonObject } from "../rpc.ts";
import type { Core } from "../runtime.ts";
import { deadlineFor, line, localize } from "./route.ts";

export async function forwardOnce(core: Core, m: Machine, method: string, params: JsonObject, ctx: CallCtx = {}): Promise<Json> {
  if (method === "terminal.run") {
    // An older core ends a child with its parent only when asked to.
    params = { ...params, die_with_parent: params["outlive_parent"] !== true };
  }
  const deadline = method === "terminal.send" ? Infinity : deadlineFor(core, method, params);
  const l = await line(core, m, ctx);
  // An older core would read no program as "nothing to run".
  const argv = params["argv"];
  const ownShell = !Array.isArray(argv) || argv.length === 0 || "line" in params;
  if (method === "terminal.run" && ownShell && !l.has("shell")) {
    throw RpcError.new("needs_update", `${m.name}'s hc is older and can't pick its own shell`, updateHint(m.name));
  }
  let reply: Json;
  try {
    reply = await l.call(m.name, method, params, deadline, ctx);
  } catch (e) {
    if (e instanceof RpcError && e.kind === "unknown_method") {
      throw RpcError.new("needs_update", `${m.name}'s hc is older and has no ${method}`, updateHint(m.name));
    }
    throw e;
  }
  // Document contents are opaque: address-shaped keys belong to the client.
  return method.startsWith("doc.") ? reply : localize(core, m.name, [], reply);
}
