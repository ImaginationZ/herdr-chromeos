// The app's own tailnet device (go/tailnet, herdrSsh.tailnet): Tailscale in
// the page, which This computer's `tailscale up` joins to a tailnet. Once it
// is up, the app's ssh reaches a tailnet address or a MagicDNS name through
// it, as a laptop running Tailscale does, and everything else with the
// carrier as before (PLAN.md, *After M5: networks*; docs/spike-networks.md).
//
// The device's state (its machine key, node key and prefs) is a secret of
// the device key's kind: it is kept in IndexedDB beside it (app/store.ts,
// store `keys`, key `tailnet`), never in the app's home, and kept across
// updates. The node lets go with the other connections when the window has
// been hidden for a while, and starts again on the next dial (docs/power.md).
//
// With the carrier's UDP (Direct Sockets' UDPSocket in bound mode), the
// device reaches peers directly once NAT traversal finds a way, and through
// Tailscale's DERP relays until then or where none is found (go/tailnet/udp.go).

import type { TcpCarrier, UdpBinding } from "../src/carrier/carrier.ts";
import type { Kv } from "./store.ts";

const KEY = "tailnet";

/** The UDP the device's direct paths use. */
export interface TailnetUdp {
  bind(family: 4 | 6, port: number): Promise<UdpBinding>;
  localAddresses(): Promise<string[]>;
}

interface TailnetModule {
  start(options: { kept: Record<string, Uint8Array>; save(key: string, value: Uint8Array | null): void; log?(line: string): void; udp?: TailnetUdp }): void;
  routes(host: string): Promise<boolean>;
  dial(host: string, port: number): Promise<TcpCarrier>;
  release(): void;
  refresh(why: string): void;
}

function module(): TailnetModule | undefined {
  return Reflect.get(globalThis.herdrSsh ?? {}, "tailnet") as TailnetModule | undefined;
}

/** What `keys` holds for the device: its state, key by key. */
function keptOf(value: unknown): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [k, v] of Object.entries(value)) if (v instanceof Uint8Array) out[k] = v;
  return out;
}

/** Starts the device from what `keys` kept; a device that was up joins again. Without udp, DERP only. */
export async function startTailnet(keys: Kv, log?: (line: string) => void, udp?: TailnetUdp): Promise<void> {
  const tn = module();
  if (!tn) return;
  const kept = keptOf(await keys.get(KEY));
  // Writes in order, each one the whole state, so the last one wins.
  let saving = Promise.resolve();
  tn.start({
    kept: { ...kept },
    ...(log ? { log } : {}),
    ...(udp ? { udp } : {}),
    save(key, value) {
      if (value === null) delete kept[key];
      else kept[key] = value;
      const snapshot = { ...kept };
      saving = saving.then(() => keys.put(KEY, snapshot)).catch((e: unknown) => console.warn("herdr-chromeos: the tailnet's state was not kept", e));
    },
  });
}

/** The carrier opener, with tailnet hosts going through the device. */
export function viaTailnet(open: (host: string, port: number) => Promise<TcpCarrier>): (host: string, port: number) => Promise<TcpCarrier> {
  return async (host, port) => {
    const tn = module();
    if (tn && (await tn.routes(host))) return tn.dial(host, port);
    return open(host, port);
  };
}

/** The window hidden for long: the node goes until the next dial. */
export function releaseTailnet(): void {
  module()?.release();
}

/** The page woke or the network changed: a running node makes its paths anew, as the old ones may be dead without a word. */
export function refreshTailnet(why: string): void {
  module()?.refresh(why);
}
