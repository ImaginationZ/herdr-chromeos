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
//      where `hc machine add` and `hc machine login` ask what ssh asks, and
//      where the folders picked in ChromeOS are mounted at /mnt
//      (app/folders.ts); 0.3.0's one saved machine carries over, with no
//      question;
//   4. draws the window: herdr-app's interface over the in-app core
//      (app/workspace.ts). With no machine (the first run), herdr-app's Add
//      machine opens, as its sidebar's Add machine does;
//   5. revalidates the connections on wake, a network change or the window
//      shown again, holding what is typed meanwhile, and lets them go once
//      the window has been hidden for 10 minutes (docs/power.md).

import { loadSsh } from "../src/ssh/ssh.ts";
import { firstAvailable, type CarrierKind } from "../src/carrier/carrier.ts";
import { directSockets } from "../src/carrier/direct-sockets.ts";
import { websocketRelay } from "../src/carrier/websocket-relay.ts";
import { loadGhosttyCore } from "@doriface/ghostty-wasm";
import { SCREEN_HISTORY_BYTES, startCore, type InAppCore } from "../src/core/index.ts";
import { deviceKey } from "./device-key.ts";
import { chromePickers, Folders, kvMountStore, type Pickers } from "./folders.ts";
import { AppHome, HOME, homeReader } from "./home.ts";
import { KnownHosts } from "./known-hosts.ts";
import { addressOf, legacyConfig, legacyPins, SshLines } from "./machine.ts";
import { Questions, RELAY_KEY } from "./questions.ts";
import { addMachine, AppCore } from "./session.ts";
import { shellExec, shellHost, shellSpawn } from "./shell-host.ts";
import { resolveTarget } from "./ssh-config.ts";
import { coreKv, coreStorage, homeStore, KEYS, kv, savedPins } from "./store.ts";
import { releaseTailnet, startTailnet, viaTailnet } from "./tailnet.ts";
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

function meta(name: string): string {
  const value = document.querySelector(`meta[name="${name}"]`)?.getAttribute("content");
  if (!value) throw new Error(`the page has no ${name}`);
  return value;
}

/**
 * ChromeOS's pickers; in a test build, a picker cannot be driven, so a test
 * may hand the next pick in (`herdrFolderTest.next`, an OPFS folder) and
 * revoke a mount's permission (`herdrFolderTest.revoked`).
 */
function folders(store: ReturnType<typeof coreKv>, questions: Questions): Folders {
  if (!HERDR_CARRIERS.includes("websocket-relay")) return new Folders(kvMountStore(store), { activate: (why, act) => questions.activate(why, act) });
  // deno-lint-ignore no-explicit-any
  const hooks: { next?: () => Promise<any>; revoked: Set<string> } = { revoked: new Set() };
  Reflect.set(globalThis, "herdrFolderTest", hooks);
  const pickers: Pickers = {
    directory: (prompt) => (hooks.next ? hooks.next() : chromePickers.directory(prompt)),
    files: async (multiple, prompt) => (hooks.next ? [await hooks.next()] : chromePickers.files(multiple, prompt)),
  };
  return new Folders(kvMountStore(store), {
    pickers,
    activate: (why, act) => (hooks.next ? act() : questions.activate(why, act)),
    permission: async (name) => (hooks.revoked.has(name) ? "denied" : undefined),
  });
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
  const revalidate = () => {
    win.ws.hold(true);
    void app.revalidate().then(async (ok) => {
      // Not ok: the window's connection closes and opens again; its terminals send what they held once reattached.
      if (!ok) await win.link.reconnected();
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
  addEventListener("online", revalidate);
  // A frozen page (a suspended laptop) thaws with `resume`, and may show no visibility change.
  document.addEventListener("resume", () => document.visibilityState === "visible" && !app.paused && revalidate());
}

async function main(): Promise<void> {
  await loadSsh(meta("herdr-ssh-wasm"));
  const device = await deviceKey();
  const questions = new Questions();

  const carrier = firstAvailable(carriers);
  if (!carrier) throw new Error(`none of this build's carriers works here (${HERDR_CARRIERS}); an IWA build needs Chrome's Direct Sockets`);
  const relay: { relayUrl?: string; relayToken?: string } = {};
  if (carrier.id === "websocket-relay") {
    const saved = new URLSearchParams(location.search).get("relay") ?? localStorage.getItem(RELAY_KEY) ?? undefined;
    if (saved) relay.relayUrl = saved;
    else Object.assign(relay, await questions.relay(undefined));
  }
  const home = new AppHome(homeStore(), device);

  const store = coreKv();
  const migrated = (await store.get(MIGRATED)) === true;
  const knownHosts = new KnownHosts(home);
  if ((await store.get(PINS_MOVED)) !== true) {
    // The core's pins over 0.3.0's, as version 2 moved them; both stay where they are.
    const moved = await knownHosts.migrate({ ...legacyPins(), ...(await savedPins(store)) });
    if (moved) console.info(`herdr-chromeos: ${moved} pinned host keys moved to ~/.ssh/known_hosts`);
    await store.put(PINS_MOVED, true);
  }

  // A tailnet's hosts go through the app's own tailnet device once `tailscale up` joined it (app/tailnet.ts).
  // A test build logs tailscale's own lines with ?tailnetLog=1.
  const tailnetLog = HERDR_CARRIERS.includes("websocket-relay") && new URLSearchParams(location.search).has("tailnetLog");
  await startTailnet(kv(KEYS), tailnetLog ? (line) => console.debug(`tailnet: ${line}`) : undefined);
  const openCarrier = viaTailnet((host: string, port: number) => carrier.open(host, port, relay));
  const lines = new SshLines({
    signer: device,
    hostKeys: knownHosts,
    resolve: (target) => resolveTarget(home, target),
    openCarrier,
  });
  let inApp: InAppCore | undefined;
  const picked = folders(store, questions);
  const hostOptions = { core: () => inApp!, lines, home, knownHosts, device, openCarrier, folders: picked };
  const host = shellHost(hostOptions);
  // The mods' exec on this computer: no terminal, so Chrome is not asked again for a folder.
  const execHost = shellHost(hostOptions, false);
  // Each of This computer's terminals keeps a screen on the engine the views use (docs/in-app-core.md).
  const screens = () => loadGhosttyCore({ scrollbackLimit: SCREEN_HISTORY_BYTES });
  const core = await startCore({ storage: coreStorage(store), openLink: lines.openLink, name: CORE_NAME, spawn: shellSpawn(() => host), shell: ["sh"], home: HOME, screens });
  inApp = core;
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
  const win = await startWindow({ core: app, home, questions, root, folders: picked, exec: shellExec(() => execHost) });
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
    Reflect.set(globalThis, "herdrFolders", picked);
  }
  watchVisibility(app, win);
  document.body.dataset.ready = "1";
}

void main().catch((error: unknown) => {
  console.error("herdr-chromeos boot failed", error);
  const p = document.createElement("pre");
  p.textContent = `Herdr on ChromeOS could not start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
  document.body.append(p);
});
