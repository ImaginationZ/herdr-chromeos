// The Isolated Web App's entry point. Runs before Doriterm's UI:
//   1. starts the SSH module (Go in WebAssembly) and makes or loads this
//      Chromebook's key (app/device-key.ts);
//   2. opens the app's home (app/home.ts), where the app's SSH reads
//      ~/.ssh/config and ~/.ssh/known_hosts as ssh does; the host keys pinned
//      before (0.3.0's localStorage, the core's store) move to known_hosts once;
//   3. starts the in-app core (src/core/) with its saved machines, each line
//      an SSH connection with the device key (app/machine.ts, app/session.ts);
//      0.3.0's one saved machine carries over;
//   4. asks for a machine only when there is none (the first run), and shows
//      a first-use host key or a refused device key when a line meets one;
//   5. provides window.doriface.openHcLink (patches/0001) so Doriterm's
//      loopback mode opens hc on the in-app core, and window.doriface.openLink;
//   6. saves loopback settings and starts Doriterm's own main module.
// Doriterm's code is unchanged apart from patches/; this file is ours.

import { loadSsh } from "../src/ssh/ssh.ts";
import { firstAvailable, type CarrierKind } from "../src/carrier/carrier.ts";
import { directSockets } from "../src/carrier/direct-sockets.ts";
import { websocketRelay } from "../src/carrier/websocket-relay.ts";
import { startCore } from "../src/core/index.ts";
import { deviceKey, type DeviceKey } from "./device-key.ts";
import { AppHome, homeReader } from "./home.ts";
import { KnownHosts } from "./known-hosts.ts";
import { addressOf, HostKeyChangedError, legacyConfig, legacyPins, SshLines, type MachineConfig } from "./machine.ts";
import { addMachine, AppCore, call } from "./session.ts";
import { RELAY_KEY, SetupScreen } from "./setup.ts";
import { resolveTarget } from "./ssh-config.ts";
import { coreKv, coreStorage, homeStore, savedPins } from "./store.ts";
/** The carriers this build may use, in order of preference (scripts/build-iwa.mjs --carriers). */
declare const HERDR_CARRIERS: string;

const KINDS: Record<string, CarrierKind> = { "direct-sockets": directSockets, "websocket-relay": websocketRelay };
const carriers = HERDR_CARRIERS.split(",").map((id) => KINDS[id]).filter((k): k is CarrierKind => k !== undefined);

const DORITERM_SETTINGS_KEY = "doriface.connection";
/** The in-app core's name, as its machines call it. */
const CORE_NAME = "chromebook";
/** Set in the core's store once 0.3.0's saved machine and pins are carried over (or there were none). */
const MIGRATED = "migrated-from-0.3";
/** Set in the core's store once the pins (the core's and 0.3.0's) are in ~/.ssh/known_hosts. */
const PINS_MOVED = "known-hosts-in-home";

function meta(name: string): string {
  const value = document.querySelector(`meta[name="${name}"]`)?.getAttribute("content");
  if (!value) throw new Error(`the page has no ${name}`);
  return value;
}

/** Doriterm's loopback mode with a placeholder URL and token: the shell's link replaces the WebSocket. */
function useShellLinkSettings(): void {
  let saved: Record<string, unknown> = {};
  try {
    saved = JSON.parse(localStorage.getItem(DORITERM_SETTINGS_KEY) ?? "{}") ?? {};
  } catch {
    saved = {};
  }
  localStorage.setItem(
    DORITERM_SETTINGS_KEY,
    JSON.stringify({ ...saved, mode: "loopback", loopbackUrl: "ws://127.0.0.1:7766/v1/hc", token: "ssh" }),
  );
}

/** How long the window stays hidden before its connections are let go (?hiddenReleaseMs= in a test build). */
const HIDDEN_RELEASE_MS = 10 * 60_000;

function hiddenReleaseMs(): number {
  const asked = Number(new URLSearchParams(location.search).get("hiddenReleaseMs"));
  return HERDR_CARRIERS.includes("websocket-relay") && asked > 0 ? asked : HIDDEN_RELEASE_MS;
}

/**
 * Revalidates the lines after sleep, a network change or the window shown
 * again, and lets them go after the window has been hidden for a while
 * (DESIGN.md, "Connections on demand"; docs/power.md for the numbers).
 */
function watchVisibility(app: AppCore): void {
  const releaseAfter = hiddenReleaseMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    if (document.visibilityState === "hidden") {
      timer ??= setTimeout(() => {
        timer = undefined;
        console.info(`herdr-chromeos: hidden for ${Math.round(releaseAfter / 1000)} s, letting the connections go`);
        app.release();
      }, releaseAfter);
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    if (app.paused) {
      console.info("herdr-chromeos: shown again, reconnecting");
      app.resume();
    } else void app.revalidate();
  };
  // Before Doriterm's own listeners (its main module loads after this), so
  // its wake check goes out behind the revalidation.
  document.addEventListener("visibilitychange", changed);
  addEventListener("online", () => void app.revalidate());
}

/** Why connecting to a machine failed, in the setup screen's words. */
function describe(config: MachineConfig, e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof HostKeyChangedError) return e.message;
  if (/unable to authenticate/.test(message))
    return `${addressOf(config)} did not accept this Chromebook's key. Add its line to ~/.ssh/authorized_keys for ${config.user} there, then connect again.`;
  return `Could not connect: ${message}`;
}

interface Ui {
  home: AppHome;
  screen: SetupScreen;
  device: DeviceKey;
  relay: { relayUrl?: string; relayToken?: string };
  relayBuild: boolean;
}

/** Asks until a machine is added: the first run, or 0.3.0's saved machine when it could not be reached. */
async function firstMachine(app: AppCore, ui: Ui, saved: MachineConfig | undefined, error: string | undefined): Promise<void> {
  for (;;) {
    const answer = await ui.screen.ask(ui.device, { error, relay: ui.relayBuild, ...(saved ? { saved } : {}) });
    if (!answer) continue;
    saved = answer.config;
    if (ui.relayBuild) Object.assign(ui.relay, { relayUrl: answer.relayUrl, relayToken: answer.relayToken });
    const status = ui.screen.status(`Connecting to ${addressOf(answer.config)}…`);
    try {
      await addMachine(app, answer.config, ui.home);
      return;
    } catch (e) {
      error = describe(answer.config, e);
    } finally {
      status.done();
    }
  }
}

/** Add machine, until the Herdr app's is ported (PLAN.md, M5, 5): a button and Ctrl+Shift+M open the same form. */
function addMachineEntry(app: AppCore, ui: Ui): void {
  let open = false;
  const run = async () => {
    if (open) return;
    open = true;
    try {
      let error: string | undefined;
      let saved: MachineConfig | undefined;
      for (;;) {
        const answer = await ui.screen.ask(ui.device, { another: true, error, relay: false, ...(saved ? { saved } : {}) });
        if (!answer) return;
        saved = answer.config;
        const status = ui.screen.status(`Connecting to ${addressOf(answer.config)}…`);
        try {
          const name = await addMachine(app, answer.config, ui.home);
          console.info(`herdr-chromeos: added ${name}`);
          return;
        } catch (e) {
          error = describe(answer.config, e);
        } finally {
          status.done();
        }
      }
    } finally {
      open = false;
    }
  };
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hc-add";
  button.textContent = "Add machine";
  button.title = "Add another machine over SSH (Ctrl+Shift+M)";
  button.addEventListener("click", () => void run());
  document.body.append(button);
  addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.code === "KeyM") {
        e.preventDefault();
        e.stopPropagation();
        void run();
      }
    },
    { capture: true },
  );
}

/**
 * A machine that refuses the device key (`needs_login`) shows its
 * authorized_keys line and Try again (docs/herdr-parity.md, deviation 3);
 * Not now leaves it until its state changes.
 */
function watchRefused(app: AppCore, ui: Ui): void {
  const core = app.core.core;
  const later = new Set<string>();
  let showing = false;
  const check = async () => {
    for (const m of core.machines) if (core.lines.get(m.id)?.state !== "needs_login") later.delete(m.id);
    if (showing || app.paused) return;
    const m = core.machines.find((x) => core.lines.get(x.id)?.state === "needs_login" && !later.has(x.id));
    if (!m) return;
    showing = true;
    try {
      let config: MachineConfig | undefined;
      try {
        config = await app.lines.resolve(m.target);
      } catch {
        config = undefined;
      }
      let error: string | undefined;
      for (;;) {
        const answer = await ui.screen.refused(ui.device, m.name, config, error);
        if (answer === "later" || !core.machines.some((x) => x.id === m.id)) {
          later.add(m.id);
          return;
        }
        const status = ui.screen.status(`Connecting to ${m.name}…`);
        try {
          const v = await call(app.core, "machine.connect", { machine: m.name });
          if (v.state !== "needs_login") return;
          error = `${m.name} still did not accept the key.`;
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        } finally {
          status.done();
        }
      }
    } finally {
      showing = false;
      void check();
    }
  };
  void (async () => {
    for (;;) {
      void check();
      await core.changed.notified();
    }
  })();
}

async function main(): Promise<void> {
  const screen = new SetupScreen();
  await loadSsh(meta("herdr-ssh-wasm"));
  const device = await deviceKey();

  const carrier = firstAvailable(carriers);
  if (!carrier) throw new Error(`none of this build's carriers works here (${HERDR_CARRIERS}); an IWA build needs Chrome's Direct Sockets`);
  const relayBuild = carrier.id === "websocket-relay";
  const relay: Ui["relay"] = {};
  if (relayBuild) {
    const saved = new URLSearchParams(location.search).get("relay") ?? localStorage.getItem(RELAY_KEY);
    if (saved) relay.relayUrl = saved;
  }
  const home = new AppHome(homeStore(), device);
  const ui: Ui = { home, screen, device, relay, relayBuild };

  const store = coreKv();
  const migrated = (await store.get(MIGRATED)) === true;
  const knownHosts = new KnownHosts(home);
  if ((await store.get(PINS_MOVED)) !== true) {
    // The core's pins over 0.3.0's, as version 2 moved them; both stay where they are.
    const moved = await knownHosts.migrate({ ...legacyPins(), ...(await savedPins(store)) });
    if (moved) console.info(`herdr-chromeos: ${moved} pinned host keys moved to ~/.ssh/known_hosts`);
    await store.put(PINS_MOVED, true);
  }

  const lines = new SshLines({
    signer: device,
    hostKeys: knownHosts,
    resolve: (target) => resolveTarget(home, target),
    openCarrier: (host, port) => carrier.open(host, port, relay),
    confirm: (config, info) => screen.confirmHostKey(config, info),
  });
  const core = await startCore({ storage: coreStorage(store), openLink: lines.openLink, name: CORE_NAME });
  const app = new AppCore(core, lines);

  if (core.core.machines.length === 0) {
    const legacy = migrated ? undefined : legacyConfig();
    let error: string | undefined;
    if (legacy && !(relayBuild && !relay.relayUrl)) {
      const status = screen.status(`Connecting to ${addressOf(legacy)}…`);
      try {
        await addMachine(app, legacy, home);
      } catch (e) {
        error = describe(legacy, e);
      } finally {
        status.done();
      }
    }
    if (core.core.machines.length === 0) await firstMachine(app, ui, legacy, error);
  }
  if (!migrated) await store.put(MIGRATED, true);

  Reflect.set(globalThis, "doriface", {
    openHcLink: (signal?: AbortSignal) => app.openHcLink(signal),
    openLink: (href: string) => void window.open(href, "_blank", "noopener,noreferrer"),
  });
  if (HERDR_CARRIERS.includes("websocket-relay")) {
    // A test build: for the tests.
    Reflect.set(globalThis, "herdrApp", app);
    Reflect.set(globalThis, "herdrHome", homeReader(home));
  }
  watchVisibility(app);
  watchRefused(app, ui);
  addMachineEntry(app, ui);
  useShellLinkSettings();
  await import(/* @vite-ignore */ meta("doriterm-main"));
}

void main().catch((error: unknown) => {
  console.error("herdr-chromeos boot failed", error);
  const p = document.createElement("pre");
  p.textContent = `Herdr on ChromeOS could not start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
  document.body.append(p);
});
