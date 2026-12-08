// The app's WireGuard tunnels (go/wgquick, herdrSsh.wireguard), as wg-quick
// brings them up on a laptop: This computer's `wg-quick up <name>` reads
// ~/.config/wireguard/<name>.conf from the app's home. Once a tunnel is up,
// the app's ssh to an address inside a peer's AllowedIPs goes through it,
// and with DNS set, the app looks names up with that server inside the
// tunnel; everything else goes with the carrier as before (PLAN.md, *After
// M5: networks*; docs/herdr-parity.md, *WireGuard*).
//
// The keys are in the files, in the app's home, as ~/.ssh/id_ed25519 is
// (an export carries them). Which tunnels are up is kept in IndexedDB
// (app/store.ts, store `keys`, key `wireguard`: their names and files), and
// they come back up at the app's start, as wg-quick@<name> under systemd.
// Their sockets go with the other connections when the window has been
// hidden for a while, and come back on the next dial (docs/power.md).
// The UDP socket to each peer is the carrier's (src/carrier/): Direct
// Sockets' UDPSocket in the IWA, the relay in the test build.

import type { TcpCarrier, UdpCarrier } from "../src/carrier/carrier.ts";
import type { Kv } from "./store.ts";

const KEY = "wireguard";

interface Kept {
  name: string;
  path: string;
}

interface WireguardModule {
  start(options: {
    kept: Kept[];
    save(kept: Kept[]): void;
    read(path: string): Promise<string | null>;
    udp(host: string, port: number): Promise<UdpCarrier>;
    log?(line: string): void;
  }): void;
  route(host: string): Promise<{ address: string; tunnel: string } | null>;
  dial(address: string, port: number): Promise<TcpCarrier>;
  release(): void;
}

function module(): WireguardModule | undefined {
  return Reflect.get(globalThis.herdrSsh ?? {}, "wireguard") as WireguardModule | undefined;
}

function keptOf(value: unknown): Kept[] {
  if (!Array.isArray(value)) return [];
  return value.filter((k): k is Kept => typeof k?.name === "string" && typeof k?.path === "string");
}

/** Starts the tunnels' module; the tunnels that were up come back, each from its file. */
export async function startWireguard(
  keys: Kv,
  home: { readTextFile(path: string): Promise<string | null> },
  udp: ((host: string, port: number) => Promise<UdpCarrier>) | undefined,
  log?: (line: string) => void,
): Promise<void> {
  const wg = module();
  if (!wg) return;
  const kept = keptOf(await keys.get(KEY));
  let saving = Promise.resolve();
  wg.start({
    kept,
    ...(log ? { log } : {}),
    read: (path) => home.readTextFile(path),
    udp: (host, port) => (udp ? udp(host, port) : Promise.reject(new Error("this build's carrier has no UDP: WireGuard needs Direct Sockets"))),
    save(list) {
      const snapshot = keptOf(list).map(({ name, path }) => ({ name, path }));
      saving = saving.then(() => keys.put(KEY, snapshot)).catch((e: unknown) => console.warn("herdr-chromeos: the WireGuard tunnels up were not kept", e));
    },
  });
}

/** The carrier opener, with hosts a tunnel routes going through it. */
export function viaWireguard(open: (host: string, port: number) => Promise<TcpCarrier>): (host: string, port: number) => Promise<TcpCarrier> {
  return async (host, port) => {
    const wg = module();
    const route = wg ? await wg.route(host) : null;
    if (!route) return open(host, port);
    // A name the tunnel's DNS answered with an address outside every tunnel: dialed there, as a laptop would.
    return route.tunnel ? wg!.dial(route.address, port) : open(route.address, port);
  };
}

/** The window hidden for long: the tunnels' sockets go until the next dial. */
export function releaseWireguard(): void {
  module()?.release();
}
