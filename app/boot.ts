// The app's entry point (the Isolated Web App, or an ordinary web page with
// the relay carrier):
//   1. starts the SSH module (Go in WebAssembly) and makes or loads the
//      device key (app/device-key.ts);
//   2. opens the app's home (app/home.ts), where the app's SSH reads
//      ~/.ssh/config and ~/.ssh/known_hosts as ssh does; the host keys pinned
//      before (0.3.0's localStorage, the core's store) move to known_hosts once;
//   3. starts the in-app core (src/core/) with its saved machines, each line
//      an SSH connection with the device key that asks nothing, as hc's ssh
//      with BatchMode (app/machine.ts, app/session.ts), and This computer's
//      terminals, each running the app's shell (go/shell, app/shell-host.ts),
//      where `hc machine add` and `hc machine login` ask what ssh asks;
//      0.3.0's one saved machine carries over, with no question;
//   4. draws the window: herdr-app's interface over the in-app core
//      (app/workspace.ts), its Settings with the export and import
//      (app/backup.ts) and, where the build has network components, the
//      Network page (app/network.ts). With no machine (the first run),
//      herdr-app's Add machine opens, as its sidebar's Add machine does;
//   5. revalidates the connections on wake, a network change or the window
//      shown again, holding what is typed meanwhile, and lets them go once
//      the window has been hidden for 10 minutes (docs/power.md).

import { loadSsh } from "../src/ssh/ssh.ts";
import { firstAvailable, type CarrierKind } from "../src/carrier/carrier.ts";
import { directSockets, listenLoopback } from "../src/carrier/direct-sockets.ts";
import { websocketRelay } from "../src/carrier/websocket-relay.ts";
import { loadGhosttyCore } from "@doriface/ghostty-wasm";
import { SCREEN_HISTORY_BYTES, startCore, type InAppCore } from "../src/core/index.ts";
import { exportTo, importFrom } from "./backup.ts";
import { deviceKey, indexedDbStore, olderKey } from "./device-key.ts";
import { AppHome, HOME, homeReader, OLDER_KEY, OLDER_KEY_PUB } from "./home.ts";
import { KnownHosts } from "./known-hosts.ts";
import { InAppLinux } from "./linux/host.ts";
import { LINUX_SHELL, linuxSpawn } from "./linux/spawn.ts";
import { addressOf, legacyConfig, legacyPins, SshLines } from "./machine.ts";
import { Questions, RELAY_KEY } from "./questions.ts";
import { addMachine, AppCore } from "./session.ts";
import { shellExec, shellHelpers, shellHost, shellSpawn } from "./shell-host.ts";
import { resolveTarget } from "./ssh-config.ts";
import { coreKv, coreStorage, homeStore, KEYS, kv, savedPins, type Kv } from "./store.ts";
import { refreshTailnet, releaseTailnet, startTailnet, viaTailnet } from "./tailnet.ts";
import { releaseWireguard, startWireguard, viaWireguard } from "./wireguard.ts";
import { startXray } from "./xray.ts";
import { viaProxy } from "./proxy.ts";
import { networkIn, pickFileInChromeOS } from "./network.ts";
import { startWindow, type AppWindowHandle } from "./workspace.ts";
/** The carriers this build may use, in order of preference (scripts/build-iwa.mjs --carriers). */
declare const HERDR_CARRIERS: string;

const KINDS: Record<string, CarrierKind> = { "direct-sockets": directSockets, "websocket-relay": websocketRelay };
const carriers = HERDR_CARRIERS.split(",").map((id) => KINDS[id]).filter((k): k is CarrierKind => k !== undefined);

/** The in-app core's name, as its machines call it. */
const CORE_NAME = "herdr-chromeos";
/** Set in the core's store once 0.3.0's saved machine and pins are carried over (or there were none). */
const MIGRATED = "migrated-from-0.3";
/** Set in the core's store once the pins (the core's and 0.3.0's) are in ~/.ssh/known_hosts. */
const PINS_MOVED = "known-hosts-in-home";
/**
 * Where 0.5.1 to 0.6.0 kept the handles of the folders picked in ChromeOS
 * (the core's store, key `folders`). The owner dropped the feature
 * (2026-12-07); boot deletes the entry, so no handle to a ChromeOS folder
 * lingers in the app's storage.
 */
const PICKED_FOLDERS = "folders";

function meta(name: string): string {
  const value = document.querySelector(`meta[name="${name}"]`)?.getAttribute("content");
  if (!value) throw new Error(`the page has no ${name}`);
  return value;
}

/** How long the window stays hidden before its connections are let go (?hiddenReleaseMs= in a test build). */
const HIDDEN_RELEASE_MS = 10 * 60_000;

function hiddenReleaseMs(): number {
  const asked = Number(new URLSearchParams(location.search).get("hiddenReleaseMs"));
  return HERDR_CARRIERS.includes("websocket-relay") && asked > 0 ? asked : HIDDEN_RELEASE_MS;
}

/**
 * Revalidates the lines after sleep, a network change or the window shown
 * again, holding what is typed into the terminals until they answer, and
 * lets them go after the window has been hidden for a while (DESIGN.md,
 * "Connections on demand"; docs/power.md for the numbers).
 */
function watchVisibility(app: AppCore, win: AppWindowHandle): void {
  const releaseAfter = hiddenReleaseMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const revalidate = (woke = false) => {
    // Woken or a new network: the tailnet's paths are made anew at once, not after a dial waits for them.
    if (woke) refreshTailnet("woke");
    win.ws.hold(true);
    void app.revalidate().then(async (ok) => {
      // Not ok: the window's connection closes and opens again; its terminals send what they held once reattached.
      if (!ok) {
        refreshTailnet("a connection did not survive");
        await win.link.reconnected();
      }
      win.ws.hold(false);
    });
  };
  const changed = () => {
    if (document.visibilityState === "hidden") {
      timer ??= setTimeout(() => {
        timer = undefined;
        console.info(`herdr-chromeos: hidden for ${Math.round(releaseAfter / 1000)} s, letting the connections go`);
        app.release();
        releaseTailnet();
        releaseWireguard();
      }, releaseAfter);
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    if (app.paused) {
      console.info("herdr-chromeos: shown again, reconnecting");
      app.resume();
    } else revalidate();
  };
  document.addEventListener("visibilitychange", changed);
  addEventListener("online", () => revalidate(true));
  // A frozen page (a suspended laptop) thaws with `resume`, and may show no visibility change.
  document.addEventListener("resume", () => document.visibilityState === "visible" && !app.paused && revalidate(true));
}

/** ChromeOS's folder picker; null when the person dismissed it. */
async function pickDirectory(mode: "read" | "readwrite"): Promise<FileSystemDirectoryHandle | null> {
  const pick = Reflect.get(globalThis, "showDirectoryPicker") as ((o: object) => Promise<FileSystemDirectoryHandle>) | undefined;
  if (!pick) throw new Error("This Chrome has no folder picker (File System Access).");
  try {
    return await pick({ id: "herdr-backup", mode, startIn: "documents" });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") return null;
    throw e;
  }
}

/** Settings' export and import (app/backup.ts): the folder picked in ChromeOS's picker. */
function backupIn(home: AppHome, core: Kv) {
  return {
    async exportTo() {
      const dir = await pickDirectory("readwrite");
      if (!dir) return null;
      const r = await exportTo(dir, home, core);
      return `Exported ${r.files} files to ${dir.name}/${r.folder}. It holds the device key unencrypted: keep it as you keep SSH keys.`;
    },
    async importFrom() {
      const dir = await pickDirectory("read");
      if (!dir) return null;
      const r = await importFrom(dir, home, core);
      // The core reads its machines and layouts at start: a reload, before it saves its own over them.
      location.reload();
      return `Imported ${r.files} files from ${r.folder}. Reloading.`;
    },
  };
}

async function main(): Promise<void> {
  await loadSsh(meta("herdr-ssh-wasm"));
  performance.mark("boot:ssh");
  // The WebCrypto key 0.6.0 and before made, where there is one: offered after the device key's file (app/device-key.ts).
  const olderStore = indexedDbStore();
  const older = await olderKey(olderStore);
  const questions = new Questions();

  const carrier = firstAvailable(carriers);
  if (!carrier) throw new Error(`none of this build's carriers works here (${HERDR_CARRIERS}); an IWA build needs Chrome's Direct Sockets`);
  const relay: { relayUrl?: string; relayToken?: string } = {};
  if (carrier.id === "websocket-relay") {
    const saved = new URLSearchParams(location.search).get("relay") ?? localStorage.getItem(RELAY_KEY) ?? undefined;
    if (saved) relay.relayUrl = saved;
    else Object.assign(relay, await questions.relay(undefined));
  }
  const home = new AppHome(homeStore(), older && { line: older.line, fingerprint: older.fingerprint, forget: () => olderStore.remove() });
  await deviceKey(home);
  // Read at each connection, so a key changed in This computer's shell, or the older one forgotten there, holds at once.
  const keys = async () => ({ privateKey: (await deviceKey(home)).privateKey, signers: older && home.older ? [older] : [] });

  const store = coreKv();
  const migrated = (await store.get(MIGRATED)) === true;
  const knownHosts = new KnownHosts(home);
  if ((await store.get(PINS_MOVED)) !== true) {
    // The core's pins over 0.3.0's, as version 2 moved them; both stay where they are.
    const moved = await knownHosts.migrate({ ...legacyPins(), ...(await savedPins(store)) });
    if (moved) console.info(`herdr-chromeos: ${moved} pinned host keys moved to ~/.ssh/known_hosts`);
    await store.put(PINS_MOVED, true);
  }
  await store.delete(PICKED_FOLDERS);

  performance.mark("boot:keys");
  // A tailnet's hosts go through the app's own tailnet device once `tailscale up` joined it (app/tailnet.ts).
  // A test build logs tailscale's own lines with ?tailnetLog=1.
  const tailnetLog = HERDR_CARRIERS.includes("websocket-relay") && new URLSearchParams(location.search).has("tailnetLog");
  // Its direct paths take the carrier's bound UDP, where it has some.
  const tailnetUdp = carrier.bindUdp && carrier.localAddresses
    ? { bind: (family: 4 | 6, port: number) => carrier.bindUdp!(family, port, relay), localAddresses: () => carrier.localAddresses!(relay) }
    : undefined;
  await startTailnet(kv(KEYS), tailnetLog ? (line) => console.debug(`tailnet: ${line}`) : undefined, tailnetUdp);
  // A WireGuard tunnel's AllowedIPs go through it once `wg-quick up` brought it up (app/wireguard.ts).
  // A test build logs wireguard-go's errors with ?wireguardLog=1.
  const wireguardLog = HERDR_CARRIERS.includes("websocket-relay") && new URLSearchParams(location.search).has("wireguardLog");
  const udp = carrier.openUdp?.bind(carrier);
  await startWireguard(kv(KEYS), home, udp && ((host, port) => udp(host, port, relay)), wireguardLog ? (line) => console.debug(line) : undefined);
  const direct = viaTailnet(viaWireguard((host: string, port: number) => carrier.open(host, port, relay)));
  // The app's Xray, where the build has it (app/xray.ts): its outbound TCP by the carrier, never by the
  // browser's fetch or WebSocket; its inbounds also on 127.0.0.1 for ChromeOS. ?xrayLog=1 logs it in a test build.
  const xrayLog = HERDR_CARRIERS.includes("websocket-relay") && new URLSearchParams(location.search).has("xrayLog");
  await startXray({ keys: kv(KEYS), readFile: (p) => home.readTextFile(p), dial: direct, listen: listenLoopback, ...(xrayLog ? { log: (line: string) => console.debug(`xray: ${line}`) } : {}) });
  performance.mark("boot:networks");
  // A Host's ProxyCommand of nc's form goes to a proxy on the app's loopback (app/proxy.ts).
  const openCarrier = viaProxy(direct);
  const lines = new SshLines({
    keys,
    hostKeys: knownHosts,
    resolve: (target) => resolveTarget(home, target),
    openCarrier,
  });
  // The in-app Linux (docs/in-app-linux.md), started when a program first asks for it.
  const linux = new InAppLinux({
    openCarrier,
    home: HOME,
    user: HOME.split("/").pop()!,
    homeStore: home.store,
    virtual: {
      paths: () => (home.older ? [OLDER_KEY, OLDER_KEY_PUB] : []),
      read: (path) => home.readTextFile(path),
      remove: (path) => home.shellWrite(path, null, null),
    },
    // `hc`, `nc` and the components' commands in bash run This computer's shell's (app/linux/helpers.ts).
    helpers: shellHelpers(() => host),
  });
  let inApp: InAppCore | undefined;
  const host = shellHost({ core: () => inApp!, lines, home, knownHosts, keys, openCarrier });
  // Each of This computer's terminals keeps a screen on the engine the views use (docs/in-app-core.md).
  const screens = () => loadGhosttyCore({ scrollbackLimit: SCREEN_HISTORY_BYTES });
  // This computer's terminals run bash in the in-app Linux, or This computer's shell where it cannot run
  // (app/linux/spawn.ts); mods' exec stays on the shell (the owner, 2026-12-15).
  const spawn = linuxSpawn(linux, shellSpawn(() => host));
  const shell = globalThis.crossOriginIsolated === true ? LINUX_SHELL : ["sh"];
  const core = await startCore({ storage: coreStorage(store), openLink: lines.openLink, name: CORE_NAME, spawn, shell, home: HOME, screens });
  inApp = core;
  performance.mark("boot:core");
  const app = new AppCore(core, lines);

  // 0.3.0's one machine: added as it was (now a Host), its pin already in known_hosts.
  const legacy = migrated || core.core.machines.length > 0 ? undefined : legacyConfig();
  if (legacy) {
    try {
      await addMachine(app, legacy, home);
    } catch (e) {
      // Its Host is written: Add machine lists it, and adding it from there asks what this could not.
      console.warn(`herdr-chromeos: 0.3.0's machine ${addressOf(legacy)} was not added: ${(e as Error).message}`);
    }
  }
  if (!migrated) await store.put(MIGRATED, true);

  const root = document.createElement("div");
  root.id = "herdr";
  document.body.append(root);
  const win = await startWindow({ core: app, home, questions, root, exec: shellExec(() => host), backup: backupIn(home, store), network: networkIn({ home, pickFile: pickFileInChromeOS, open: (url) => void window.open(url, "_blank", "noopener,noreferrer") }) });
  // As herdr-app at start (window.rs:926): the welcome on a first install,
  // whose second page adds machines, else What's new for a spotlight not
  // shown yet. Welcomed before but with no machine (every one removed):
  // Add machine, as the sidebar's machine menu opens it.
  const opened = win.app.openAtStart();
  if (opened !== "welcome" && core.core.machines.length === 0) win.openMachineAdd();

  if (HERDR_CARRIERS.includes("websocket-relay")) {
    // A test build: for the tests.
    Reflect.set(globalThis, "herdrApp", app);
    Reflect.set(globalThis, "herdrHome", homeReader(home));
    Reflect.set(globalThis, "herdrWindow", win);
    Reflect.set(globalThis, "herdrLinux", linux);
    Reflect.set(globalThis, "herdrOpenCarrier", openCarrier);
  }
  watchVisibility(app, win);
  document.body.dataset.ready = "1";
  performance.mark("boot:window");
  logBoot();
}

/**
 * One console line with the start's steps, in ms since the page opened: the
 * SSH module, the device key and stores, the network components, the core,
 * and the window drawn. The in-app Linux logs its own start (app/linux/host.ts).
 */
function logBoot(): void {
  const at = (name: string) => performance.getEntriesByName(`boot:${name}`)[0]?.startTime;
  const steps = ["ssh", "keys", "networks", "core", "window"].map((n) => `${n} ${Math.round(at(n) ?? NaN)}`);
  console.info(`herdr-chromeos: started in ms since the page opened: ${steps.join(", ")}`);
}

void main().catch((error: unknown) => {
  console.error("herdr-chromeos boot failed", error);
  const p = document.createElement("pre");
  p.textContent = `Herdr on ChromeOS could not start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
  document.body.append(p);
});
