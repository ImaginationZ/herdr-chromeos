// size_control end to end in Chromium, under the IWA's content security
// policy: two screens (two browser contexts, each a pane's terminal view of
// src/workspace/terminal.ts over Doriterm's HcConnection) on one terminal,
// through the in-app core, on a scripted machine whose hc offers
// size_control. The released hc (0.1.23, the one testsshd runs) has no
// size_control yet, so tests/e2e/iwa.ts sees the fallback; this test holds
// the negotiation to what herdr-app's TerminalView does (terminal.rs `fit`,
// `attached`, `ingest`; hc.rs `attach`) against a core that leads as
// herdr-core does:
// - a fresh attach leads; a resumed one (a reattach) claims nothing;
// - typing (DATA) or a focus gained (FOCUS 1) makes that viewer lead;
// - a viewer's display facts carry the grid it would like (`size`);
// - the grid is the leader's; each change goes to every viewer as a
//   SIZE_CONTROL frame (u16 cols, u16 rows, flags bit 0: you lead).
//
//   bun test tests/workspace/size-control.test.ts

import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { IWA_CSP, LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { bundle, root } from "../../scripts/app-bundle.ts";
import type { ByteLink, InAppCore } from "../../src/core/index.ts";
import * as wire from "../../src/core/wire.ts";
import { coreWith, FakeMachine, machine, record } from "../core/support.ts";

const STEP = 15_000;
const SHOTS = join(root, "dist/size-control-shots");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".ttf": "font/ttf", ".wasm": "application/wasm",
};
const dec = new TextDecoder();

interface Viewer { channel: number; want: { cols: number; rows: number } }

/** The machine's hc, leading as herdr-core does. */
class LeadingMachine extends FakeMachine {
  viewers = new Map<number, Viewer>();
  leader: number | null = null;
  grid = { cols: 80, rows: 24 };
  resizes = 0;
  #next = 10;

  constructor() {
    super("fa4e00000000000000000000000000ff", "fake");
    this.terminals = [record("t1")];
    this.handlers.set("terminal.attach", (p) => {
      const channel = this.#next++;
      this.viewers.set(channel, { channel, want: { cols: p.cols, rows: p.rows } });
      if (p.size_control !== true) throw Object.assign(new Error("this test's machine attaches with size_control only"), { kind: "invalid_params" });
      if (p.resumed !== true || this.leader === null) this.leader = channel;
      setTimeout(() => this.announce(), 5);
      return { channel, terminal: record("t1", { cols: this.grid.cols, rows: this.grid.rows }), resize_notifications: false, automatic_input: true, size_control: true };
    });
    this.onFrame = (f) => {
      const v = this.viewers.get(f.channel);
      if (!v) return;
      if (f.kind === wire.DATA || (f.kind === wire.FOCUS && f.payload[0] === 1)) {
        if (this.leader !== v.channel) {
          this.leader = v.channel;
          this.announce();
        }
      } else if (f.kind === wire.FACTS) {
        const size = JSON.parse(dec.decode(f.payload)).size;
        if (size && Number.isInteger(size.cols) && Number.isInteger(size.rows)) {
          v.want = { cols: size.cols, rows: size.rows };
          if (this.leader === v.channel) this.announce();
        }
      } else if (f.kind === wire.RESIZE) {
        this.resizes++;
      } else if (f.kind === wire.CLOSE) {
        this.viewers.delete(f.channel);
        if (this.leader === f.channel) this.leader = null;
        this.send(f.channel, wire.CLOSE);
      }
    };
  }

  announce(): void {
    const lead = this.leader === null ? undefined : this.viewers.get(this.leader);
    if (lead) this.grid = lead.want;
    for (const v of this.viewers.values()) {
      const p = new Uint8Array(5);
      const d = new DataView(p.buffer);
      d.setUint16(0, this.grid.cols, true);
      d.setUint16(2, this.grid.rows, true);
      p[4] = v.channel === this.leader ? 1 : 0;
      this.send(v.channel, wire.SIZE_CONTROL, p);
      // The program's answer to its new size, as a shell's prompt redraws: what the screenshots show.
      const lead = v.channel === this.leader ? "this screen leads" : "following the screen that leads";
      this.send(v.channel, wire.DATA, `\x1b[H\x1b[2Jgrid ${this.grid.cols}x${this.grid.rows}: ${lead}\r\n${"#".repeat(this.grid.cols)}`);
    }
  }
}

let fake: LeadingMachine;
let core: InAppCore;
let server: ReturnType<typeof Bun.serve>;
let browser: Browser;
const problems: string[] = [];

beforeAll(async () => {
  const out = join(root, "dist/size-control-e2e");
  rmSync(out, { recursive: true, force: true });
  await bundle({ entries: [join(import.meta.dir, "page/size-control.js")], mods: [], out });
  cpSync(join(root, "app/trusted-types.js"), join(out, "trusted-types.js"));
  writeFileSync(join(out, "index.html"), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>size_control</title>
<script src="/trusted-types.js"></script>
<link rel="stylesheet" href="/terminal.css">
<style>@font-face { font-family: "JetBrains Mono"; src: url("/fonts/JetBrainsMono-Variable.ttf"); font-weight: 100 800; } body { margin: 0; background: #16181b; }</style>
<script type="module" src="/tests/workspace/page/size-control.js"></script>
</head><body></body></html>`);
  fake = new LeadingMachine();
  core = await coreWith([fake], { machines: [machine(fake.id, "fake")] });
  type Data = { data: Set<(b: Uint8Array) => void>; close: Set<(e: Error | undefined) => void> };
  server = Bun.serve<Data, never>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/core") return srv.upgrade(req, { data: { data: new Set(), close: new Set() } }) ? undefined : new Response("no upgrade", { status: 400 });
      let path = normalize(join(out, decodeURIComponent(url.pathname)));
      if (!path.startsWith(out)) return new Response(null, { status: 403 });
      try {
        if ((await stat(path)).isDirectory()) path = join(path, "index.html");
        return new Response(await readFile(path), { headers: {
          "Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
          "Content-Security-Policy": IWA_CSP,
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
        } });
      } catch {
        return new Response(null, { status: 404 });
      }
    },
    websocket: {
      open(ws) {
        const link: ByteLink = {
          send: (b) => void ws.sendBinary(b),
          onData: (l) => (ws.data.data.add(l), () => ws.data.data.delete(l)),
          onClose: (l) => (ws.data.close.add(l), () => ws.data.close.delete(l)),
          close: () => ws.close(),
        };
        core.serve(link);
      },
      message(ws, message) {
        const bytes = typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
        for (const l of ws.data.data) l(bytes);
      },
      close(ws) {
        for (const l of ws.data.close) l(undefined);
      },
    },
  });
  browser = await chromium.launch({ args: LAUNCH_ARGS });
  mkdirSync(SHOTS, { recursive: true });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
  await core?.stop();
});

async function screen(width: number, height: number): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
  await page.addInitScript(() => addEventListener("securitypolicyviolation", (e) => console.error(`CSP ${e.violatedDirective} ${e.blockedURI}`)));
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector("body[data-ready]", { state: "attached", timeout: STEP });
  return page;
}

/** What a screen's view shows: its grid, the grid it would like, whether it leads. */
const view = (page: Page) =>
  page.evaluate(() => {
    const p = (window as any).__sc.pane;
    return { sizeControl: p.sizeControl as boolean, leads: p.leads as boolean | null, grid: `${p.wt?.cols}x${p.wt?.rows}`, fit: (p.element.dataset.fit ?? "") as string };
  });

async function until<T>(probe: () => Promise<T | false | undefined>, what: string): Promise<T> {
  const end = Date.now() + STEP;
  let last: unknown;
  for (;;) {
    const v = await probe().catch((e) => ((last = e), false as const));
    if (v !== false && v !== undefined) return v;
    if (Date.now() > end) throw new Error(`${what}: not within ${STEP} ms (${String(last ?? "")})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const g = () => `${fake.grid.cols}x${fake.grid.rows}`;

test("two screens on one terminal: the one typed into sets its size, the other follows it", async () => {
  // The first screen attaches fresh, so it leads; the terminal takes the grid its box fits.
  const a = await screen(1280, 800);
  const va = await until(async () => { const v = await view(a); return v.sizeControl && v.leads === true && v.grid === g() && v; }, "the first screen leads");
  expect(va.fit).toBe(va.grid);

  // The second, smaller, attaches fresh too: it leads, and the first shows its grid without resizing anything.
  const b = await screen(760, 460);
  const vb = await until(async () => { const v = await view(b); return v.leads === true && v.grid === g() && v; }, "the second screen leads");
  expect(vb.grid).not.toBe(va.grid);
  await until(async () => { const v = await view(a); return v.leads === false && v.grid === vb.grid; }, "the first screen follows the second");
  expect((await view(a)).fit).toBe(va.fit); // it still says which grid it would like

  // Typing on the first screen claims the terminal: its grid again, on both.
  await a.locator("[data-terminal]").click();
  await a.keyboard.type("x");
  await until(async () => (await view(a)).leads === true && g() === va.fit, "typing claims the lead");
  await until(async () => { const v = await view(b); return v.leads === false && v.grid === va.fit; }, "the second screen follows the first");

  // The second screen, not leading, changes size: it says so, and nothing changes.
  await b.setViewportSize({ width: 640, height: 400 });
  const smaller = await until(async () => { const v = await view(b); return v.fit !== vb.fit && v.fit; }, "the second screen's new preference");
  await b.waitForTimeout(300);
  expect(g()).toBe(va.fit);
  expect((await view(b)).grid).toBe(va.fit);

  // Its first focus only restores the window's focus and claims nothing; typing does.
  await b.locator("[data-terminal]").click();
  await b.waitForTimeout(300);
  expect(fake.leader).not.toBe(null);
  expect((await view(a)).leads).toBe(true);
  await b.keyboard.type("y");
  await until(async () => (await view(b)).leads === true && g() === smaller, "typing on the second screen claims the lead");
  await until(async () => (await view(a)).grid === smaller, "the first screen follows");

  // A reattach (the core's connection back) is resumed: it claims nothing.
  await a.evaluate(() => (window as any).__sc.pane.reattach());
  await until(async () => (await view(a)).sizeControl, "the first screen attached again");
  await a.waitForTimeout(300);
  expect((await view(b)).leads).toBe(true);
  expect((await view(a)).leads).toBe(false);
  expect(g()).toBe(smaller);

  // Under size control no view sent a resize.
  expect(fake.resizes).toBe(0);
  // The screen that leads, and the larger one showing its grid.
  await a.screenshot({ path: join(SHOTS, "following.png") });
  await b.screenshot({ path: join(SHOTS, "leading.png") });
  expect(problems).toEqual([]);
}, 90_000);
