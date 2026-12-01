// The whole app in a browser, end to end, under the IWA's policy:
//   Playwright's Chromium → dist/iwa (test build) served with the IWA CSP →
//   app/boot.ts → WebAssembly SSH → a WebSocket bridge standing in for Direct
//   Sockets → testsshd → an isolated `hc connect` → Doriterm's UI.
//
//   bun run build:iwa:test && bun tests/e2e/iwa.ts [--headed] [--shot <png>]
//
// Exits 1 on a failed step or any CSP or Trusted Types violation.

import { readFile } from "node:fs/promises";
import { connect as tcp } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright";
import { IWA_CSP, LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { SshByteLink } from "../../src/ssh/ssh-link.ts";
import { loadWasm, machineFor, root, startTestSshd, within } from "../support.ts";

const argv = process.argv.slice(2);
const shot = argv.includes("--shot") ? argv[argv.indexOf("--shot") + 1] : undefined;
const STEP = 20_000;
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${s}`);

// One server for the page and the bridge, so the bridge is same-origin and
// the IWA policy's connect-src 'self' covers it: one WebSocket per TCP
// connection, to loopback only. The page's files carry the IWA headers.
const dist = join(root, "dist/iwa");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".png": "image/png", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".ico": "image/x-icon", ".txt": "text/plain", ".mjs": "text/javascript",
};
const bridge = Bun.serve<{ to: string; sock?: ReturnType<typeof tcp>; queue: Uint8Array[] }>({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/__bridge") {
      const to = url.searchParams.get("to") ?? "";
      if (!/^127\.0\.0\.1:\d+$/.test(to)) return new Response("loopback only", { status: 403 });
      const asked = req.headers.get("sec-websocket-protocol") ?? "";
      if (!asked.split(",").map((p) => p.trim()).includes("herdr-relay.v1")) return new Response("subprotocol", { status: 400 });
      return server.upgrade(req, { data: { to, queue: [] }, headers: { "Sec-WebSocket-Protocol": "herdr-relay.v1" } }) ? undefined : new Response("upgrade", { status: 400 });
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
      const [host, port] = ws.data.to.split(":");
      const sock = tcp({ host, port: Number(port) });
      ws.data.sock = sock;
      sock.on("connect", () => {
        for (const b of ws.data.queue) sock.write(b);
        ws.data.queue = [];
      });
      sock.on("data", (b) => ws.sendBinary(b));
      sock.on("close", () => ws.close(1000));
      sock.on("error", () => ws.close(1011));
    },
    message(ws, msg) {
      const bytes = typeof msg === "string" ? new TextEncoder().encode(msg) : new Uint8Array(msg);
      if (ws.data.sock?.readyState === "open") ws.data.sock.write(bytes);
      else ws.data.queue.push(bytes);
    },
    close(ws) {
      ws.data.sock?.end();
    },
  },
});

const sshd = await startTestSshd();
const origin = `http://127.0.0.1:${bridge.port}`;
const browser = await chromium.launch({ headless: !argv.includes("--headed"), args: LAUNCH_ARGS });
const problems: string[] = [];
let failed = false;

try {
  // A terminal waiting on the target before the app opens, printing a marker.
  await loadWasm();
  const { machine } = await machineFor(sshd);
  const hc = await within(HcConnection.open(await SshByteLink.open(machine)), STEP, "fixture hello");
  const marker = `herdr-e2e-${Math.random().toString(36).slice(2, 8)}`;
  const term = await hc.call("terminal.run", { argv: ["/bin/sh", "-c", `printf '%s\\n' ${marker}; exec sleep 600`], name: "e2e" }, { timeoutMs: STEP });
  log(`fixture: terminal ${term.address} on core ${hc.hello.core.name}`);

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("console", (m) => {
    const t = m.text();
    if (m.type() === "error") problems.push(`console: ${t}`);
    if (/herdr-chromeos/.test(t)) log(`page: ${t}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${String(e).slice(0, 300)}`));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) =>
      console.error(`CSP ${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} at ${e.sourceFile}:${e.lineNumber} sample=${e.sample}`),
    );
  });
  await page.goto(`${origin}/?relay=${encodeURIComponent(`ws://127.0.0.1:${bridge.port}/__bridge`)}`);
  if (!(await page.evaluate(() => self.crossOriginIsolated))) throw new Error("the page is not cross-origin isolated");

  const [host, port] = sshd.address.split(":");
  await page.locator('input[name="host"]').fill(host!);
  await page.locator('input[name="port"]').fill(port!);
  await page.locator('input[name="user"]').fill("tester");
  await page.locator('textarea[name="key"]').fill(new TextDecoder().decode(sshd.key));
  await page.getByRole("button", { name: "Connect" }).click();
  log("setup submitted");

  const dialog = page.getByRole("dialog");
  await dialog.waitFor({ timeout: STEP });
  const shown = await dialog.locator("code").first().textContent();
  if (!shown?.includes(sshd.fingerprint)) throw new Error(`fingerprint shown ${shown}, expected ${sshd.fingerprint}`);
  log(`host key shown: ${shown}`);
  await page.getByRole("button", { name: "Trust this key" }).click();

  await page.locator(".hc-setup").waitFor({ state: "detached", timeout: STEP });
  log("setup closed: Doriterm's UI starting");
  // Doriterm lists the core's terminals: the fixture's name appears once connected.
  await page.getByText("e2e", { exact: false }).first().waitFor({ timeout: STEP });
  log("Doriterm shows the target's terminal");
  await page.getByText("e2e", { exact: false }).first().click().catch(() => {});
  await page.getByText(marker).first().waitFor({ timeout: STEP }).then(
    () => log("terminal output drawn"),
    () => problems.push(`the terminal's output (${marker}) was not drawn`),
  );
  await page.waitForTimeout(1500);
  if (shot) await page.screenshot({ path: shot });
  const pinned = await page.evaluate(() => localStorage.getItem("herdr-chromeos.known-hosts"));
  if (!pinned?.includes(sshd.fingerprint)) problems.push("the host key was not pinned");

  await hc.call("terminal.kill", { terminal: term.address }, { timeoutMs: STEP }).catch(() => {});
  hc.close();
  machine.close();
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  const page = browser.contexts()[0]?.pages()[0];
  if (page) {
    const state = await page
      .evaluate(() => {
        const b = document.querySelector(".hc-setup button");
        const r = b?.getBoundingClientRect();
        const cs = b ? getComputedStyle(b) : undefined;
        const setup = document.querySelector(".hc-setup");
        const scs = setup ? getComputedStyle(setup) : undefined;
        return { button: r && { x: r.x, y: r.y, w: r.width, h: r.height }, vis: cs?.visibility, disp: cs?.display, op: cs?.opacity,
          setup: scs && { disp: scs.display, vis: scs.visibility, pos: scs.position, z: scs.zIndex }, bodyKids: [...document.body.children].map((c) => c.tagName + "." + c.className).slice(0, 8),
          html: getComputedStyle(document.documentElement).visibility, bodyVis: getComputedStyle(document.body).visibility, bodyDisp: getComputedStyle(document.body).display };
      })
      .catch((e) => String(e));
    console.error("page state:", JSON.stringify(state));
    if (shot) await page.screenshot({ path: shot }).catch((e) => console.error("screenshot:", String(e)));
  }
} finally {
  await browser.close();
  bridge.stop(true);
  await sshd.stop();
}
for (const p of problems) console.log(`problem: ${p.slice(0, 400)}`);
console.log(failed || problems.length ? `e2e: FAIL (${problems.length} problems)` : "e2e: PASS");
process.exit(failed || problems.length ? 1 : 0);
