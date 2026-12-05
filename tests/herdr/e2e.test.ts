// The herdr module end to end in Chromium, under the IWA's content security
// policy: the in-app core with two testsshd machines, and two screens (two
// browser contexts, each its own page, WebSocket to the core, HcConnection and
// src/herdr/herdr.ts). Each screen runs herdr-app's own sheet-tabs, sheet-side
// and confirm mods, unchanged, on the real spaces and tabs. A command on one
// screen changes the machine's herdr-app document; the other screen shows it.
//
//   bun test tests/herdr/e2e.test.ts

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { IWA_CSP, LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { memoryStorage, startCore, type ByteLink, type InAppCore } from "../../src/core/index.ts";
import { coreOver, type Core } from "../../src/herdr/core.ts";
import { hc } from "../../src/herdr/hc-cli.ts";
import { within } from "../support.ts";
import { startMachines, type Machines } from "../core/machines-ssh.ts";
import { buildE2e } from "./build.ts";

const STEP = 20_000;
const SHOTS = process.env.SPIKE_SHOTS ?? join(import.meta.dir, "../../dist/herdr-e2e-shots");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ttf": "font/ttf",
};

let ms: Machines;
let core: InAppCore;
let node: Core;
let nodeConn: HcConnection;
let server: ReturnType<typeof Bun.serve>;
let browser: Browser;
const pages: Page[] = [];
const problems: string[] = [];

/** Serves the built page with the IWA's headers, and bridges /core's WebSocket to core.serve. */
function serve(dir: string) {
  type Data = { data: Set<(b: Uint8Array) => void>; close: Set<(e: Error | undefined) => void> };
  return Bun.serve<Data, never>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/core") {
        return srv.upgrade(req, { data: { data: new Set(), close: new Set() } }) ? undefined : new Response("no upgrade", { status: 400 });
      }
      let path = normalize(join(dir, decodeURIComponent(url.pathname)));
      if (!path.startsWith(dir)) return new Response(null, { status: 403 });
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
}

async function screen(width = 1280, height = 720): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const n = pages.length;
  await page.exposeFunction("__violation", (s: string) => problems.push(`screen ${n} csp: ${s}`));
  await page.addInitScript(() =>
    addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
  page.on("pageerror", (e) => problems.push(`screen ${n}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && problems.push(`screen ${n} console: ${m.text()}`));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  await page.evaluate(() => document.fonts.ready);
  pages.push(page);
  return page;
}

const e2e = (page: Page, f: string) => page.evaluate(`(async () => { const s = window.__e2e; return ${f}; })()`) as Promise<any>;
const tabIds = (page: Page) =>
  page.locator('[data-gk-id^="tab-m"]').evaluateAll((ns) => ns.map((n) => (n as HTMLElement).dataset.gkId!.slice(4)).filter((id) => !id.startsWith("slot-")));
async function until<T>(probe: () => Promise<T | undefined | false | null>, what: string, ms = STEP): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false && v !== null) return v as T;
    if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const documentOf = async (machine: string) => (await node.call("doc.get", { name: "herdr-app", on: machine })).value;

beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  const dir = await buildE2e();
  ms = await startMachines();
  core = await startCore({ storage: memoryStorage(), openLink: ms.openLink, name: "Test Chromebook", log: () => {} });
  nodeConn = await within(HcConnection.open(core.connect()), STEP, "hello");
  node = coreOver(nodeConn);
  server = serve(dir);
  browser = await chromium.launch({ args: LAUNCH_ARGS });
}, 90_000);
afterAll(async () => {
  await browser?.close();
  server?.stop(true);
  nodeConn?.close();
  await core?.stop();
  await ms?.stop();
});

describe("two screens with herdr-app's mods over the in-app core", () => {
  let a: Page;
  let b: Page;
  let space = "";
  let first = "";

  test("hc machine add from the module: both machines show in sheet-side's machines menu", async () => {
    a = await screen();
    for (const [f, name] of [[ms.fixtures[0], "m1"], [ms.fixtures[1], "m2"]] as const) {
      const r = await e2e(a, `s.herdr.hc(["machine", "add", ${JSON.stringify(f.address)}, "--name", "${name}", "--json"])`);
      expect(r.code).toBe(0);
    }
    await until(async () => JSON.stringify(await e2e(a, "s.herdr.machines()")) === JSON.stringify([{ name: "m1", layout: "ready" }, { name: "m2", layout: "ready" }]), "both ready");
    // Deviation 1: no space shown and two machines, so a person's space.new asks which.
    await e2e(a, `s.herdr.run("space.new", {})`);
    const ask = await until(async () => (await e2e(a, "s.opened")).find(([, spec]: any) => spec.props?.menu === "machines"), "the machines popup");
    expect(ask[1]).toEqual({ mod: "sheet-side", kind: "popup", width: 220, height: 320, props: { menu: "machines" } });
    const menu = a.locator(`[data-overlay="${ask[0]}"]`);
    await until(async () => (await menu.innerText()).includes("m2"), "the menu lists m2");
    expect(await menu.innerText()).toContain("m1");
    await e2e(a, `s.herdr.closeOverlay(${JSON.stringify(ask[0])})`);
    expect(await e2e(a, "s.overlays()")).toEqual([]);
  }, 60_000);

  test("space.new on m1 renders in sheet-tabs and sheet-side, and writes m1's document", async () => {
    await e2e(a, `s.herdr.run("space.new", { machine: "m1", name: "work" })`);
    const tabs = await until(async () => { const t = await tabIds(a); return t.length ? t : null; }, "a tab in sheet-tabs");
    expect(tabs).toHaveLength(1);
    first = tabs[0]!;
    expect(first).toMatch(/^m1\/tb[0-9a-f]+$/);
    const spaces = await e2e(a, "s.herdr.spaces()");
    expect(spaces.map((s: any) => [s.name, s.machine, s.active])).toEqual([["work", "m1", true]]);
    space = spaces[0].id;
    await until(async () => (await a.locator('[data-block="sidebar-spaces"]').innerText()).includes("work"), "sheet-side shows the space");
    await a.screenshot({ path: join(SHOTS, "screen-a.png") });
    const doc = await until(async () => { const d = await documentOf("m1"); return d?.spaces?.length ? d : null; }, "m1's document");
    expect(doc.spaces.map((s: any) => [`m1/${s.id}`, s.name, s.tabs.map((t: any) => `m1/${t.id}`)])).toEqual([[space, "work", [first]]]);
    // The tab's terminal runs on m1.
    const panes = await e2e(a, "s.herdr.panes()");
    expect(panes[0].terminal).toMatch(/^m1\/t\d+$/);
  }, 60_000);

  test("a second screen renders the same space and tabs; a tab made there reaches the first", async () => {
    b = await screen();
    await until(async () => JSON.stringify(await tabIds(b)) === JSON.stringify([first]), "screen b's tab row");
    // A tab from screen b (what new-menu's choice runs), in its active space.
    await e2e(b, `s.herdr.run("space.select", { id: ${JSON.stringify(space)} })`);
    await e2e(b, `s.herdr.run("tab.new", {})`);
    const two = await until(async () => { const t = await tabIds(b); return t.length === 2 ? t : null; }, "screen b's two tabs");
    expect(two[0]).toBe(first);
    await until(async () => JSON.stringify(await tabIds(a)) === JSON.stringify(two), "screen a's two tabs");
    await b.screenshot({ path: join(SHOTS, "screen-b.png") });
    expect((await documentOf("m1")).spaces[0].tabs).toHaveLength(2);
    // A click on sheet-tabs selects; the selection is this screen's (view.json), not the document's.
    await a.locator(`[data-gk-id="tab-${two[1]}"]`).click();
    await until(async () => (await e2e(a, "s.herdr.spaces()"))[0].tabs.find((t: any) => t.active)?.id === two[1], "screen a selects tab 2");
    await a.locator(`[data-gk-id="tab-${first}"]`).click();
    await until(async () => (await e2e(a, "s.herdr.spaces()"))[0].tabs.find((t: any) => t.active)?.id === first, "screen a selects tab 1");
  }, 60_000);

  test("sheet-tabs' × closes a tab; on the last one confirm asks, and Confirm ends the space on both screens", async () => {
    const [, second] = await tabIds(b);
    await b.locator(`[data-gk-id="tab-${second}"]`).click();
    await until(async () => (await b.locator(`[data-gk-id="close-${second}"]`).count()) === 1, "× on the active tab");
    await b.locator(`[data-gk-id="close-${second}"]`).click();
    await until(async () => JSON.stringify(await tabIds(a)) === JSON.stringify([first]), "screen a loses tab 2");
    await until(async () => (await b.locator(`[data-gk-id="close-${first}"]`).count()) === 1, "× on the last tab");
    await b.locator(`[data-gk-id="close-${first}"]`).click();
    await b.waitForSelector('[data-gk-id="confirm"]', { timeout: STEP });
    const dialog = b.locator('[data-gk-id="confirm"]');
    expect(await dialog.innerText()).toContain("Close space?");
    expect(await dialog.innerText()).toContain("work — 1 tabs, 1 terminals");
    await b.screenshot({ path: join(SHOTS, "confirm.png") });
    await b.locator('[data-gk-id="yes"]').click();
    await until(async () => (await e2e(b, "s.overlays()")).length === 0, "the dialog closes");
    await until(async () => (await tabIds(a)).length === 0 && (await e2e(a, "s.herdr.spaces()")).length === 0, "screen a loses the space");
    expect((await documentOf("m1")).spaces).toEqual([]);
  }, 60_000);

  test("no page errors, CSP violations or mod errors", async () => {
    for (const p of pages) {
      expect(await e2e(p, "s.errors()")).toEqual([]);
      expect(await e2e(p, "s.missing()")).toEqual([]);
    }
    expect(problems).toEqual([]);
  });
});

test("hc() from node agrees with the screens", async () => {
  const ls = JSON.parse((await hc(node, ["machine", "ls", "--json"])).stdout);
  expect(ls.machines.map((m: any) => m.name)).toEqual(["m1", "m2"]);
});
