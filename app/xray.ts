// The app's Xray (go/xray, herdrSsh.xray): upstream Xray-core in the page,
// which This computer's `xray up` starts from a config.json in the app's
// home (~/.config/xray/config.json by default) and the app starts again at
// its next start, as a service, until `xray down` (docs/xray.md).
//
// - Xray's outbound TCP goes through the carrier (Direct Sockets in the
//   IWA), never through the browser's fetch or WebSocket, which ChromeOS's
//   proxy setting would send back into this Xray.
// - Each inbound also gets a real listener on 127.0.0.1:PORT
//   (TCPServerSocket), joined to Xray's own in the page, so ChromeOS's
//   proxy setting can point at it while the app's window is open.
// - The app's own ssh reaches an inbound through a ProxyCommand of nc's
//   form (app/proxy.ts), in the page.
//
// What `xray up` kept (the config's path) is in IndexedDB (store `keys`,
// key `xray`); the config itself stays in the home, where an export carries
// it. Xray is not let go when the window has been hidden for a while: its
// listeners and connections stay (the owner, 2026-12-07).

import type { TcpCarrier } from "../src/carrier/carrier.ts";
import type { Kv } from "./store.ts";

const KEY = "xray";

interface XrayModule {
  start(options: {
    kept: { config: string } | null;
    save(state: { config: string } | null): void;
    readFile(path: string): Promise<string | null>;
    dial(host: string, port: number): Promise<TcpCarrier>;
    listen?(port: number, accept: (carrier: TcpCarrier) => void): Promise<{ close(): void }>;
    log?(line: string): void;
  }): void;
}

function module(): XrayModule | undefined {
  return Reflect.get(globalThis.herdrSsh ?? {}, "xray") as XrayModule | undefined;
}

export interface XrayOptions {
  keys: Kv;
  readFile(path: string): Promise<string | null>;
  /** Xray's outbound TCP: the app's carrier. */
  dial(host: string, port: number): Promise<TcpCarrier>;
  /** A loopback listener for ChromeOS (TCPServerSocket); absent where there is none. */
  listen?(port: number, accept: (carrier: TcpCarrier) => void): Promise<{ close(): void }>;
  log?(line: string): void;
}

/** Starts the service; a config `xray up` kept starts again. Nothing in a build without Xray. */
export async function startXray(o: XrayOptions): Promise<void> {
  const x = module();
  if (!x) return;
  const value = await o.keys.get(KEY);
  const kept = typeof value === "object" && value !== null && typeof (value as { config?: unknown }).config === "string" ? { config: (value as { config: string }).config } : null;
  let saving = Promise.resolve();
  x.start({
    kept,
    save(state) {
      saving = saving
        .then(() => (state ? o.keys.put(KEY, { config: state.config }) : o.keys.delete(KEY)))
        .catch((e: unknown) => console.warn("herdr-chromeos: xray's state was not kept", e));
    },
    readFile: o.readFile,
    dial: o.dial,
    ...(o.listen ? { listen: o.listen } : {}),
    ...(o.log ? { log: o.log } : {}),
  });
}
