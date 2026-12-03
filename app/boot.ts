// The Isolated Web App's entry point. Runs before Doriterm's UI:
//   1. starts the SSH module (Go in WebAssembly);
//   2. makes or loads this Chromebook's key (app/device-key.ts), asks for the
//      machine, connects, confirms the host key once;
//   3. provides window.doriface.openHcLink (patches/0001) so Doriterm's
//      loopback mode opens hc over SSH, and window.doriface.openLink;
//   4. saves loopback settings and starts Doriterm's own main module.
// Doriterm's code is unchanged apart from patches/; this file is ours.

import { loadSsh } from "../src/ssh/ssh.ts";
import { firstAvailable, type CarrierKind } from "../src/carrier/carrier.ts";
import { directSockets } from "../src/carrier/direct-sockets.ts";
import { websocketRelay } from "../src/carrier/websocket-relay.ts";
import { deviceKey } from "./device-key.ts";
import { addressOf, HostKeyChangedError, MachineLinks, saveConfig } from "./machine.ts";
import { SetupScreen } from "./setup.ts";
/** The carriers this build may use, in order of preference (scripts/build-iwa.mjs --carriers). */
declare const HERDR_CARRIERS: string;

const KINDS: Record<string, CarrierKind> = { "direct-sockets": directSockets, "websocket-relay": websocketRelay };
const carriers = HERDR_CARRIERS.split(",").map((id) => KINDS[id]).filter((k): k is CarrierKind => k !== undefined);

const DORITERM_SETTINGS_KEY = "doriface.connection";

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

/** How long the window stays hidden before its connection is let go (?hiddenReleaseMs= in a test build). */
const HIDDEN_RELEASE_MS = 10 * 60_000;

function hiddenReleaseMs(): number {
  const asked = Number(new URLSearchParams(location.search).get("hiddenReleaseMs"));
  return HERDR_CARRIERS.includes("websocket-relay") && asked > 0 ? asked : HIDDEN_RELEASE_MS;
}

/**
 * Revalidates the connection after sleep, a network change or the window
 * shown again, and lets it go after the window has been hidden for a while
 * (DESIGN.md, "Connections on demand"; docs/power.md for the numbers).
 */
function watchVisibility(links: MachineLinks): void {
  const releaseAfter = hiddenReleaseMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    if (document.visibilityState === "hidden") {
      timer ??= setTimeout(() => {
        timer = undefined;
        console.info(`herdr-chromeos: hidden for ${Math.round(releaseAfter / 1000)} s, letting the connection go`);
        links.release();
      }, releaseAfter);
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    if (links.paused) {
      console.info("herdr-chromeos: shown again, reconnecting");
      links.resume();
    } else void links.revalidate();
  };
  document.addEventListener("visibilitychange", changed);
  addEventListener("online", () => void links.revalidate());
}

async function main(): Promise<void> {
  const screen = new SetupScreen();
  screen.status("Starting…");
  await loadSsh(meta("herdr-ssh-wasm"));
  const device = await deviceKey();

  const carrier = firstAvailable(carriers);
  if (!carrier) throw new Error(`none of this build's carriers works here (${HERDR_CARRIERS}); an IWA build needs Chrome's Direct Sockets`);

  let error: string | undefined;
  for (;;) {
    const answer = await screen.ask(device, error, carrier.id === "websocket-relay");
    screen.status(`Connecting to ${addressOf(answer.config)}…`);
    const relay = { relayUrl: answer.relayUrl, relayToken: answer.relayToken };
    const links = new MachineLinks({
      ...answer,
      openCarrier: (host, port) => carrier.open(host, port, relay),
      confirm: (info) => screen.confirmHostKey(answer.config, info),
    });
    try {
      await links.machine();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      error =
        e instanceof HostKeyChangedError
          ? e.message
          : /unable to authenticate/.test(message)
            ? `${addressOf(answer.config)} did not accept this Chromebook's key. Add its line to ~/.ssh/authorized_keys for ${answer.config.user} there, then connect again.`
            : `Could not connect: ${message}`;
      continue;
    }
    saveConfig(answer.config);
    Reflect.set(globalThis, "doriface", {
      openHcLink: (signal?: AbortSignal) => links.openHcLink(signal),
      openLink: (href: string) => void window.open(href, "_blank", "noopener,noreferrer"),
    });
    watchVisibility(links);
    break;
  }
  useShellLinkSettings();
  screen.close();
  await import(/* @vite-ignore */ meta("doriterm-main"));
}

void main().catch((error: unknown) => {
  console.error("herdr-chromeos boot failed", error);
  const p = document.createElement("pre");
  p.textContent = `Herdr on ChromeOS could not start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
  document.body.append(p);
});
