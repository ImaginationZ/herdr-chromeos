// The Isolated Web App's entry point. Runs before Doriterm's UI:
//   1. starts the SSH module (Go in WebAssembly);
//   2. asks for the machine and key, connects, confirms the host key once;
//   3. provides window.doriface.openHcLink (patches/0001) so Doriterm's
//      loopback mode opens hc over SSH, and window.doriface.openLink;
//   4. saves loopback settings and starts Doriterm's own main module.
// Doriterm's code is unchanged apart from patches/; this file is ours.

import { loadSsh } from "../src/ssh/ssh.ts";
import { firstAvailable, type CarrierKind } from "../src/carrier/carrier.ts";
import { directSockets } from "../src/carrier/direct-sockets.ts";
import { websocketRelay } from "../src/carrier/websocket-relay.ts";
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

async function main(): Promise<void> {
  const screen = new SetupScreen();
  screen.status("Starting…");
  await loadSsh(meta("herdr-ssh-wasm"));

  const carrier = firstAvailable(carriers);
  if (!carrier) throw new Error(`none of this build's carriers works here (${HERDR_CARRIERS}); an IWA build needs Chrome's Direct Sockets`);

  let error: string | undefined;
  for (;;) {
    const answer = await screen.ask(error, carrier.id === "websocket-relay");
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
      error = e instanceof HostKeyChangedError ? e.message : `Could not connect: ${e instanceof Error ? e.message : String(e)}`;
      continue;
    }
    saveConfig(answer.config);
    Reflect.set(globalThis, "doriface", {
      openHcLink: (signal?: AbortSignal) => links.openHcLink(signal),
      openLink: (href: string) => void window.open(href, "_blank", "noopener,noreferrer"),
    });
    // Revalidate after sleep, a network change or the window shown again.
    const revalidate = () => void links.revalidate();
    addEventListener("online", revalidate);
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && revalidate());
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
