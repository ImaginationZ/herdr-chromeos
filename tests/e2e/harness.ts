// The shared rig for browser tests: testsshd (an isolated hc), one server for
// the page (dist/iwa, the test build, with the IWA's headers) and a
// same-origin relay standing in for Direct Sockets, counting what crosses it,
// and Playwright's Chromium; and the owner's steps in the app's window:
// herdr-app's Add machine, and the questions the app's SSH asks in the page.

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
  const build = JSON.parse(await Bun.file(join(dist, "app/build.json")).text().catch(() => "{}"));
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

/** The page's own address with the relay (and `query`), as the tests open it. */
export const appUrl = (rig: Rig, query = ""): string => `${rig.origin}/?relay=${encodeURIComponent(rig.relayUrl)}${query}`;

/** Loads the app and waits until its window is drawn. */
export async function load(rig: Rig, page: Page, query = ""): Promise<void> {
  await watchQuestions(page);
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) =>
      console.error(`CSP ${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} at ${e.sourceFile}:${e.lineNumber} sample=${e.sample}`),
    );
  });
  await page.goto(appUrl(rig, query));
  if (!(await page.evaluate(() => self.crossOriginIsolated))) throw new Error("the page is not cross-origin isolated");
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
}

/** herdr-app's Add machine dialog (its root block). */
export const machineAdd = (page: Page) => page.locator('[data-gk-id="machine-add"]');

/** The question cards the app's SSH shows (app/questions.ts). */
export const hostKeyCard = (page: Page) => page.locator('.hq-card[role="dialog"]');
export const refusedCard = (page: Page) => page.locator('.hq-card[role="alertdialog"]');

export interface Added {
  /** The device key's authorized_keys line, as the refused card showed it (when it was asked). */
  line?: string;
  /** Whether the host key was asked, and the fingerprint shown. */
  fingerprint?: string;
}

/**
 * Adds `f`'s machine through herdr-app's Add machine as the owner does: types
 * `tester@host:port`, trusts the host key the page shows (checking its
 * fingerprint), and, where the machine refuses the device key, appends the
 * line the page shows to the machine's authorized_keys and presses Try
 * again. Opens Add machine from the sidebar's machine menu when it is not
 * open. Resolves once the dialog shows the machine added.
 */
export async function addMachine(page: Page, f: Fixture, opts: { expectHostKey?: boolean; authorize?: boolean; seen?: (card: "host-key" | "refused") => Promise<unknown> } = {}): Promise<Added> {
  const dialog = machineAdd(page);
  if (!(await dialog.isVisible())) {
    await page.evaluate(() => (Reflect.get(window, "herdrWindow") as { openMachineAdd(): void }).openMachineAdd());
    await dialog.waitFor({ timeout: STEP });
  }
  const [host, port] = f.address.split(":");
  const typed = `tester@${host}:${port}`;
  const rows = dialog.locator('[data-gk-id="ma-added"] [data-gk-id^="ma-row-"]');
  const before = await rows.count();
  await dialog.locator("input").fill(typed);
  await dialog.locator('[data-gk-id="ma-add-typed"]').click();
  const out: Added = {};
  const end = Date.now() + 2 * STEP;
  for (;;) {
    if (Date.now() > end) throw new Error(`Add machine did not add ${typed}`);
    if (await hostKeyCard(page).isVisible()) {
      const shown = (await hostKeyCard(page).locator("code").first().textContent()) ?? "";
      if (!shown.includes(f.fingerprint)) throw new Error(`fingerprint shown ${shown}, expected ${f.fingerprint}`);
      out.fingerprint = f.fingerprint;
      await opts.seen?.("host-key");
      await hostKeyCard(page).getByRole("button", { name: "Trust this key" }).click();
      continue;
    }
    if (await refusedCard(page).isVisible()) {
      const line = (await refusedCard(page).locator("code.line").textContent())?.trim() ?? "";
      if (!/^ssh-ed25519 \S+ herdr-chromeos$/.test(line)) throw new Error(`the refused card shows no device key line: ${line}`);
      out.line = line;
      await opts.seen?.("refused");
      if (opts.authorize === false) return out;
      await appendFile(f.authorizedKeys, line + "\n");
      await refusedCard(page).getByRole("button", { name: "Try again" }).click();
      continue;
    }
    // The mod's added list (its own `hc machine ls`) has one more row.
    if ((await rows.count()) > before) break;
    await page.waitForTimeout(150);
  }
  if (opts.expectHostKey === true && !out.fingerprint) throw new Error("the host key was not asked");
  return out;
}

/** Closes Add machine with its Esc. */
export async function closeMachineAdd(page: Page): Promise<void> {
  const dialog = machineAdd(page);
  if (!(await dialog.isVisible())) return;
  await dialog.locator('[data-gk-id="ma-esc"]').click();
  await dialog.waitFor({ state: "detached", timeout: STEP });
}

/** herdr-app's welcome window (defaults/frame/welcome). */
export const welcome = (page: Page) => page.locator('[data-gk-id="welcome"]');

/** The welcome, if it opens at start (a first install): skipped with its ×. Resolves whether it was open. */
export async function skipWelcome(page: Page, wait = 3000): Promise<boolean> {
  const open = await welcome(page).waitFor({ timeout: wait }).then(() => true, () => false);
  if (!open) return false;
  await page.locator('[data-gk-id="w-close"]').click();
  await welcome(page).waitFor({ state: "detached", timeout: STEP });
  return true;
}

/**
 * The first run: the app opens herdr-app's welcome, as herdr-app does on a
 * first install; its second page's Add a machine opens Add machine, where
 * `f`'s machine is added (the host key trusted, the device key authorized
 * from the refused card); the welcome lists it, is closed, and the window
 * then shows `terminalName`.
 */
export async function openApp(rig: Rig, page: Page, terminalName: string, query = "", seen?: (card: "welcome" | "welcome-machines" | "add-machine" | "host-key" | "refused") => Promise<unknown>): Promise<Added> {
  await load(rig, page, query);
  await welcome(page).waitFor({ timeout: STEP });
  await seen?.("welcome");
  await page.locator('[data-gk-id="w-next"]').click();
  await page.locator('[data-gk-id="w-add-machine"]').waitFor({ timeout: STEP });
  await page.locator('[data-gk-id="w-add-machine"]').click();
  await machineAdd(page).waitFor({ timeout: STEP });
  await seen?.("add-machine");
  const added = await addMachine(page, rig.sshd, { expectHostKey: true, seen });
  await closeMachineAdd(page);
  // The welcome's page 2 lists the machine within its 3 s refresh.
  await welcome(page).getByText(terminalName, { exact: true }).first().waitFor({ timeout: STEP });
  await seen?.("welcome-machines");
  await page.locator('[data-gk-id="w-close"]').click();
  await welcome(page).waitFor({ state: "detached", timeout: STEP });
  await page.getByText(terminalName, { exact: false }).first().waitFor({ timeout: STEP });
  return added;
}

/** Counts, per page load, each question the app's SSH asks and each time Add machine opens, so a test can show none did. */
export async function watchQuestions(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const counts = { hostKey: 0, refused: 0, machineAdd: 0, welcome: 0 };
    let shown = false;
    let welcomed = false;
    Reflect.set(window, "herdrAsked", counts);
    new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes) {
          if (!(n instanceof Element)) continue;
          for (const e of [n, ...n.querySelectorAll(".hq-card")]) {
            if (e.matches('.hq-card[role="dialog"]')) counts.hostKey++;
            if (e.matches('.hq-card[role="alertdialog"]')) counts.refused++;
          }
        }
      // Add machine counts once each time it opens: the window draws it again on each frame.
      const open = document.querySelector("[data-gk-id='machine-add']") !== null;
      if (open && !shown) counts.machineAdd++;
      shown = open;
      const w = document.querySelector("[data-gk-id='welcome']") !== null;
      if (w && !welcomed) counts.welcome++;
      welcomed = w;
    }).observe(document, { childList: true, subtree: true });
  });
}

/** What the page asked since it loaded: host keys, refused keys, Add machine and the welcome opened. */
export const asked = (page: Page): Promise<{ hostKey: number; refused: number; machineAdd: number; welcome: number }> =>
  page.evaluate(() => Reflect.get(window, "herdrAsked") as { hostKey: number; refused: number; machineAdd: number; welcome: number });

/** The window's terminal views: address, the grid shown, size control, whether it leads. */
export function views(page: Page): Promise<Array<{ address: string; cols: number; rows: number; sizeControl: boolean; leads: boolean | null; shown: boolean }>> {
  return page.evaluate(() => {
    const ws = (Reflect.get(window, "herdrWindow") as { ws: { terminals: Map<string, { address: string; wt: { cols: number; rows: number } | null; sizeControl: boolean; leads: boolean | null; element: HTMLElement }> } }).ws;
    return [...ws.terminals.values()].map((t) => ({
      address: t.address,
      cols: t.wt?.cols ?? 0,
      rows: t.wt?.rows ?? 0,
      sizeControl: t.sizeControl,
      leads: t.leads,
      shown: t.element.isConnected && t.element.getBoundingClientRect().width > 0,
    }));
  });
}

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

type Win = { app: { value(k: string): any }; ws: { terminals: Map<string, { rows(from: number, count: number): any }> } };

/** The window's spaces (herdr's `spaces` value). */
export const spaces = (page: Page): Promise<Array<{ id: string; machine: string | null; active: boolean }>> =>
  page.evaluate(() => (Reflect.get(window, "herdrWindow") as Win).app.value("spaces") ?? []);

/** Waits for a shown terminal view on `machine` other than those in `except`; resolves its address. */
async function shownOn(page: Page, machine: string, except: Set<string>, end: number): Promise<string> {
  for (;;) {
    const v = (await views(page)).find((x) => x.address.startsWith(`${machine}/`) && x.shown && !except.has(x.address));
    if (v) return v.address;
    if (Date.now() > end) throw new Error(`no terminal shown on ${machine}`);
    await page.waitForTimeout(200);
  }
}

/**
 * Shows a space on `machine`: the one there, or a new one from its sidebar
 * group's New space there (the sidebar lists a machine added meanwhile on its
 * next `machine ls`, at most 15 s later, as in herdr-app). Resolves the
 * address of its shown terminal.
 */
export async function spaceOn(page: Page, machine: string): Promise<string> {
  const end = Date.now() + 2 * STEP;
  for (;;) {
    const s = (await spaces(page)).find((x) => x.machine === machine);
    if (s?.active) break;
    if (s) await page.locator(`[data-gk-id="space-${s.id}"]`).first().click().catch(() => {});
    else {
      const neu = page.locator(`[data-gk-id="machine-new-${machine}"]`);
      if (await neu.isVisible()) await neu.click().catch(() => {});
    }
    if (Date.now() > end) throw new Error(`no space on ${machine}`);
    await page.waitForTimeout(300);
  }
  return shownOn(page, machine, new Set(), end);
}

/** A new space on `machine`, from its sidebar group's New space there or +, shown; resolves the space's id and its terminal's address. */
export async function newSpace(page: Page, machine: string): Promise<{ id: string; address: string }> {
  const end = Date.now() + 2 * STEP;
  const before = new Set((await spaces(page)).map((s) => s.id));
  const had = new Set((await views(page)).map((v) => v.address));
  for (;;) {
    const s = (await spaces(page)).find((x) => !before.has(x.id));
    if (s?.active) return { id: s.id, address: await shownOn(page, machine, had, end) };
    if (!s) {
      const first = !(await spaces(page)).some((x) => x.machine === machine);
      const button = page.locator(`[data-gk-id="${first ? "machine-new" : "machine-add"}-${machine}"]`);
      if (await button.isVisible()) {
        await button.click().catch(() => {});
        await page.waitForTimeout(500);
      }
    }
    if (Date.now() > end) throw new Error(`no new space on ${machine}`);
    await page.waitForTimeout(200);
  }
}

/** Shows the space `id` from its sidebar row; resolves its shown terminal's address. */
export async function showSpace(page: Page, id: string): Promise<string> {
  const end = Date.now() + STEP;
  while (!(await spaces(page)).find((x) => x.id === id)?.active) {
    await page.locator(`[data-gk-id="space-${id}"]`).first().click().catch(() => {});
    if (Date.now() > end) throw new Error(`space ${id} not shown`);
    await page.waitForTimeout(200);
  }
  for (;;) {
    const v = (await views(page)).find((x) => x.shown);
    if (v) return v.address;
    if (Date.now() > end) throw new Error(`space ${id} shows no terminal`);
    await page.waitForTimeout(200);
  }
}

/** Focuses the terminal view `address` and types `text` there. */
export async function typeIn(page: Page, address: string, text: string): Promise<void> {
  await page.locator(`[data-terminal="${address}"]`).click();
  await page.keyboard.type(text);
}

/** The terminal view's last 128 rows, as text. */
export const screenOf = (page: Page, address: string): Promise<string> =>
  page.evaluate((a) => {
    const t = (Reflect.get(window, "herdrWindow") as Win).ws.terminals.get(a);
    const total = t?.rows(0, 0)?.total ?? 0;
    const r = t?.rows(Math.max(0, total - 128), 128);
    return r ? r.rows.map((row: any) => row.cells.map((c: any) => c.text || " ").join("").trimEnd()).join("\n") : "";
  }, address);

/** Waits until the terminal view `address` shows `text`. */
export async function screenShows(page: Page, address: string, text: string, timeout = STEP): Promise<void> {
  const end = Date.now() + timeout;
  while (!(await screenOf(page, address)).includes(text)) {
    if (Date.now() > end) throw new Error(`${text} did not show in ${address}`);
    await page.waitForTimeout(150);
  }
}
