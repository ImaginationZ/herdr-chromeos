// The shared rig for browser tests: testsshd (an isolated hc), one server for
// the page (dist/iwa, the test build, with the IWA's headers) and a
// same-origin relay standing in for Direct Sockets, counting what crosses it,
// and Playwright's Chromium; and the owner's steps in the app's window:
// herdr-app's Add machine, and `hc machine add` typed in This computer's
// terminal where Add machine says to (a host key, a refused device key).

import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { connect as tcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { IWA_CSP, LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { SshByteLink } from "../../src/ssh/ssh-link.ts";
import { loadWasm, machineFor, root, startTestSshd, within, type Fixture } from "../support.ts";

export const STEP = 20_000;
export const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${s}`);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".gz": "application/gzip", ".png": "image/png", ".svg": "image/svg+xml",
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
  /** `&udp=1`: datagrams to `to`, a message each (src/carrier/websocket-relay.ts openUdpRelay). */
  udp?: boolean;
  dgram?: { send(data: Uint8Array): boolean; close(): void };
  /**
   * `&udp=bind`: a socket bound on loopback at `to`'s port (0: any), to and from loopback endpoints, each
   * message the peer's address and port first (websocket-relay.ts bindUdpRelay).
   */
  bind?: boolean;
  bound?: { send(data: Uint8Array, port: number, address: string): boolean; close(): void };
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
  /**
   * While on, new sockets fail to open (no network yet, as just after a wake); open ones are untouched. With
   * `hang`, an opening gets no answer at all until it is off (a connect into a VPN not up yet), and then fails.
   */
  offline(on: boolean, hang?: boolean): void;
  /** A connection of the test's own to the same isolated core (or to another testsshd's). */
  fixture(f?: Fixture): Promise<{ hc: HcConnection; close(): void }>;
  stop(): Promise<void>;
}

export async function startRig(opts: { headed?: boolean; args?: string[]; connectSrc?: string } = {}): Promise<Rig> {
  const dist = join(root, "dist/iwa");
  const build = JSON.parse(await Bun.file(join(dist, "app/build.json")).text().catch(() => "{}"));
  if (!String(build.carriers ?? "").includes("websocket-relay"))
    throw new Error("dist/iwa is not a test build: run `node scripts/build-iwa.mjs --test` first");
  const traffic: Traffic = { up: 0, down: 0, messagesUp: 0, messagesDown: 0, sockets: 0, open: 0 };
  const sockets = new Set<{ data: Socket; close(code?: number): void }>();
  let offline: boolean | "hang" = false;
  const hung: Array<() => void> = [];
  const server = Bun.serve<Socket>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/__bridge") {
        if (offline === "hang") {
          // No answer until the network is back; by then the connect has long timed out: it fails.
          await new Promise<void>((r) => hung.push(r));
          return new Response("offline", { status: 503 });
        }
        if (offline) return new Response("offline", { status: 503 });
        // sshd.test: loopback by a name, for OpenSSH in the in-app Linux, whose own 127.0.0.1 is its own.
        const to = (url.searchParams.get("to") ?? "").replace(/^sshd\.test:/, "127.0.0.1:");
        if (!/^127\.0\.0\.1:\d+$/.test(to)) return new Response("loopback only", { status: 403 });
        const asked = req.headers.get("sec-websocket-protocol") ?? "";
        if (!asked.split(",").map((p) => p.trim()).includes("herdr-relay.v1")) return new Response("subprotocol", { status: 400 });
        const udp = url.searchParams.get("udp") === "1";
        const bind = url.searchParams.get("udp") === "bind";
        return srv.upgrade(req, { data: { to, queue: [], stalled: false, udp, bind }, headers: { "Sec-WebSocket-Protocol": "herdr-relay.v1" } })
          ? undefined
          : new Response("upgrade", { status: 400 });
      }
      let file = Bun.file(join(dist, url.pathname));
      if (url.pathname.endsWith("/") || !(await file.exists())) file = Bun.file(join(dist, "index.html"));
      const ext = file.name?.slice(file.name.lastIndexOf(".")) ?? "";
      return new Response(file, {
        headers: {
          "Content-Type": TYPES[ext] ?? "application/octet-stream",
          // connectSrc: more sources a test's own servers need (tests/e2e/tailnet.ts).
          "Content-Security-Policy": opts.connectSrc ? IWA_CSP.replace("connect-src 'self'", `connect-src 'self' ${opts.connectSrc}`) : IWA_CSP,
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
        if (ws.data.bind) {
          void Bun.udpSocket({
            hostname: "127.0.0.1",
            port: Number(port),
            socket: {
              data(_s, buf, fromPort, fromAddress) {
                if (ws.data.dead || ws.data.stalled || !/^\d+\.\d+\.\d+\.\d+$/.test(fromAddress)) return;
                const m = new Uint8Array(6 + buf.byteLength);
                m.set([...fromAddress.split(".").map(Number), fromPort >> 8, fromPort & 0xff]);
                m.set(new Uint8Array(buf), 6);
                traffic.down += buf.byteLength;
                traffic.messagesDown++;
                ws.sendBinary(m);
              },
            },
          }).then((d) => {
            if (!sockets.has(ws)) return d.close();
            ws.data.bound = d;
            ws.sendBinary(new Uint8Array([0, 0, 0, 0, d.port >> 8, d.port & 0xff]));
          }, () => ws.close(1011));
          return;
        }
        if (ws.data.udp) {
          void Bun.udpSocket({
            connect: { hostname: host!, port: Number(port) },
            socket: {
              data(_s, buf) {
                if (ws.data.dead || ws.data.stalled) return; // a datagram lost, as UDP loses them
                traffic.down += buf.byteLength;
                traffic.messagesDown++;
                ws.sendBinary(new Uint8Array(buf));
              },
            },
          }).then((d) => {
            if (!sockets.has(ws)) return d.close(); // closed meanwhile
            ws.data.dgram = d;
            for (const b of ws.data.queue) d.send(b);
            ws.data.queue = [];
          }, () => ws.close(1011));
          return;
        }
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
        if (ws.data.bind) {
          // Loopback only, as the relay's other sockets: anything else is lost.
          if (ws.data.stalled || !ws.data.bound || bytes.byteLength < 6 || bytes[0] !== 127) return;
          traffic.up += bytes.byteLength - 6;
          traffic.messagesUp++;
          ws.data.bound.send(bytes.subarray(6), (bytes[4]! << 8) | bytes[5]!, `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`);
          return;
        }
        if (ws.data.udp) {
          if (ws.data.stalled) return;
          traffic.up += bytes.byteLength;
          traffic.messagesUp++;
          if (ws.data.dgram) ws.data.dgram.send(bytes);
          else ws.data.queue.push(bytes);
          return;
        }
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
        ws.data.dgram?.close();
        ws.data.bound?.close();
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
    offline(on, hang = false) {
      offline = on ? (hang ? "hang" : true) : false;
      if (!on) for (const r of hung.splice(0)) r();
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

/**
 * The rig's build (dist/iwa) installed as an IWA, in a profile of its own:
 * signed into a web bundle with a key made for this run, as a release is,
 * and installed from that file. Chrome serves isolated-app://<id>/ from the
 * bundle and gives it what an installed app has, Direct Sockets (TCPSocket,
 * TCPServerSocket) included, which a plain page never gets. Not Chrome's
 * install from a URL (a dev-mode proxy to the rig's server): there a worker
 * started after the first never runs, so the in-app Linux's own workers
 * never start. Resolves the context and the app's origin.
 */
export async function installIwa(_rig: Rig, args: string[] = LAUNCH_ARGS): Promise<{ ctx: BrowserContext; origin: string; close(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "herdr-iwa-"));
  const signed = await mkdtemp(join(tmpdir(), "herdr-iwa-bundle-"));
  const bundle = join(signed, "app.swbn");
  const made = Bun.spawnSync(["node", join(root, "scripts/bundle.mjs"), join(root, "dist/iwa"), "--key", join(signed, "key.pem"), "--out", bundle], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0) throw new Error(`could not sign dist/iwa: ${made.stderr.toString()}`);
  const ctx = await chromium.launchPersistentContext(dir, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1100, height: 760 },
    args: [...args, "--enable-features=IsolatedWebApps,IsolatedWebAppDevMode,DirectSockets", `--install-isolated-web-app-from-file=${bundle}`],
  });
  // The install's app ID is in the profile's preferences once Chrome writes them.
  let origin = "";
  for (const end = Date.now() + 3 * STEP; !origin; await Bun.sleep(300)) {
    const prefs = await readFile(join(dir, "Default/Preferences"), "utf8").catch(() => "");
    origin = /isolated-app:\/\/[a-z0-9]+/.exec(prefs)?.[0] ?? "";
    if (!origin && Date.now() > end) {
      await ctx.close();
      await rm(signed, { recursive: true, force: true });
      throw new Error("Chrome did not install dist/iwa as an IWA");
    }
  }
  // A TCPSocket to loopback or the local network needs Chrome's local network access: where Chrome asks the
  // owner once, a test grants it (to every origin: Chrome takes no isolated-app: origin here).
  await ctx.grantPermissions(["local-network-access"]);
  return {
    ctx,
    origin,
    async close() {
      await ctx.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
      await rm(signed, { recursive: true, force: true });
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
  await loadAt(page, appUrl(rig, query));
}

/** Loads the app from `url` (the rig's page, or an installed IWA's: installIwa) and waits until its window is drawn. */
export async function loadAt(page: Page, url: string): Promise<void> {
  await watchQuestions(page);
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) =>
      console.error(`CSP ${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} at ${e.sourceFile}:${e.lineNumber} sample=${e.sample}`),
    );
  });
  await page.goto(url);
  if (!(await page.evaluate(() => self.crossOriginIsolated))) throw new Error("the page is not cross-origin isolated");
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
}

/** herdr-app's Add machine dialog (its root block). */
export const machineAdd = (page: Page) => page.locator('[data-gk-id="machine-add"]');

/** The question cards 0.4.0's SSH showed in the page; none shows now (app/questions.ts keeps only the relay form). */
export const hostKeyCard = (page: Page) => page.locator('.hq-card[role="dialog"]');
export const refusedCard = (page: Page) => page.locator('.hq-card[role="alertdialog"]');

export interface Added {
  /** The device key's authorized_keys line, as the terminal showed it where the machine refused it. */
  line?: string;
  /** Whether the host key was asked (in the terminal), and the fingerprint shown. */
  fingerprint?: string;
  /** Add machine said to run `hc machine add` in a terminal, its message. */
  message?: string;
}

/** The message herdr-app's Add machine shows for a machine that needs something answered (machine-add/main.js:143). */
const RUN_IN_A_TERMINAL = "Run `hc machine add";

/**
 * Shows a space on This computer (the one there; else its sidebar group's
 * New space there or, with no group shown, the Spaces heading's + with no
 * space shown, which herdr-app puts on this computer), and resolves its shown
 * terminal's address (`tN`).
 */
export async function spaceHere(page: Page): Promise<string> {
  const end = Date.now() + 2 * STEP;
  for (;;) {
    const s = (await spaces(page)).find((x) => x.machine === null);
    if (s?.active) break;
    if (s) await page.locator(`[data-gk-id="space-${s.id}"]`).first().click().catch(() => {});
    else {
      const neu = page.locator('[data-gk-id="machine-new-local"]');
      if (await neu.isVisible()) await neu.click().catch(() => {});
      else if (!(await spaces(page)).some((x) => x.active)) await page.locator('[data-gk-id="sheet-new-space"]').click().catch(() => {});
    }
    if (Date.now() > end) throw new Error("no space on this computer");
    await page.waitForTimeout(300);
  }
  for (;;) {
    const v = (await views(page)).find((x) => !x.address.includes("/") && x.shown);
    if (v) return v.address;
    if (Date.now() > end) throw new Error("no terminal shown on this computer");
    await page.waitForTimeout(200);
  }
}

/** Waits until the terminal shows, after the last `since`, a match of one of `patterns`; resolves its index and that text. */
async function screenAny(page: Page, address: string, patterns: RegExp[], since: string, timeout = 2 * STEP): Promise<[number, string]> {
  const end = Date.now() + timeout;
  for (;;) {
    const all = await screenOf(page, address);
    const at = all.lastIndexOf(since);
    const tail = at >= 0 ? all.slice(at + since.length) : "";
    const hit = patterns.findIndex((p) => p.test(tail));
    if (hit >= 0) return [hit, tail];
    if (Date.now() > end) throw new Error(`none of ${patterns.join(" ")} showed in ${address} after ${since}:\n${tail || all}`);
    await page.waitForTimeout(150);
  }
}

const QUESTION = /\(yes\/no\/\[fingerprint\]\)\?/;
const ADDED = /^added \S+: /m;
const DENIED = /Permission denied/;
const FAILED = /^error: /m;

/**
 * `hc machine add tester@host:port` in This computer's terminal, as the
 * owner runs it where Add machine says to: answers yes to the host key (its
 * fingerprint checked), and where the machine refuses the device key, appends
 * the line the terminal shows to the machine's authorized_keys and runs it
 * again (unless `authorize` is false). Resolves once hc says it added it.
 */
export async function addInTerminal(page: Page, f: Fixture, opts: { expectHostKey?: boolean; authorize?: boolean; seen?: (card: "host-key" | "refused") => Promise<unknown> } = {}): Promise<Added> {
  const address = await spaceHere(page);
  const [host, port] = f.address.split(":");
  const command = `hc machine add tester@${host}:${port}`;
  const out: Added = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    // A comment after the command marks where this run's output starts.
    const since = `${command} #${Math.random().toString(36).slice(2, 8)}`;
    await typeIn(page, address, `${since}\n`);
    let [hit, tail] = await screenAny(page, address, [QUESTION, ADDED, DENIED, FAILED], since);
    if (hit === 0) {
      // A long line wraps at the terminal's width: the rows joined give it back.
      if (!tail.split("\n").map((r) => r.trimEnd()).join("").includes(f.fingerprint)) throw new Error(`the terminal shows another fingerprint than ${f.fingerprint}:\n${tail}`);
      out.fingerprint = f.fingerprint;
      await opts.seen?.("host-key");
      await page.keyboard.type("yes\n");
      // The same run's output, the question answered: what follows it (a pattern that never matches holds its place).
      [hit, tail] = await screenAny(page, address, [/(?!)/, ADDED, DENIED, FAILED], since);
    }
    if (hit === 1) return out;
    if (hit === 2) {
      // A long line wraps at the terminal's width: the rows joined give it back.
      const joined = tail.split("\n").map((r) => r.trimEnd()).join("");
      const line = /ssh-ed25519 [A-Za-z0-9+/=]+ herdr-chromeos/.exec(joined)?.[0];
      if (!line) throw new Error(`the terminal shows no device key line:\n${tail}`);
      out.line = line;
      await opts.seen?.("refused");
      if (opts.authorize === false) return out;
      await screenAny(page, address, [FAILED], since);
      await appendFile(f.authorizedKeys, `${line}\n`);
      continue;
    }
    throw new Error(`hc machine add failed:\n${tail}`);
  }
  throw new Error(`${command} did not add the machine`);
}

/**
 * Adds `f`'s machine as the owner does: herdr-app's Add machine with
 * `tester@host:port` typed (opened from the sidebar when it is not open);
 * where it says to run `hc machine add` in a terminal (a new host key, a
 * refused device key), closes it and runs that in This computer's terminal
 * (addInTerminal). Resolves once the machine is added.
 */
export async function addMachine(page: Page, f: Fixture, opts: { expectHostKey?: boolean; authorize?: boolean; seen?: (card: "add-machine-message" | "host-key" | "refused") => Promise<unknown> } = {}): Promise<Added> {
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
  const end = Date.now() + 2 * STEP;
  for (;;) {
    if (Date.now() > end) throw new Error(`Add machine did not add ${typed}`);
    // The mod's added list (its own `hc machine ls`) has one more row.
    if ((await rows.count()) > before) {
      if (opts.expectHostKey === true) throw new Error("the host key was not asked");
      return {};
    }
    const text = await dialog.innerText().catch(() => "");
    if (text.includes(RUN_IN_A_TERMINAL)) {
      const message = text.slice(text.indexOf("Couldn't add"), text.indexOf("shows the options.") + "shows the options.".length);
      await opts.seen?.("add-machine-message");
      await closeMachineAdd(page);
      // The welcome, if Add machine was opened from it, goes too: the terminal is under it.
      if (await welcome(page).isVisible()) {
        await page.locator('[data-gk-id="w-close"]').click();
        await welcome(page).waitFor({ state: "detached", timeout: STEP });
      }
      const added = await addInTerminal(page, f, opts);
      if (opts.expectHostKey === true && !added.fingerprint) throw new Error("the host key was not asked");
      return { ...added, message };
    }
    await page.waitForTimeout(150);
  }
}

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
 * first install; its second page lists This computer and its Add a machine
 * opens Add machine, where `f`'s machine is typed. Add machine says to run
 * `hc machine add` in a terminal (a new host key): the welcome is closed and
 * that runs in This computer's terminal (the host key answered there, the
 * device key authorized from the line it shows). The window then shows
 * `terminalName`.
 */
export async function openApp(
  rig: Rig,
  page: Page,
  terminalName: string,
  query = "",
  seen?: (card: "welcome" | "welcome-machines" | "add-machine" | "add-machine-message" | "host-key" | "refused") => Promise<unknown>,
): Promise<Added> {
  await load(rig, page, query);
  await welcome(page).waitFor({ timeout: STEP });
  await seen?.("welcome");
  await page.locator('[data-gk-id="w-next"]').click();
  await page.locator('[data-gk-id="w-add-machine"]').waitFor({ timeout: STEP });
  await welcome(page).getByText("This computer", { exact: true }).first().waitFor({ timeout: STEP });
  await seen?.("welcome-machines");
  await page.locator('[data-gk-id="w-add-machine"]').click();
  await machineAdd(page).waitFor({ timeout: STEP });
  await seen?.("add-machine");
  // Once Add machine sends the owner to a terminal, it and the welcome under it close (addMachine).
  const added = await addMachine(page, rig.sshd, { expectHostKey: true, seen });
  await closeMachineAdd(page);
  if (await welcome(page).isVisible()) await page.locator('[data-gk-id="w-close"]').click();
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
  /** The core's own documents (This computer's `herdr-app` among them), by name. */
  docs: Record<string, { value: unknown; version: number }>;
  /** This computer's terminals the core keeps (app/store.ts `terminals`). */
  terminals: Array<{ address: string; state: string }>;
  identity: { id: string; name: string } | undefined;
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
          // A home file: text before 0.9, then { data, mtime } (app/store.ts).
          const text = (v: unknown) => (typeof v === "string" ? v : typeof (v as { data?: unknown })?.data === "string" ? (v as { data: string }).data : "");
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
            get("core", "docs"),
            get("core", "terminals"),
            get("core", "identity"),
          ]).then(([machines, pins, key, config, knownHosts, docs, terminals, identity]) => {
            const version = db.version;
            db.close();
            resolve({
              machines: (machines as SavedCore["machines"]) ?? [],
              pins: (pins as SavedCore["pins"]) ?? {},
              config: text(config),
              knownHosts: text(knownHosts),
              version,
              key: key !== undefined,
              docs: (docs as SavedCore["docs"]) ?? {},
              terminals: ((terminals as { terminals?: SavedCore["terminals"] } | undefined)?.terminals ?? []).map((t) => ({ address: t.address, state: t.state })),
              identity: identity as SavedCore["identity"],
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

// Settings > Network (deviation 17): the page of the network components the build has.

const networkText = (page: Page) => page.locator('[data-gk-id="st-body"]').innerText().catch(() => "");

/** Opens Settings from the sidebar's gear, then its Network page, once it has read the state. */
export async function settingsNetwork(page: Page, group: "Tailscale" | "WireGuard" | "Xray"): Promise<void> {
  await page.locator('[data-gk-id="sheet-settings"]').click();
  await page.locator('[data-gk-id="settings"]').waitFor({ timeout: STEP });
  await page.locator('[data-gk-id="st-s-network"]').click();
  await networkShows(page, group);
}

/** Waits until Settings > Network shows `text` (it reads the state again every 1.5 s). */
export async function networkShows(page: Page, text: string, timeout = STEP): Promise<void> {
  const end = Date.now() + timeout;
  while (!(await networkText(page)).includes(text)) {
    if (Date.now() > end) throw new Error(`Settings > Network did not show ${JSON.stringify(text)}:\n${(await networkText(page)).slice(-2000)}`);
    await page.waitForTimeout(150);
  }
}

/** Clicks an element of Settings by its id. */
export const clickId = (page: Page, id: string) => page.locator(`[data-gk-id="${id}"]`).first().click();

/** Closes Settings with Escape. */
export async function closeSettings(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await page.locator('[data-gk-id="settings"]').waitFor({ state: "detached", timeout: STEP });
}

/** A screenshot of the page with the element `id` scrolled into view: dist/e2e-shots/<name>.png. */
export async function shotAt(page: Page, id: string, name: string): Promise<string> {
  await page.locator(`[data-gk-id="${id}"]`).first().scrollIntoViewIfNeeded();
  const dir = join(root, "dist/e2e-shots");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${name}.png`);
  await page.screenshot({ path });
  return path;
}
