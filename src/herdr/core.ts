// The core as herdr-app's window uses it (herdr-app src/hc.rs at
// a5b0c75000d0: `Core::call`, `RpcError`, `error_kind`), over Doriterm's
// HcConnection connected to the in-app core. Errors read as hc.rs's do with
// anyhow's `{:#}`: `<method>: <message> (<hint>)`, with the core's `kind`.

import type { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import type { EventFeed } from "../../upstream/doriterm/packages/client/src/event-feed.ts";

export class CoreError extends Error {
  readonly kind: string | null;
  constructor(message: string, kind: string | null) {
    super(message);
    this.kind = kind;
  }
}

/** `hc::error_kind`: the core's `data.kind`, when the error is one. */
export const errorKind = (e: unknown): string | null => (e instanceof CoreError ? e.kind : null);

export interface Core {
  readonly hello: { core: { id: string; name: string }; [k: string]: unknown };
  // deno-lint-ignore no-explicit-any
  call(method: string, params?: object, timeoutMs?: number): Promise<any>;
  subscribe(): Promise<EventFeed>;
  close(): void;
}

/** hc.rs's call timeout: 10 s, as `Core::call` waits for a reply. */
export const CALL_TIMEOUT_MS = 10_000;

export function coreOver(hc: HcConnection): Core {
  return {
    hello: hc.hello as unknown as Core["hello"],
    async call(method, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
      try {
        return await hc.callByName(method as never, params, { timeoutMs });
      } catch (e) {
        const err = e as { name?: string; message?: string; kind?: string; hint?: string };
        if (err?.name === "HcRpcError") {
          const hint = err.hint ? ` (${err.hint})` : "";
          throw new CoreError(`${method}: ${err.message ?? "core call failed"}${hint}`, err.kind ?? null);
        }
        if (err?.name === "HcTimeoutError" || /timed out|timeout/i.test(err?.message ?? "")) {
          throw new CoreError(`${method}: no reply from core`, null);
        }
        throw new CoreError(`${method}: ${err?.message ?? String(e)}`, null);
      }
    },
    subscribe: () => hc.subscribe({}),
    close: () => hc.close(),
  };
}
