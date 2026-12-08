// The herdr module end to end in Chromium, under the IWA's content security
// policy: the in-app core with two testsshd machines, and two screens (two
// browser contexts, each its own page, WebSocket to the core, HcConnection and
// src/herdr/herdr.ts). Each screen draws the main layout (src/workspace) with
// herdr-app's own mods from the patched copy of its defaults, and Doriterm's
// terminal in each pane, on real spaces, tabs and shells. A command on one
// screen changes the machine's herdr-app document; the other screen shows it.
//
//   bun test tests/herdr/e2e.test.ts

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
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
import pkg from "../../package.json";

const STEP = 20_000;
const SHOTS = process.env.SPIKE_SHOTS ?? join(import.meta.dir, "../../dist/herdr-e2e-shots");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ttf": "font/ttf", ".wasm": "application/wasm",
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

async function screen(width = 1280, height = 720, query = ""): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const n = pages.length;
  await page.exposeFunction("__violation", (s: string) => problems.push(`screen ${n} csp: ${s}`));
  await page.addInitScript(() =>
    addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
  page.on("pageerror", (e) => problems.push(`screen ${n}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && problems.push(`screen ${n} console: ${m.text()}`));
  await page.goto(`http://127.0.0.1:${server.port}/${query}`);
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
const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;
const panesOf = (page: Page) => e2e(page, "s.herdr.panes()") as Promise<any[]>;
const screenText = (page: Page, t: string) => e2e(page, `s.screenText(${JSON.stringify(t)})`) as Promise<string | null>;
/** Deviation 2: This computer is listed, as herdr-app lists it (it runs terminals only). */
const thisComputer = async (page: Page) => expect(await page.evaluate(() => document.body.innerText)).toMatch(/This computer/);

beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  const dir = await buildE2e();
  ms = await startMachines();
  // This computer's terminals run a stand-in for the app's shell (go/shell; tests/shell.test.ts runs the real one).
  const spawn = (_spec: unknown, io: { output(b: Uint8Array): void }) => {
    queueMicrotask(() => io.output(new TextEncoder().encode("~ $ ")));
    return { input: (b: Uint8Array) => io.output(b), resize: () => {}, kill: () => {} };
  };
  core = await startCore({ storage: memoryStorage(), openLink: ms.openLink, name: "herdr-chromeos", log: () => {}, spawn, home: "/home/herdr-chromeos" });
  nodeConn = await within(HcConnection.open(core.connect()), STEP, "hello");
  node = coreOver(nodeConn);
  server = serve(dir);
  browser = await chromium.launch({ args: LAUNCH_ARGS });
}, 120_000);
afterAll(async () => {
  await browser?.close();
  server?.stop(true);
  nodeConn?.close();
  await core?.stop();
  await ms?.stop();
});

describe("the main layout with herdr-app's mods over the in-app core, on two screens", () => {
  let a: Page;
  let b: Page;
  let space = "";
  let first = "";
  let term = "";

  test("hc machine add from the module: both machines show in sheet-side's machines menu", async () => {
    a = await screen();
    // No space yet: the tab area says how to make one.
    await a.waitForSelector('[data-empty="no-space"]', { timeout: STEP });
    expect(await a.locator('[data-empty="no-space"]').innerText()).toContain("No space open");
    expect(await a.locator('[data-empty="no-space"]').innerText()).toContain("Ctrl ⇧ N");
    for (const [f, name] of [[ms.fixtures[0], "m1"], [ms.fixtures[1], "m2"]] as const) {
      const r = await e2e(a, `s.herdr.hc(["machine", "add", ${JSON.stringify(f.address)}, "--name", "${name}", "--json"])`);
      expect(r.code).toBe(0);
    }
    await until(
      async () => JSON.stringify(await e2e(a, "s.herdr.machines()")) === JSON.stringify([{ name: null, layout: "ready" }, { name: "m1", layout: "ready" }, { name: "m2", layout: "ready" }]),
      "both ready",
    );
    // As herdr-app: no space shown, so a person's space.new goes on this computer.
    await e2e(a, `s.herdr.run("space.new", {})`);
    await until(async () => (await e2e(a, "s.herdr.spaces()")).some((s: any) => s.machine === null), "a space on this computer");
    // The sidebar's machines menu lists This computer first.
    const menuId = await e2e(a, `s.herdr.openOverlay({ mod: "sheet-side", kind: "popup", width: 220, height: 320, props: { menu: "machines" } })`);
    const menu = a.locator(`[data-overlay="${menuId}"]`);
    await until(async () => (await menu.innerText()).includes("m2"), "the menu lists m2");
    expect(await menu.innerText()).toContain("m1");
    expect(await menu.innerText()).toContain("This computer");
    await thisComputer(a);
    // No press yet: at herdr-app's `pointer` (0, 0), kept 8 px inside.
    expect(await a.locator(`[data-overlay-body="${menuId}"]`).boundingBox()).toMatchObject({ x: 8, y: 8 });
    await e2e(a, `s.herdr.closeOverlay(${JSON.stringify(menuId)})`);
    const id = (await e2e(a, "s.herdr.spaces()")).find((s: any) => s.machine === null).id;
    await e2e(a, `s.herdr.run("space.close", { id: ${JSON.stringify(id)}, confirmed: true })`);
    await until(async () => (await e2e(a, "s.herdr.spaces()")).length === 0, "this computer's space closed");
    expect(await e2e(a, "s.overlays()")).toEqual([]);
  }, 60_000);

  test("the footer's machine button opens the machines menu at the press, risen to end 8 px above the window's bottom", async () => {
    const button = (await box(a, '[data-gk-id="sheet-machines"]'));
    const at = { x: Math.round(button.x + 30), y: Math.round(button.y + button.height / 2) };
    await a.mouse.click(at.x, at.y);
    const [id, spec] = await until(async () => (await e2e(a, "s.opened")).findLast(([, s]: any) => s.props?.menu === "machines"), "the machines menu");
    expect(spec).toEqual({ mod: "sheet-side", kind: "popup", width: 220, height: 320, props: { menu: "machines" } });
    const menu = a.locator(`[data-overlay-body="${id}"]`);
    await until(async () => (await menu.innerText()).includes("Manage machines"), "the menu's rows");
    const vp = a.viewportSize()!;
    const mb = await until(async () => { const b = (await menu.boundingBox())!; return Math.round(b.y + b.height) === vp.height - 8 ? b : null; }, "the menu ends 8 px above the bottom");
    expect(Math.round(mb.x)).toBe(at.x);
    expect(mb.y).toBeLessThan(button.y);
    await a.screenshot({ path: join(SHOTS, "machines-menu.png") });
    await a.keyboard.press("Escape");
    await until(async () => (await e2e(a, "s.overlays()")).length === 0, "escape closes the menu");
  }, 60_000);

  test("space.new on m1: the whole main layout, with a shell in its pane", async () => {
    await e2e(a, `s.herdr.run("space.new", { machine: "m1", name: "work" })`);
    const tabs = await until(async () => { const t = await tabIds(a); return t.length ? t : null; }, "a tab in sheet-tabs");
    expect(tabs).toHaveLength(1);
    first = tabs[0]!;
    expect(first).toMatch(/^m1\/tb[0-9a-f]+$/);
    const spaces = await e2e(a, "s.herdr.spaces()");
    expect(spaces.map((s: any) => [s.name, s.machine, s.active])).toEqual([["work", "m1", true]]);
    space = spaces[0].id;
    await until(async () => (await a.locator('[data-node="spaces"]').innerText()).includes("work"), "sheet-side shows the space");
    // main.json's blocks, sized as written.
    const vp = a.viewportSize()!;
    expect((await box(a, '[data-node="sidebar"]')).width).toBe(268);
    expect((await box(a, '[data-node="sidebar-top"]')).height).toBe(46);
    expect((await box(a, '[data-node="sidebar-footer"]')).height).toBe(32);
    expect(await box(a, '[data-node="tabs"]')).toMatchObject({ x: 268, y: 0, height: 46, width: vp.width - 268 });
    const sheet = await box(a, '[data-node="sheet"]');
    expect(sheet).toMatchObject({ x: 268, y: 46, width: vp.width - 268 - 8, height: vp.height - 46 - 8 });
    expect(await a.locator('[data-node="panel"]').count()).toBe(0); // hidden
    for (const [slot, mod] of [["sidebar-top", "sheet-side"], ["spaces", "sheet-side"], ["agents", "sheet-side"], ["sidebar-footer", "sheet-side"], ["tabs", "sheet-tabs"]]) {
      expect(await a.locator(`[data-slot="${slot}"][data-mod="${mod}"]`).count()).toBe(1);
    }
    // The pane: a lone pane is framed (`lone`), its header is sheet-pane, 32 px.
    const panes = await panesOf(a);
    expect(panes).toHaveLength(1);
    term = panes[0].terminal;
    expect(term).toMatch(/^m1\/t\d+$/);
    const pane = panes[0].pane;
    const head = await box(a, `[data-slot="${pane}#frame"][data-mod="sheet-pane"]`);
    expect(head.height).toBe(32);
    expect(head.y).toBe(sheet.y + 1); // inside the frame's 1 px border
    // The shell: type into the terminal and see the output.
    await a.waitForSelector(`[data-terminal="${term}"] .term-grid`, { timeout: STEP });
    await a.locator(`[data-terminal="${term}"]`).click();
    // The machine's shell is zsh with no startup files: its first-run menu comes first, and q leaves it.
    const greeting = await until(async () => { const t = await screenText(a, term); return t && /zsh-newuser-install|[%$#] *$/m.test(t) ? t : null; }, "the shell starts");
    if (greeting.includes("zsh-newuser-install")) await a.keyboard.type("q");
    await a.keyboard.type("echo herdr-$((6*7))\n");
    await until(async () => (await screenText(a, term))?.includes("herdr-42"), "the shell's answer");
    const grid = await e2e(a, `(() => { const t = s.ws.terminals.get(${JSON.stringify(term)}); return [t.wt.cols, t.wt.rows]; })()`);
    await a.keyboard.type("stty size\n");
    await until(async () => (await screenText(a, term))?.includes(`${grid[1]} ${grid[0]}`), "the pty's size is the grid's");
    await thisComputer(a);
    await a.screenshot({ path: join(SHOTS, "layout.png") });
    const doc = await until(async () => { const d = await documentOf("m1"); return d?.spaces?.length ? d : null; }, "m1's document");
    expect(doc.spaces.map((s: any) => [`m1/${s.id}`, s.name, s.tabs.map((t: any) => `m1/${t.id}`)])).toEqual([[space, "work", [first]]]);
  }, 90_000);

  test("a smaller window: the terminal's grid and the pty follow", async () => {
    const before = await e2e(a, `(() => { const t = s.ws.terminals.get(${JSON.stringify(term)}); return [t.wt.cols, t.wt.rows]; })()`);
    await a.setViewportSize({ width: 1000, height: 600 });
    const after = await until(async () => {
      const g = await e2e(a, `(() => { const t = s.ws.terminals.get(${JSON.stringify(term)}); return [t.wt.cols, t.wt.rows]; })()`);
      return g[0] < before[0] && g[1] < before[1] ? g : null;
    }, "a smaller grid");
    await a.locator(`[data-terminal="${term}"]`).click();
    await a.keyboard.type("clear; stty size\n");
    await until(async () => (await screenText(a, term))?.includes(`${after[1]} ${after[0]}`), "the pty resized");
    await a.setViewportSize({ width: 1280, height: 720 });
  }, 60_000);

  test("keys.json: ctrl-shift-o splits right, alt-h and alt-l move between panes", async () => {
    await a.locator(`[data-terminal="${term}"]`).click();
    await a.keyboard.press("Control+Shift+O");
    const two = await until(async () => { const p = await panesOf(a); return p.length === 2 ? p : null; }, "two panes");
    const [left, right] = [two.find((p) => p.terminal === term)!, two.find((p) => p.terminal !== term)!];
    await until(async () => (await panesOf(a)).find((p) => p.focused)?.pane === right.pane, "the new pane is focused");
    // Drawn at the next frame.
    const [bl, br] = await until(async () => {
      if ((await a.locator(`[data-pane="${right.pane}"]`).count()) === 0) return null;
      const bs = [await box(a, `[data-pane="${left.pane}"]`), await box(a, `[data-pane="${right.pane}"]`)];
      return bs[0].x + bs[0].width <= bs[1].x ? bs : null;
    }, "the split drawn side by side");
    expect(Math.abs(bl.width - br.width)).toBeLessThanOrEqual(2);
    // The new pane's terminal has the keyboard, and its own shell.
    await a.waitForSelector(`[data-terminal="${right.terminal}"] .term-grid`, { timeout: STEP });
    await until(async () => e2e(a, `s.ws.terminals.get(${JSON.stringify(right.terminal)})?.hasFocus()`), "the right terminal has the keyboard");
    await a.keyboard.press("Alt+H");
    await until(async () => (await panesOf(a)).find((p) => p.focused)?.pane === left.pane, "alt-h: the left pane");
    await until(async () => e2e(a, `s.ws.terminals.get(${JSON.stringify(term)})?.hasFocus()`), "the left terminal has the keyboard");
    await a.keyboard.press("Alt+L");
    await until(async () => (await panesOf(a)).find((p) => p.focused)?.pane === right.pane, "alt-l: the right pane");
    // pane.resize from the module moves the divider by 40 px.
    await e2e(a, `s.herdr.run("pane.resize", { pane: ${JSON.stringify(left.pane)}, direction: "right" })`);
    await until(async () => (await box(a, `[data-pane="${left.pane}"]`)).width >= bl.width + 38, "the divider moved right");
    // The unfocused pane wears the veil.
    expect(await a.locator(`[data-pane="${left.pane}"] [data-pane]`).count()).toBe(0);
    await a.screenshot({ path: join(SHOTS, "split.png") });
  }, 60_000);

  test("a second screen shows the same split and the same shell", async () => {
    await a.locator(`[data-terminal="${term}"]`).click();
    await a.keyboard.type("echo shared-$((5*5))\n");
    await until(async () => (await screenText(a, term))?.includes("shared-25"), "screen a's output");
    b = await screen();
    await until(async () => JSON.stringify(await tabIds(b)) === JSON.stringify([first]), "screen b's tab row");
    await e2e(b, `s.herdr.run("space.select", { id: ${JSON.stringify(space)} })`);
    await until(async () => (await panesOf(b)).length === 2, "screen b's two panes");
    await b.waitForSelector(`[data-terminal="${term}"] .term-grid`, { timeout: STEP });
    await until(async () => (await screenText(b, term))?.includes("shared-25"), "screen b replays the shell's screen");
    // Typed on screen b, seen on screen a.
    await b.locator(`[data-terminal="${term}"]`).click();
    await b.keyboard.type("echo from-b-$((40+2))\n");
    await until(async () => (await screenText(a, term))?.includes("from-b-42"), "screen a sees screen b's typing");
    await b.screenshot({ path: join(SHOTS, "screen-b.png") });
  }, 60_000);

  test("the pane menu at the window's right and bottom edges snaps back inside, at 8 px", async () => {
    // The pane at the window's bottom-right corner.
    const boxes = (await Promise.all((await a.locator("[data-terminal]").all()).map((t) => t.boundingBox()))).filter((b) => b !== null);
    const r = boxes.reduce((m, b) => (b.x + b.width + b.y + b.height > m.x + m.width + m.y + m.height ? b : m));
    const vp = a.viewportSize()!;
    expect(r.x + r.width).toBeGreaterThan(vp.width - 40);
    const corners = [
      { x: r.x + r.width - 10, y: r.y + 60, edge: "right" },
      { x: r.x + 40, y: r.y + r.height - 10, edge: "bottom" },
      { x: r.x + r.width - 10, y: r.y + r.height - 10, edge: "both" },
    ];
    for (const c of corners) {
      await a.mouse.click(c.x, c.y, { button: "right" });
      const [id] = await until(async () => (await e2e(a, "s.overlays()")).length === 1 && (await e2e(a, "s.opened")).findLast(([, s]: any) => s.mod === "menu"), `the menu at the ${c.edge}`);
      const menu = a.locator(`[data-overlay-body="${id}"]`);
      await until(async () => (await menu.innerText()).includes("Close pane"), "the menu's items");
      const want = (b: { x: number; y: number; width: number; height: number }) =>
        (c.edge === "bottom" ? Math.round(b.x) === Math.round(c.x) : Math.round(b.x + b.width) === vp.width - 8) &&
        (c.edge === "right" ? Math.round(b.y) === Math.round(c.y) : Math.round(b.y + b.height) === vp.height - 8);
      await until(async () => want((await menu.boundingBox())!), `the menu snapped inside at the ${c.edge}`).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify({ c, vp, r, b: await menu.boundingBox() })}`); });
      if (c.edge === "both") await a.screenshot({ path: join(SHOTS, "pane-menu-corner.png") });
      await a.keyboard.press("Escape");
      await until(async () => (await e2e(a, "s.overlays()")).length === 0, "escape closes the menu");
    }
  }, 60_000);

  test("right-click on a terminal opens herdr-app's pane menu; its Split down splits", async () => {
    const t = a.locator(`[data-terminal="${term}"]`);
    const r = (await t.boundingBox())!;
    await a.mouse.click(r.x + 40, r.y + 40, { button: "right" });
    const [id, spec] = await until(async () => (await e2e(a, "s.opened")).findLast(([, s]: any) => s.mod === "menu"), "the menu");
    expect(spec).toMatchObject({ mod: "menu", kind: "popup", width: 220, height: 260, props: { tab: "pane", target: { terminal: term } } });
    const menu = a.locator(`[data-overlay-body="${id}"]`);
    await until(async () => (await menu.innerText()).includes("Split down"), "the menu's items");
    const mb = (await menu.boundingBox())!;
    expect(Math.round(mb.x)).toBe(Math.round(r.x + 40));
    expect(await menu.innerText()).toContain("Close pane");
    await a.screenshot({ path: join(SHOTS, "pane-menu.png") });
    await menu.getByText("Split down").click();
    await until(async () => (await panesOf(a)).length === 3, "three panes");
    await until(async () => (await e2e(a, "s.overlays()")).length === 0, "the menu closes");
    // Escape in a dialog closes it (the Overlay context): help, from ctrl-shift-/.
    await a.keyboard.press("Control+Shift+Slash");
    await until(async () => (await e2e(a, "s.overlays()")).includes("help"), "help opens");
    await until(async () => (await a.locator('[data-overlay-body="help"]').innerText()).includes("pane split"), "help lists the bindings");
    await until(async () => e2e(a, "document.activeElement?.tagName === 'INPUT'"), "help's input has the keyboard");
    await a.keyboard.type("zoom");
    await until(async () => !(await a.locator('[data-overlay-body="help"]').innerText()).includes("tab next"), "help filters");
    await a.screenshot({ path: join(SHOTS, "help.png") });
    await a.keyboard.press("Escape");
    await until(async () => (await e2e(a, "s.overlays()")).length === 0, "escape closes help");
    // The picker (ctrl-shift-k), an input: typing filters, escape closes.
    await a.keyboard.press("Control+Shift+K");
    await until(async () => (await e2e(a, "s.overlays()")).includes("mod-picker"), "the picker opens");
    await until(async () => e2e(a, "document.activeElement?.tagName === 'INPUT'"), "the picker's input has the keyboard");
    await a.keyboard.type("work");
    await until(async () => (await a.locator('[data-overlay-body="mod-picker"]').innerText()).includes("work"), "the picker finds the space");
    await a.screenshot({ path: join(SHOTS, "picker.png") });
    await a.keyboard.press("Escape");
    await until(async () => (await e2e(a, "s.overlays()")).length === 0, "escape closes the picker");
  }, 60_000);

  test("the agents list and the footer; ctrl-shift-t makes a tab on both screens", async () => {
    const agents = await a.locator('[data-slot="agents"]').innerText();
    expect(agents.length).toBeGreaterThan(0);
    await thisComputer(a);
    expect(await a.locator('[data-slot="sidebar-footer"]').innerText()).not.toMatch(/computer/i);
    await a.locator(`[data-terminal="${term}"]`).click();
    await a.keyboard.press("Control+Shift+T");
    const two = await until(async () => { const t = await tabIds(a); return t.length === 2 ? t : null; }, "two tabs");
    await until(async () => JSON.stringify(await tabIds(b)) === JSON.stringify(two), "screen b's two tabs");
    // ctrl-1 goes back to the first tab; its panes come back with their terminals.
    await a.keyboard.press("Control+1");
    await until(async () => (await e2e(a, "s.herdr.spaces()"))[0].tabs.find((t: any) => t.active)?.id === first, "ctrl-1 selects tab 1");
    await until(async () => (await screenText(a, term))?.includes("from-b-42"), "the first tab's shell, still attached");
    // f2: prompt, its text selected; typing replaces it, enter renames the tab on both screens.
    await a.keyboard.press("F2");
    await until(async () => (await e2e(a, "s.overlays()")).includes("rename"), "the rename prompt");
    await until(async () => e2e(a, "document.activeElement?.tagName === 'INPUT'"), "the prompt's input has the keyboard");
    await a.keyboard.type("logs");
    await a.keyboard.press("Enter");
    await until(async () => (await e2e(b, "s.herdr.spaces()"))[0].tabs.find((t: any) => t.id === first)?.name === "logs", "screen b sees the new name");
    // A command that fails shows a toast, bottom right, gone after its timeout.
    await e2e(a, `s.app.run("space.select", { id: "nope" })`);
    const [toast] = await until(async () => (await e2e(a, "s.opened")).findLast(([, sp]: any) => sp.kind === "toast"), "a toast");
    const card = a.locator(`[data-overlay-body="${toast}"]`);
    await until(async () => (await card.count()) === 1 && (await card.innerText()).includes("space.select failed"), "the toast's text");
    const tb = (await card.boundingBox())!;
    expect(Math.round(tb.x + tb.width)).toBe(1280 - 16);
    expect(tb.width).toBe(340);
    await a.screenshot({ path: join(SHOTS, "toast.png") });
    await e2e(a, `s.herdr.closeOverlay(${JSON.stringify(toast)})`);
    // terminal.peek: a layout overlay, the peek mod over a second view of the terminal.
    await e2e(a, `s.herdr.run("terminal.peek", { terminal: ${JSON.stringify(term)} })`);
    const peek = a.locator('[data-overlay-body="terminal-peek"]');
    await until(async () => (await peek.locator(`[data-terminal="${term}"] .term-grid`).count()) === 1, "the peek's terminal");
    expect(await peek.locator('[data-mod="peek"]').count()).toBe(1);
    await until(async () => (await peek.innerText()).includes("from-b-42"), "the peek shows the shell");
    await a.screenshot({ path: join(SHOTS, "peek.png") });
    await e2e(a, `s.herdr.closeOverlay("terminal-peek")`);
  }, 60_000);

  test("closing: × on a tab, then ctrl-shift-w on the last one asks, and Confirm ends the space on both screens", async () => {
    const [, second] = await tabIds(b);
    await b.locator(`[data-gk-id="tab-${second}"]`).click();
    await until(async () => (await b.locator(`[data-gk-id="close-${second}"]`).count()) === 1, "× on the active tab");
    await b.locator(`[data-gk-id="close-${second}"]`).click();
    await until(async () => JSON.stringify(await tabIds(a)) === JSON.stringify([first]), "screen a loses tab 2");
    await a.locator(`[data-terminal="${term}"]`).click();
    await a.keyboard.press("Control+Shift+W");
    await a.waitForSelector('[data-gk-id="confirm"]', { timeout: STEP });
    const dialog = a.locator('[data-gk-id="confirm"]');
    expect(await dialog.innerText()).toContain("Close space?");
    expect(await dialog.innerText()).toContain("work — 1 tabs, 3 terminals");
    await a.screenshot({ path: join(SHOTS, "confirm.png") });
    await a.locator('[data-gk-id="yes"]').click();
    await until(async () => (await e2e(a, "s.overlays()")).length === 0, "the dialog closes");
    await until(async () => (await tabIds(b)).length === 0 && (await e2e(b, "s.herdr.spaces()")).length === 0, "screen b loses the space");
    expect((await documentOf("m1")).spaces).toEqual([]);
    await a.waitForSelector('[data-empty="no-space"]', { timeout: STEP });
    await until(async () => (await e2e(a, "s.ws.terminals.size")) === 0, "the terminals are let go");
    await thisComputer(a);
    await thisComputer(b);
  }, 60_000);

  test("no page errors, CSP violations, mod errors or missing kit methods", async () => {
    for (const p of pages) {
      expect(await e2e(p, "s.errors()")).toEqual([]);
      expect(await e2e(p, "s.missing()")).toEqual([]);
      expect(await e2e(p, "s.problems()")).toEqual([]);
    }
    expect(problems).toEqual([]);
  });
});

// herdr-app's own frames (defaults/frame), with patches 0004 to 0010, on a
// third screen over the same machines: the welcome, Settings, the palette
// and What's new.
describe("herdr-app's frames: welcome, Settings, palette, What's new", () => {
  let c: Page;
  const CONFIG = "/home/herdr-chromeos/.ssh/config";
  const overlayOf = async (page: Page, mod: string) =>
    (await e2e(page, "s.opened")).findLast(([, spec]: any) => spec.mod === mod)?.[0] as string | undefined;
  const text = (page: Page, sel: string) => page.locator(sel).first().innerText();
  const click = (page: Page, id: string) => page.locator(`[data-gk-id="${id}"]`).first().click();
  const shown = (page: Page, id: string) => until(async () => (await page.locator(`[data-gk-id="${id}"]`).count()) > 0, `${id} shown`);
  const settingsJson = async (page: Page) => JSON.parse((await e2e(page, `s.app.home.read("settings.json")`)) ?? "{}");

  test("the welcome opens on a first install, as herdr-app's window does, with deviations 2, 3, 11 and 14", async () => {
    c = await screen();
    expect(await e2e(c, "s.app.openAtStart()")).toBe("welcome");
    const id = await until(() => overlayOf(c, "frame-welcome"), "the welcome window");
    expect((await e2e(c, "s.opened")).find(([i]: any) => i === id)[1]).toEqual({ mod: "frame-welcome", kind: "window", width: 660, height: 600 });
    await shown(c, "welcome");
    const w = c.locator('[data-gk-id="welcome"]');
    expect(await w.innerText()).toContain("Herdr runs your terminals in the background");
    const wb = (await c.locator(`[data-overlay-body="${id}"]`).boundingBox())!;
    expect([Math.round(wb.width), Math.round(wb.height)]).toEqual([660, 600]);
    await c.screenshot({ path: join(SHOTS, "welcome-1.png") });
    // Page 2: This computer and the machines added (deviation 2), Add a machine.
    await click(c, "w-next");
    await until(async () => (await w.innerText()).includes("Add your other machines"), "page 2");
    await until(async () => (await w.innerText()).includes("m2"), "the machines listed");
    expect(await w.innerText()).toContain("m1");
    expect(await w.innerText()).toContain("Add a machine");
    await thisComputer(c);
    await c.screenshot({ path: join(SHOTS, "welcome-2.png") });
    // Page 4: no feedback line (11), no Herdr 98 card (14); the palette's key is Ctrl ⇧ P.
    await click(c, "w-next");
    await click(c, "w-next");
    await until(async () => (await w.innerText()).includes("One key opens everything"), "page 4");
    expect(await w.innerText()).not.toContain("Make it yours");
    expect(await w.innerText()).toContain("Ctrl ⇧ P");
    expect(await w.innerText()).not.toContain("Send feedback");
    expect(await w.innerText()).not.toContain("Herdr 98");
    await c.screenshot({ path: join(SHOTS, "welcome-4.png") });
    // The header drags the window.
    const head = (await c.locator('[data-gk-id="welcome"] > div').first().boundingBox())!;
    await c.mouse.move(head.x + 200, head.y + 20);
    await c.mouse.down();
    await c.mouse.move(head.x + 100, head.y + 60, { steps: 4 });
    await c.mouse.up();
    const moved = (await c.locator(`[data-overlay-body="${id}"]`).boundingBox())!;
    expect([Math.round(moved.x - wb.x), Math.round(moved.y - wb.y)]).toEqual([-100, 40]);
    // Escape skips it: frame.welcomed is set, and the next start opens nothing.
    await c.keyboard.press("Escape");
    await until(async () => !(await e2e(c, "s.overlays()")).includes(id), "the welcome closes");
    expect(await e2e(c, `s.herdr.shared("frame.welcomed")`)).toBe("skipped");
    expect(await e2e(c, "s.app.openAtStart()")).toBe(null);
    expect(JSON.parse(await e2e(c, `s.app.home.read("update-notes.json")`))).toEqual({ last_run: pkg.version, presented: [] });
  }, 60_000);

  test("Settings opens as herdr-app's dialog, its sections render, and Privacy and Send feedback are not there", async () => {
    await e2e(c, `s.herdr.run("app.settings", {})`);
    await shown(c, "settings");
    expect((await e2e(c, "s.opened")).findLast(([i]: any) => i === "settings")[1]).toEqual({ mod: "frame-settings", kind: "dialog", width: 880, props: { section: null } });
    const s = c.locator('[data-gk-id="settings"]');
    const nav = await text(c, '[data-gk-id="st-nav"]');
    expect(nav.split("\n").filter(Boolean)).toEqual(["Settings", "Look", "Machines", "Alerts", "Updates"]);
    expect(await s.innerText()).toContain("Size and fonts");
    await c.screenshot({ path: join(SHOTS, "settings-look.png") });
    await click(c, "st-s-alerts");
    await until(async () => (await s.innerText()).includes("Play sounds"), "Alerts");
    await c.screenshot({ path: join(SHOTS, "settings-alerts.png") });
    // Updates (deviation 10): this project's version, What's new, no herdr-core group.
    await click(c, "st-s-updates");
    await until(async () => (await s.innerText()).includes(`Herdr ${pkg.version}`), "Updates");
    expect(await s.innerText()).not.toContain("herdr-core");
    expect(await s.innerText()).not.toContain("build from source");
    expect(await s.innerText()).toContain("What's new");
    await c.screenshot({ path: join(SHOTS, "settings-updates.png") });
    // The sidebar's gear and app.settings with a section.
    await e2e(c, `s.herdr.run("app.settings", { section: "machines" })`);
    await until(async () => (await s.innerText()).includes("ssh config"), "Machines from app.settings { section }");
    await thisComputer(c);
  }, 60_000);

  test("Look: zoom, a font, a size and the appearance go to settings.json and apply at once", async () => {
    const s = c.locator('[data-gk-id="settings"]');
    await click(c, "st-s-look");
    await shown(c, "st-zoom-plus");
    await click(c, "st-zoom-plus");
    await until(async () => (await settingsJson(c)).zoom === 1.1, "zoom 1.1 in settings.json");
    await until(async () => (await e2e(c, "s.ws.frameLayer.style.zoom")) === "1.1", "the layers zoomed");
    expect(await text(c, '[data-gk-id="st-zoom-plus"]')).toBe("+");
    expect(await s.innerText()).toContain("110%");
    await click(c, "st-zoom-reset");
    await until(async () => (await settingsJson(c)).zoom === 1, "zoom reset");
    // The terminal font: the bundled fonts and the system's monospace (deviation 8).
    await click(c, "st-f-font");
    await shown(c, "st-font-list-font");
    const list = (await text(c, '[data-gk-id="st-fl-font"]')).split("\n").filter(Boolean);
    expect(list).toEqual(["Default (JetBrains Mono)", "Geist", "Geist Mono", "JetBrains Mono", "monospace"]);
    // gpui-base's Popup: its corner on the trigger's bottom-left, no gap, kept 8 px inside.
    const trigger = await box(c, '[data-gk-id="st-f-font"]');
    const fl = await box(c, '[data-gk-id="st-font-list-font"]');
    expect(Math.abs(fl.x - trigger.x)).toBeLessThan(1.5);
    if (trigger.y + trigger.height + fl.height <= c.viewportSize()!.height - 8) expect(Math.abs(fl.y - (trigger.y + trigger.height))).toBeLessThan(1.5);
    else expect(Math.round(fl.y + fl.height)).toBe(c.viewportSize()!.height - 8);
    await c.screenshot({ path: join(SHOTS, "settings-fonts.png") });
    await click(c, "st-fi-font-1");
    await until(async () => (await settingsJson(c)).font === "Geist Mono", "font in settings.json");
    await until(async () => (await e2e(c, "s.herdr.settings().font_family")) === "Geist Mono", "settings() takes it");
    await click(c, "st-font_size-plus");
    await until(async () => (await settingsJson(c)).font_size === 15, "font_size 15");
    // The page's system appearance is dark: Light changes the theme at once.
    const dark = await e2e(c, "s.herdr.theme().background");
    await click(c, "st-ap-Light");
    await until(async () => (await settingsJson(c)).appearance === "light", "appearance light");
    await until(async () => (await e2e(c, "s.herdr.theme().background")) !== dark, "the light theme applies");
    await c.screenshot({ path: join(SHOTS, "settings-look-light.png") });
    // Back as it was; settings.json keeps herdr-app's format.
    await click(c, "st-ap-System");
    await click(c, "st-font_size-minus");
    await click(c, "st-f-font");
    await click(c, "st-fd-font");
    await until(async () => { const p = await settingsJson(c); return p.font === undefined && p.font_size === 14 && p.appearance === undefined; }, "back to the defaults");
  }, 60_000);

  test("Machines: rename and remove over the in-app core, as herdr-app's hc calls", async () => {
    const s = c.locator('[data-gk-id="settings"]');
    await click(c, "st-s-machines");
    await shown(c, "st-m-rename-m2");
    expect(await s.innerText()).toContain("m1");
    await c.screenshot({ path: join(SHOTS, "settings-machines.png") });
    await click(c, "st-m-rename-m2");
    const input = c.locator('[data-gk-id="settings"] input').first();
    await input.fill("m3");
    await click(c, "st-m-save-m2");
    await until(async () => (await s.innerText()).includes("Renamed m2 to m3."), "the rename's notice");
    const names = async () => JSON.parse((await hc(node, ["machine", "ls", "--json"])).stdout).machines.map((m: any) => m.name);
    expect(await names()).toEqual(["m1", "m3"]);
    await click(c, "st-m-rm-m3");
    await until(async () => (await s.innerText()).includes("Remove m3? Its terminals keep running there."), "Remove asks");
    await click(c, "st-m-confirm-m3");
    await until(async () => (await s.innerText()).includes("Removed m3; its terminals keep running there."), "the removal's notice");
    expect(await names()).toEqual(["m1"]);
    // m2 again, for what follows.
    const r = await hc(node, ["machine", "add", ms.fixtures[1]!.address, "--name", "m2", "--json"]);
    expect(r.code).toBe(0);
    await until(async () => (await s.innerText()).includes("m2"), "m2 listed again", 10_000);
  }, 60_000);

  test("Machines: the app home's ~/.ssh/config, edited with compare-and-swap (deviation 4)", async () => {
    const s = c.locator('[data-gk-id="settings"]');
    await until(async () => (await s.innerText()).includes("1 Host. Add machine lists them."), "the file's Hosts");
    expect(await s.innerText()).toContain("HostName box.example");
    await click(c, "st-ssh-edit");
    const area = c.locator('[data-gk-id="st-ssh-input"] textarea');
    await until(async () => (await area.inputValue()) === "Host box\n  HostName box.example\n", "the file in the editor");
    await area.fill("Host box\n  HostName box.example\n  User me\n");
    // Changed outside meanwhile (Add machine writing a Host): the save is refused, the draft kept.
    await e2e(c, `s.homeStore.files.set(${JSON.stringify(CONFIG)}, "Host other\\n  HostName other.example\\n")`);
    await click(c, "st-ssh-save");
    await until(async () => (await s.innerText()).includes("The file changed outside Herdr. Reload before saving; your draft is still here."), "the conflict");
    expect(await area.inputValue()).toBe("Host box\n  HostName box.example\n  User me\n");
    expect(await e2e(c, `s.homeStore.files.get(${JSON.stringify(CONFIG)})`)).toBe("Host other\n  HostName other.example\n");
    await c.screenshot({ path: join(SHOTS, "settings-ssh-conflict.png") });
    await click(c, "st-ssh-reload");
    await until(async () => (await area.inputValue()) === "Host other\n  HostName other.example\n", "the file as it is now");
    await area.fill("Host other\n  HostName other.example\n\nHost box\n  HostName box.example\n");
    await click(c, "st-ssh-save");
    await until(async () => (await s.innerText()).includes("Saved."), "saved");
    expect(await e2e(c, `s.homeStore.files.get(${JSON.stringify(CONFIG)})`)).toBe("Host other\n  HostName other.example\n\nHost box\n  HostName box.example\n");
    await c.keyboard.press("Escape");
    await until(async () => !(await e2e(c, "s.overlays()")).includes("settings"), "Settings closes on Escape");
  }, 60_000);

  test("the palette lists the commands the app runs, with ChromeOS key names", async () => {
    await c.keyboard.press("Control+Shift+P");
    await shown(c, "palette");
    const p = c.locator('[data-gk-id="palette"]');
    await until(async () => (await p.innerText()).includes("New tab"), "the commands");
    await until(() => c.evaluate(() => document.activeElement?.tagName === "INPUT"), "the palette's input has the keyboard");
    await c.keyboard.type("settings");
    await until(async () => (await p.innerText()).includes("Settings"), "filtered");
    expect(await p.innerText()).not.toMatch(/feedback|Check for updates|Quit/i);
    await c.screenshot({ path: join(SHOTS, "palette.png") });
    await c.keyboard.press("Enter");
    await until(async () => JSON.stringify(await e2e(c, "s.overlays()")) === '["settings"]', "the palette ran app.settings and closed");
    await shown(c, "settings");
    await c.keyboard.press("Escape");
    await until(async () => (await e2e(c, "s.overlays()")).length === 0, "all closed");
  }, 60_000);

  test("What's new shows this project's notes (deviation 10)", async () => {
    await e2e(c, `s.herdr.run("app.whats_new", {})`);
    await shown(c, "whatsnew");
    const n = c.locator('[data-gk-id="whatsnew"]');
    // The newest version's first headline, as CHANGELOG.md has it (an [Unreleased] section is not a version).
    const changelog = readFileSync(join(import.meta.dir, "../../CHANGELOG.md"), "utf8");
    const headline = /\*\*(.+?)\*\*/.exec(changelog.slice(changelog.search(/\n## \[[^\]]+\] - /)))![1]!;
    await until(async () => (await n.innerText()).includes(headline), `the newest version's notes (CHANGELOG.md: ${headline})`);
    expect(await n.innerText()).not.toContain("Send feedback");
    await c.screenshot({ path: join(SHOTS, "whatsnew.png") });
    await click(c, "wn-done");
    await until(async () => (await e2e(c, "s.overlays()")).length === 0, "closed");
  }, 60_000);

  test("no page errors, CSP violations, frame errors or missing kit methods", async () => {
    expect(await e2e(c, "s.errors()")).toEqual([]);
    expect(await e2e(c, "s.missing()")).toEqual([]);
    expect(problems).toEqual([]);
  });
});

// Settings > Network (deviation 17, patch 0013) on a screen whose build has
// network components: app/network.ts over stand-ins for herdrSsh's
// tailnet, wireguard and xray (page/fake-network.js). The real components
// drive it in tests/e2e/tailnet.ts, wireguard.ts and xray.ts; the frames'
// screen above has none, and no Network page.
describe("Settings > Network (deviation 17)", () => {
  let n: Page;
  const WG = "/home/herdr-chromeos/.config/wireguard";
  const XRAY = "/home/herdr-chromeos/.config/xray/config.json";
  const WG0 = "[Interface]\nPrivateKey = b2xkLWtleQ==\nAddress = 10.9.0.2/32\n\n[Peer]\nPublicKey = cGVlcg==\nEndpoint = 127.0.0.1:51820\nAllowedIPs = 10.9.0.0/24\n";
  const click = (id: string) => n.locator(`[data-gk-id="${id}"]`).first().click();
  const page = () => n.locator('[data-gk-id="st-body"]');
  const shows = (text: string, what = text) => until(async () => (await page().innerText()).includes(text), what);
  const file = (path: string) => e2e(n, `s.homeStore.files.get(${JSON.stringify(path)}) ?? null`) as Promise<string | null>;
  const calls = () => e2e(n, "s.net.calls") as Promise<any[]>;
  const net = (f: string) => e2e(n, `s.net.${f}`);

  test("the page follows Machines, a group per component, and reads the state live", async () => {
    n = await screen(1280, 800, "?network=1");
    await e2e(n, `(s.homeStore.files.set(${JSON.stringify(`${WG}/wg0.conf`)}, ${JSON.stringify(WG0)}), s.homeStore.files.set(${JSON.stringify(XRAY)}, '{"inbounds":[]}'))`);
    await e2e(n, `s.herdr.run("app.settings", { section: "network" })`);
    await until(async () => (await n.locator('[data-gk-id="st-nav"]').count()) > 0, "Settings");
    const nav = (await n.locator('[data-gk-id="st-nav"]').innerText()).split("\n").filter(Boolean);
    expect(nav).toEqual(["Settings", "Look", "Machines", "Network", "Alerts", "Updates"]);
    await shows("This device: Logged out");
    for (const g of ["Tailscale", "WireGuard", "Xray"]) expect(await page().innerText()).toContain(g);
    await shows("Down · ~/.config/wireguard/wg0.conf", "wg0 listed, down");
    await shows("Not running. Start runs ~/.config/xray/config.json, as xray up.");
    // A change made elsewhere (This computer's shell) shows within a poll.
    await e2e(n, `s.net.modules.xray.up(${JSON.stringify(XRAY)}, "{}")`);
    await shows("Running from ~/.config/xray/config.json since", "Xray started in the terminal shows");
    await e2e(n, "s.net.modules.xray.down()");
    await shows("Not running.");
    await n.screenshot({ path: join(SHOTS, "settings-network.png") });
  }, 60_000);

  test("Tailscale: Up with a login link, Down, Up again, Log out after a confirm, Up with an auth key", async () => {
    await n.locator('[data-gk-id="st-ts-server"] input').fill("https://control.tailnet.test");
    await click("st-ts-up");
    await until(async () => (await n.locator('[data-gk-id="st-ts-login"]').count()) > 0, "the login link");
    expect(await n.locator('[data-gk-id="st-ts-login"]').innerText()).toBe("https://login.tailnet.test/a/0123abcd");
    await n.screenshot({ path: join(SHOTS, "settings-network-tailscale-login.png") });
    await click("st-ts-login");
    await until(async () => (await net("opened")).length === 1, "the link opened");
    expect(await net("opened")).toEqual(["https://login.tailnet.test/a/0123abcd"]);
    await net("completeLogin()");
    await shows("This device: Running");
    await shows("herdr-chromeos · 100.64.0.7, fd7a:115c:a1e0::7 · 2 other devices, 1 online");
    expect((await calls()).find((c) => c[0] === "tailscale.up")).toEqual(["tailscale.up", { loginServer: "https://control.tailnet.test" }]);
    await click("st-ts-down");
    await shows("This device: Stopped");
    await click("st-ts-up");
    await shows("This device: Running", "up again, no login");
    await click("st-ts-logout");
    await shows("Log out? This device leaves the tailnet and is forgotten");
    await click("st-ts-logout-confirm");
    await shows("This device: Logged out");
    await n.locator('[data-gk-id="st-ts-key"] input').fill("tskey-auth-secret-0001");
    expect(await n.locator('[data-gk-id="st-ts-key"] input').getAttribute("type")).toBe("password");
    await click("st-ts-up");
    await shows("This device: Running", "up with an auth key");
    expect((await calls()).filter((c) => c[0] === "tailscale.up").at(-1)[1].authKey).toBe("tskey-auth-secret-0001");
    expect(await n.evaluate(() => document.body.innerText)).not.toContain("tskey-auth-secret");
  }, 60_000);

  test("WireGuard: toggles, Import a .conf (a confirm before it replaces one), New key pair with the private key off the screen", async () => {
    await click("st-wg-toggle-wg0");
    await shows("10.9.0.2/32 · peer 127.0.0.1:51820 · AllowedIPs 10.9.0.0/24 · latest handshake 1 minute, 5 seconds ago", "wg0 up, its status");
    expect(await net("upNames()")).toEqual(["wg0"]);
    expect((await calls()).find((c) => c[0] === "wireguard.up")).toEqual(["wireguard.up", "wg0", `${WG}/wg0.conf`]);
    await click("st-wg-toggle-wg0");
    await shows("Down · ~/.config/wireguard/wg0.conf");
    expect(await net("upNames()")).toEqual([]);
    // Import: a new file is written as it is; one that would replace a file asks first.
    const wg1 = WG0.replace("10.9.0.2", "10.9.1.2");
    await net(`willPick({ name: "wg1.conf", text: ${JSON.stringify(wg1)} })`);
    await click("st-wg-import");
    await shows("Imported ~/.config/wireguard/wg1.conf.");
    expect(await file(`${WG}/wg1.conf`)).toBe(wg1);
    await shows("Down · ~/.config/wireguard/wg1.conf", "wg1 listed");
    await net(`willPick({ name: "wg1.conf", text: ${JSON.stringify(`${wg1}# changed\n`)} })`);
    await click("st-wg-import");
    await shows("~/.config/wireguard/wg1.conf is there: replace it with the file you picked?");
    await click("st-wg-import-cancel");
    await until(async () => !(await page().innerText()).includes("replace it with"), "the confirm gone");
    expect(await file(`${WG}/wg1.conf`)).toBe(wg1);
    await net(`willPick({ name: "wg1.conf", text: ${JSON.stringify(`${wg1}# changed\n`)} })`);
    await click("st-wg-import");
    await click("st-wg-import-confirm");
    await until(async () => (await file(`${WG}/wg1.conf`)) === `${wg1}# changed\n`, "wg1.conf replaced");
    for (const [name, text, error] of [["bad name!.conf", WG0, "a wg-quick file is NAME.conf"], ["wg3.conf", "PrivateKey = x\n", "wg3.conf: line 1"]]) {
      await net(`willPick({ name: ${JSON.stringify(name)}, text: ${JSON.stringify(text)} })`);
      await click("st-wg-import");
      await shows(error!);
    }
    // New key pair: a new file, then a key replaced in one that has one, after a confirm.
    await n.locator('[data-gk-id="st-wg-key-name"] input').fill("wg2");
    await click("st-wg-key");
    await shows("Written to ~/.config/wireguard/wg2.conf. The public key, for the peer:");
    expect(await n.locator('[data-gk-id="st-wg-pub-key"]').innerText()).toBe(`${"Q".repeat(42)}1=`);
    const wg2 = (await file(`${WG}/wg2.conf`))!;
    expect(wg2.split("\n").slice(0, 2)).toEqual(["[Interface]", `PrivateKey = ${"P".repeat(42)}1=`]);
    expect(wg2).toContain("# AllowedIPs = ");
    await click("st-wg-copy");
    await shows("Copied");
    await n.locator('[data-gk-id="st-wg-key-name"] input').fill("wg0");
    await click("st-wg-key");
    await shows("~/.config/wireguard/wg0.conf has a private key: replace it? Its peers then need the new public key.");
    await click("st-wg-key-confirm");
    await shows("Its private key is now in ~/.config/wireguard/wg0.conf.");
    expect(await file(`${WG}/wg0.conf`)).toBe(WG0.replace("PrivateKey = b2xkLWtleQ==", `PrivateKey = ${"P".repeat(42)}2=`));
    const text = await n.evaluate(() => document.body.innerText);
    expect(text).not.toContain("PPPPPPPP");
    expect(text).not.toContain("b2xkLWtleQ");
    await n.screenshot({ path: join(SHOTS, "settings-network-wireguard.png") });
  }, 60_000);

  test("Xray: Start and Stop, its inbounds with ChromeOS's proxy, the log without user IDs or emails, Import config.json", async () => {
    await click("st-xr-start");
    await shows("Running from ~/.config/xray/config.json since");
    await shows("socks · 127.0.0.1:10808 · ChromeOS's proxy: SOCKS host 127.0.0.1, port 10808");
    await shows("http · 127.0.0.1:10809 · Not for ChromeOS: no TCPServerSocket: not an installed app");
    await shows("Warning: inbound socks-in: no listen address");
    const log = await n.locator('[data-gk-id="st-xr-log"]').innerText();
    expect(log).toContain("email: (hidden)");
    expect(log).toContain("user (id hidden) connected");
    expect(log).not.toContain("0f1e2d3c");
    expect(log).not.toContain("@host.invalid");
    await n.screenshot({ path: join(SHOTS, "settings-network-xray.png") });
    await click("st-xr-stop");
    await shows("Not running. Start runs ~/.config/xray/config.json");
    expect((await calls()).filter((c) => c[0].startsWith("xray.")).map((c) => c[0])).toEqual(["xray.up", "xray.down", "xray.up", "xray.down"]);
    // Import: checked first, then a confirm, as config.json is there.
    await net(`willPick({ name: "broken.json", text: "{" })`);
    await click("st-xr-import");
    await shows("broken.json: infra/conf/serial: failed to read config");
    await net(`willPick({ name: "client.json", text: '{"inbounds":[{"port":1080}]}' })`);
    await click("st-xr-import");
    await shows("Replace ~/.config/xray/config.json with the file you picked?");
    await click("st-xr-import-confirm");
    await shows("Imported ~/.config/xray/config.json.");
    expect(await file(XRAY)).toBe('{"inbounds":[{"port":1080}]}');
  }, 60_000);

  test("the page stops reading once Settings closes, and the window has no errors", async () => {
    await until(async () => (await net("polls")) > 0, "polled");
    await n.keyboard.press("Escape");
    await until(async () => !(await e2e(n, "s.overlays()")).includes("settings"), "Settings closed");
    const after = await net("polls");
    await n.waitForTimeout(4000);
    expect(await net("polls")).toBe(after);
    // Elsewhere in Settings, nothing reads the network either.
    await e2e(n, `s.herdr.run("app.settings", { section: "alerts" })`);
    await until(async () => (await n.locator('[data-gk-id="st-nav"]').count()) > 0, "Settings again");
    const there = await net("polls");
    await n.waitForTimeout(3500);
    expect(await net("polls")).toBe(there);
    await n.keyboard.press("Escape");
    expect(await e2e(n, "s.errors()")).toEqual([]);
    expect(await e2e(n, "s.missing()")).toEqual([]);
    expect(problems).toEqual([]);
  }, 60_000);
});

test("hc() from node agrees with the screens", async () => {
  const ls = JSON.parse((await hc(node, ["machine", "ls", "--json"])).stdout);
  expect(ls.machines.map((m: any) => m.name)).toEqual(["m1", "m2"]);
});
