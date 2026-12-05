// The shared rig for browser tests: testsshd (an isolated hc), one server for
// the page (dist/iwa, the test build, with the IWA's headers) and a
// same-origin relay standing in for Direct Sockets, counting what crosses it,
// and Playwright's Chromium.

import { appendFile } from "node:fs/promises";
import { connect as tcp } from "node:net";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { IWA_CSP, LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { SshByteLink } from "../../src/ssh/ssh-link.ts";
import { loadWasm, machineFor, root, startTestSshd, within, type Fixture } from "../support.ts";

export const STEP = 20_000;
export const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${s}`);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".png": "image/png", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".ico": "image/x-icon", ".txt": "text/plain", ".mjs": "text/javascript",
  ".pfb": "application/x-font-type1",
};

/** What crossed the relay: SSH ciphertext, both ways. */
export interface Traffic {
  up: number;
  down: number;
  messagesUp: number;
  messagesDown: number;
  sockets: number;
  open: number;
}

interface Socket {
  to: string;
  sock?: ReturnType<typeof tcp>;
  queue: Uint8Array[];
  stalled: boolean;
  dead?: boolean;
  /** Bytes held while stalled, each way: TCP keeps a sleeping socket's data and delivers it late, it never drops it. */
  heldUp?: Uint8Array[];
  heldDown?: Uint8Array[];
}

export interface Rig {
  origin: string;
  relayUrl: string;
  sshd: Fixture;
  browser: Browser;
  traffic: Traffic;
  /**
   * Stops carrying bytes on every socket open now, without closing them: a suspended laptop, Wi-Fi gone. With
   * `forever`, those sockets never carry again (a silently dead connection); new sockets work. Otherwise `unstall`.
   */
  stall(forever?: boolean): void;
  unstall(): void;
  /** Ends every open socket at once: the network changed. */
  dropAll(): void;
  /** A connection of the test's own to the same isolated core (or to another testsshd's). */
  fixture(f?: Fixture): Promise<{ hc: HcConnection; close(): void }>;
  stop(): Promise<void>;
}

export async function startRig(opts: { headed?: boolean; args?: string[] } = {}): Promise<Rig> {
  const dist = join(root, "dist/iwa");
  const build = JSON.parse(await Bun.file(join(dist, "herdr/build.json")).text().catch(() => "{}"));
  if (!String(build.carriers ?? "").includes("websocket-relay"))
    throw new Error("dist/iwa is not a test build: run `node scripts/build-iwa.mjs --test` first");
  const traffic: Traffic = { up: 0, down: 0, messagesUp: 0, messagesDown: 0, sockets: 0, open: 0 };
  const sockets = new Set<{ data: Socket; close(code?: number): void }>();
  const server = Bun.serve<Socket>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/__bridge") {
        const to = url.searchParams.get("to") ?? "";
        if (!/^127\.0\.0\.1:\d+$/.test(to)) return new Response("loopback only", { status: 403 });
        const asked = req.headers.get("sec-websocket-protocol") ?? "";
        if (!asked.split(",").map((p) => p.trim()).includes("herdr-relay.v1")) return new Response("subprotocol", { status: 400 });
        return srv.upgrade(req, { data: { to, queue: [], stalled: false }, headers: { "Sec-WebSocket-Protocol": "herdr-relay.v1" } })
          ? undefined
          : new Response("upgrade", { status: 400 });
      }
      let file = Bun.file(join(dist, url.pathname));
      if (url.pathname.endsWith("/") || !(await file.exists())) file = Bun.file(join(dist, "index.html"));
      const ext = file.name?.slice(file.name.lastIndexOf(".")) ?? "";
      return new Response(file, {
        headers: {
          "Content-Type": TYPES[ext] ?? "application/octet-stream",
          "Content-Security-Policy": IWA_CSP,
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    },
    websocket: {
      open(ws) {
        traffic.sockets++;
        traffic.open++;
        sockets.add(ws);
        const [host, port] = ws.data.to.split(":");
        const sock = tcp({ host, port: Number(port) });
        ws.data.sock = sock;
        sock.on("connect", () => {
          for (const b of ws.data.queue) sock.write(b);
          ws.data.queue = [];
        });
        sock.on("data", (b) => {
          if (ws.data.dead) return; // a dead connection: gone for good
          if (ws.data.stalled) return void (ws.data.heldDown ??= []).push(new Uint8Array(b));
          traffic.down += b.byteLength;
          traffic.messagesDown++;
          ws.sendBinary(b);
        });
        sock.on("close", () => ws.close(1000));
        sock.on("error", () => ws.close(1011));
      },
      message(ws, msg) {
        if (ws.data.dead) return;
        const bytes = typeof msg === "string" ? new TextEncoder().encode(msg) : new Uint8Array(msg);
        if (ws.data.stalled) return void (ws.data.heldUp ??= []).push(bytes);
        traffic.up += bytes.byteLength;
        traffic.messagesUp++;
        if (ws.data.sock?.readyState === "open") ws.data.sock.write(bytes);
        else ws.data.queue.push(bytes);
      },
      close(ws) {
        traffic.open--;
        sockets.delete(ws);
        ws.data.sock?.end();
      },
    },
  });
  const sshd = await startTestSshd();
  const browser = await chromium.launch({ headless: !opts.headed, args: opts.args ?? LAUNCH_ARGS });
  await loadWasm();
  const origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    relayUrl: `ws://127.0.0.1:${server.port}/__bridge`,
    sshd,
    browser,
    traffic,
    stall(forever = false) {
      for (const ws of sockets) {
        ws.data.stalled = true;
        if (forever) ws.data.dead = true;
      }
    },
    unstall() {
      for (const ws of sockets) {
        if (ws.data.dead) continue;
        ws.data.stalled = false;
        for (const b of ws.data.heldDown ?? []) {
          traffic.down += b.byteLength;
          traffic.messagesDown++;
          ws.sendBinary(b);
        }
        for (const b of ws.data.heldUp ?? []) {
          traffic.up += b.byteLength;
          traffic.messagesUp++;
          ws.data.sock?.write(b);
        }
        ws.data.heldDown = ws.data.heldUp = undefined;
      }
    },
    dropAll() {
      for (const ws of sockets) {
        ws.data.sock?.destroy();
        ws.close(1011);
      }
    },
    async fixture(f = sshd) {
      const { machine } = await machineFor(f);
      const hc = await within(HcConnection.open(await SshByteLink.open(machine)), STEP, "fixture hello");
      return { hc, close: () => (hc.close(), machine.close()) };
    },
    async stop() {
      await browser.close().catch(() => {});
      server.stop(true);
      await sshd.stop();
    },
  };
}

/** Collects console errors, page errors and CSP violations. */
export function watch(page: Page, problems: string[]): void {
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console: ${m.text()}`);
    if (/herdr-chromeos/.test(m.text())) log(`page: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${String(e).slice(0, 300)}`));
}

/**
 * Opens the app, fills the setup screen, authorizes the device key's line the page shows (as the owner does on a
 * machine) and trusts the host key; resolves once Doriterm's UI shows `terminalName`.
 */
export async function openApp(rig: Rig, page: Page, terminalName: string, query = ""): Promise<void> {
  await watchSetup(page);
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) =>
      console.error(`CSP ${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} at ${e.sourceFile}:${e.lineNumber} sample=${e.sample}`),
    );
  });
  await page.goto(`${rig.origin}/?relay=${encodeURIComponent(rig.relayUrl)}${query}`);
  if (!(await page.evaluate(() => self.crossOriginIsolated))) throw new Error("the page is not cross-origin isolated");
  const [host, port] = rig.sshd.address.split(":");
  await page.locator('input[name="host"]').fill(host!);
  await page.locator('input[name="port"]').fill(port!);
  await page.locator('input[name="user"]').fill("tester");
  const line = (await page.locator("code.line").textContent())?.trim() ?? "";
  if (!/^ssh-ed25519 \S+ herdr-chromeos$/.test(line)) throw new Error(`the setup screen shows no device key line: ${line}`);
  await appendFile(rig.sshd.authorizedKeys, line + "\n");
  await page.getByRole("button", { name: "Connect" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor({ timeout: STEP });
  const shown = await dialog.locator("code").first().textContent();
  if (!shown?.includes(rig.sshd.fingerprint)) throw new Error(`fingerprint shown ${shown}, expected ${rig.sshd.fingerprint}`);
  await page.getByRole("button", { name: "Trust this key" }).click();
  await page.locator(".hc-setup").waitFor({ state: "detached", timeout: STEP });
  await page.getByText(terminalName, { exact: false }).first().waitFor({ timeout: STEP });
}

/** Counts, per page load, each time the setup screen asks for a machine, so a test can show it never did. */
export async function watchSetup(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Reflect.set(window, "herdrSetupAsked", 0);
    new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes)
          if (n instanceof Element && (n.matches(".hc-setup form") || (n.matches(".hc-setup") && n.querySelector("form"))))
            Reflect.set(window, "herdrSetupAsked", Number(Reflect.get(window, "herdrSetupAsked")) + 1);
    }).observe(document, { childList: true, subtree: true });
  });
}

/** How often the setup screen asked for a machine since the page loaded. */
export const setupAsked = (page: Page): Promise<number> => page.evaluate(() => Number(Reflect.get(window, "herdrSetupAsked") ?? 0));

export interface SavedCore {
  machines: Array<{ name: string; target: string }>;
  /** Version 2's pins in the core's store, kept there after they move to known_hosts. */
  pins: Record<string, { type: string; fingerprint: string }>;
  /** The app's home (app/home.ts): ~/.ssh/config and ~/.ssh/known_hosts, "" when there is none. */
  config: string;
  knownHosts: string;
  /** The database's version: 3 once the home's store is there. */
  version: number;
  key: boolean;
}

/** The known_hosts name of a testsshd address: `[127.0.0.1]:port`, as ssh writes it off port 22. */
export const knownName = (address: string): string => {
  const i = address.lastIndexOf(":");
  return `[${address.slice(0, i)}]:${address.slice(i + 1)}`;
};

/** The in-app core's saved machines, version 2's pins and the home's ssh files, read from the app's IndexedDB (app/store.ts). */
export function savedCore(page: Page): Promise<SavedCore> {
  return page.evaluate(
    () =>
      new Promise<SavedCore>((resolve, reject) => {
        const r = indexedDB.open("herdr-chromeos");
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const db = r.result;
          const get = (store: string, key: string) =>
            new Promise<unknown>((res, rej) => {
              if (!db.objectStoreNames.contains(store)) return res(undefined);
              const q = db.transaction(store).objectStore(store).get(key);
              q.onsuccess = () => res(q.result);
              q.onerror = () => rej(q.error);
            });
          void Promise.all([
            get("core", "machines"),
            get("core", "known-hosts"),
            get("keys", "device-key"),
            get("home", "/home/herdr-chromeos/.ssh/config"),
            get("home", "/home/herdr-chromeos/.ssh/known_hosts"),
          ]).then(([machines, pins, key, config, knownHosts]) => {
            const version = db.version;
            db.close();
            resolve({
              machines: (machines as SavedCore["machines"]) ?? [],
              pins: (pins as SavedCore["pins"]) ?? {},
              config: typeof config === "string" ? config : "",
              knownHosts: typeof knownHosts === "string" ? knownHosts : "",
              version,
              key: key !== undefined,
            });
          }, reject);
        };
      }),
  );
}

/**
 * Makes the page report itself hidden or visible, as a minimized window or a closed lid does, and fires
 * visibilitychange. Headless Chromium keeps every page visible, so this changes what the app sees, not how
 * Chrome throttles timers: a real hidden window costs less than measured here.
 */
export async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

/** Freezes or thaws the page as Chrome does in a suspended or long-hidden window (CDP Page.setWebLifecycleState). */
export async function setFrozen(page: Page, frozen: boolean): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setWebLifecycleState", { state: frozen ? "frozen" : "active" });
  await cdp.detach();
}

/** Main-thread time the page spent (CDP Performance metrics, cumulative), in ms. */
export async function cpuMeter(page: Page): Promise<() => Promise<{ task: number; script: number }>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  return async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const get = (n: string) => (metrics.find((m: { name: string }) => m.name === n)?.value ?? 0) * 1000;
    return { task: get("TaskDuration"), script: get("ScriptDuration") };
  };
}
