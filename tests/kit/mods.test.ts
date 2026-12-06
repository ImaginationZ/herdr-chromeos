// The mods spike: herdr-app's own confirm and sheet-tabs mods, unchanged, on
// the DOM subset of gpui-kit (src/kit) and a fake herdr module (tests/kit/page/fake-herdr.js),
// in Playwright's Chromium under the IWA's content security policy.
//
//   bun test tests/kit
//
// Screenshots go to $SPIKE_SHOTS (default: dist/mods-spike).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { LAUNCH_ARGS, serve } from "../../scripts/csp-check.mjs";
import { buildSpike, herdrApp } from "./build.ts";

const SHOTS = process.env.SPIKE_SHOTS ?? join(import.meta.dir, "../../dist/mods-spike");
let server: any;
let origin = "";
let browser: Browser;

beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  server = await serve(await buildSpike());
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ args: LAUNCH_ARGS });
});
afterAll(async () => {
  await browser?.close();
  server?.close();
});

interface Opened { page: Page; violations: string[]; errors: string[] }

async function open(which: string, width = 1280, height = 720): Promise<Opened> {
  const page = await browser.newPage({ viewport: { width, height } });
  const violations: string[] = [];
  const errors: string[] = [];
  await page.exposeFunction("__violation", (s: string) => violations.push(s));
  await page.addInitScript(() =>
    addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${origin}/?case=${which}`);
  await page.waitForSelector("body[data-ready]");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(100);
  return { page, violations, errors };
}

const spike = (page: Page, f: string) => page.evaluate(`(() => { const s = window.__spike; return ${f}; })()`) as Promise<any>;
const runs = async (page: Page, from = 0) =>
  (await spike(page, "s.calls")).slice(from).filter((c: any) => c.fn === "run").map((c: any) => [c.name, c.args]);
const box = async (page: Page, id: string) => (await page.locator(`[data-gk-id="${id}"]`).first().boundingBox())!;
const style = (page: Page, id: string, prop: string) =>
  page.locator(`[data-gk-id="${id}"]`).first().evaluate((n, p) => getComputedStyle(n).getPropertyValue(p), prop);
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
const settle = (page: Page) => page.waitForTimeout(80);

describe("sheet-tabs", () => {
  test("renders the tab row as main.json and the mod size it", async () => {
    const { page, violations, errors } = await open("tabs");
    const theme = await spike(page, "s.theme");
    const row = await box(page, "sheet-tab-row");
    expect(row.height).toBe(46); // the `tabs` block, 46 px; the row is size_full
    expect(row.x).toBe(268); // after the 268 px sidebar
    for (const id of ["crosbox/t1", "crosbox/t2", "crosbox/t3", "crosbox/t4"]) expect((await box(page, `tab-${id}`)).height).toBe(35);
    // Tabs stand on the row's bottom (items_end), the active one on the sheet.
    expect((await box(page, "tab-crosbox/t1")).y + 35).toBe(46);
    const labels = await page.locator('[data-gk-id^="tab-crosbox/"]').allInnerTexts();
    expect(labels.map((s) => s.trim())).toEqual(["Port the sheet tabs to the DOM", "Neovim", "logs", "Codex"]);
    // The live title is cut at 170 px with an ellipsis (max_w(170).truncate()).
    const title = page.locator('[data-gk-id="tab-crosbox/t1"] > div:nth-child(2)');
    expect((await title.boundingBox())!.width).toBeLessThanOrEqual(170);
    expect(await title.evaluate((n) => n.firstElementChild!.scrollWidth > n.firstElementChild!.clientWidth)).toBe(true);
    expect(await style(page, "tab-crosbox/t1", "background-color")).toBe(rgb(theme.background));
    expect(await style(page, "tab-crosbox/t1", "font-weight")).toBe("500");
    // Feet: 9 px svgs at the active slot's bottom corners, in the sheet's color.
    const slot = await box(page, "tab-slot-crosbox/t1");
    const feet = await page.locator('[data-gk-id="tab-slot-crosbox/t1"] > span').evaluateAll((ns) =>
      ns.map((n) => { const r = n.getBoundingClientRect(); return [r.x, r.bottom, r.width, getComputedStyle(n).backgroundColor]; }));
    expect(feet).toEqual([[slot.x, slot.y + 35, 9, rgb(theme.background)], [slot.x + slot.width - 9, slot.y + 35, 9, rgb(theme.background)]]);
    // Status: a spinning svg on the working tab, dots on done and blocked.
    expect(await page.locator('[data-gk-id="tab-crosbox/t1"] span').evaluateAll((ns) => ns.some((n) => n.getAnimations().length > 0))).toBe(true);
    expect((await box(page, "panel-files")).height).toBe(28);
    expect((await box(page, "tab-new")).width).toBe(28);
    await page.screenshot({ path: join(SHOTS, "sheet-tabs.png") });
    await page.screenshot({ path: join(SHOTS, "sheet-tabs-row.png"), clip: { x: 0, y: 0, width: 1280, height: 60 } });
    expect(violations).toEqual([]);
    expect(errors).toEqual([]);
    expect(await spike(page, "s.errors()")).toEqual([]);
  });

  test("a click selects a tab; the model's change re-renders it (live reads)", async () => {
    const { page } = await open("tabs");
    const renders = await spike(page, "s.copies['sheet-tabs'].renders");
    await page.locator('[data-gk-id="tab-crosbox/t2"]').click();
    expect(await runs(page)).toEqual([["tab.select", { id: "crosbox/t2" }]]);
    await settle(page);
    expect(await spike(page, "s.copies['sheet-tabs'].renders")).toBeGreaterThan(renders);
    // Neovim paints #f3f1e8: the active tab takes it, with black ink (inkOn), and closes with ×.
    expect(await style(page, "tab-crosbox/t2", "background-color")).toBe(rgb("#f3f1e8"));
    expect(await style(page, "tab-crosbox/t2", "color")).toBe("rgb(0, 0, 0)");
    expect(await page.locator('[data-gk-id="close-crosbox/t2"]').count()).toBe(1);
    await page.screenshot({ path: join(SHOTS, "sheet-tabs-nvim.png"), clip: { x: 0, y: 0, width: 1280, height: 120 } });
  });

  test("× closes the tab only; right-click, double-click and the wheel send theirs", async () => {
    const { page } = await open("tabs");
    await page.locator('[data-gk-id="close-crosbox/t1"]').click();
    expect(await runs(page)).toEqual([["tab.close", { id: "crosbox/t1" }]]); // stop_propagation kept tab.select out
    await settle(page);
    expect(await page.locator('[data-gk-id="tab-crosbox/t1"]').count()).toBe(0);
    let from = (await spike(page, "s.calls")).length;
    await page.locator('[data-gk-id="tab-crosbox/t3"]').click({ button: "right" });
    expect((await spike(page, "s.calls")).slice(from)).toEqual([{ fn: "openOverlay", id: `overlay-${from}`,
      spec: { mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: "crosbox/t3", space: "crosbox/s1" } } } }]);
    from = (await spike(page, "s.calls")).length;
    await page.locator('[data-gk-id="tab-crosbox/t4"]').dblclick();
    expect(await runs(page, from)).toContainEqual(["tab.rename", { id: "crosbox/t4" }]);
    await settle(page);
    from = (await spike(page, "s.calls")).length;
    await page.mouse.move(700, 25);
    await page.mouse.wheel(0, 100); // down: the next tab, one per notch
    await page.waitForTimeout(150);
    await page.mouse.wheel(0, -100);
    await settle(page);
    expect(await runs(page, from)).toEqual([["tab.next", {}], ["tab.prev", {}]]);
    from = (await spike(page, "s.calls")).length;
    await page.locator('[data-gk-id="tab-new"]').click();
    expect((await spike(page, "s.calls")).slice(from)[0].spec).toEqual({ mod: "new-menu", kind: "popup", width: 250, height: 512 });
  });

  test("Files opens the panel and is remembered per space, in the mod's own storage", async () => {
    const { page } = await open("tabs");
    await page.locator('[data-gk-id="panel-files"]').click();
    expect(await runs(page)).toEqual([["layout.select", { stack: "panel-body", child: "files" }], ["layout.show", { id: "panel" }]]);
    await settle(page);
    expect(await style(page, "panel-files", "background-color")).toBe("rgba(255, 255, 255, 0.055)"); // hovered: t.hover #ffffff0e
    await page.mouse.move(700, 300);
    expect(await style(page, "panel-files", "background-color")).toBe("rgba(255, 255, 255, 0.09)"); // selected: t.selected #ffffff17
    const stored = await page.evaluate(() => ({ ...localStorage }));
    expect(stored).toEqual({ "mod:sheet-tabs:panels": JSON.stringify({ "crosbox/s1": "files" }) });
    // A same-origin iframe is not a store of its own: it sees the page's.
    const iframe = await page.evaluate(async () => {
      const f = document.createElement("iframe");
      document.body.append(f);
      return f.contentWindow!.localStorage.getItem("mod:sheet-tabs:panels");
    });
    expect(iframe).toBe(JSON.stringify({ "crosbox/s1": "files" }));
    await page.screenshot({ path: join(SHOTS, "sheet-tabs-files.png"), clip: { x: 0, y: 0, width: 1280, height: 120 } });
  });

  test("a hidden sidebar brings the restore button and the left margin", async () => {
    const { page } = await open("tabs");
    await spike(page, `s.change("layout", (m) => { m.layout.children[0].hidden = true; })`);
    await settle(page);
    expect(await runs(page)).toEqual([["layout.show", { id: "sheet-left-margin" }]]);
    expect(await page.locator('[aria-label="Show sidebar"]').count()).toBe(1);
    await page.screenshot({ path: join(SHOTS, "sheet-tabs-sidebar-hidden.png"), clip: { x: 0, y: 0, width: 1280, height: 120 } });
    const from = (await spike(page, "s.calls")).length;
    await page.locator('[aria-label="Show sidebar"]').click();
    expect(await runs(page, from)).toEqual([
      ["layout.resize", { id: "sidebar", px: 268 }], ["layout.show", { id: "sidebar" }], ["layout.hide", { id: "sheet-left-margin" }]]);
  });

  test("a narrow row drops the labels and squeezes the active tab (on_size_change, cx.notify)", async () => {
    const { page } = await open("tabs", 520, 400);
    await settle(page);
    expect((await box(page, "sheet-tab-row")).width).toBe(252);
    expect(await page.locator('[data-gk-id="panel-files"]').innerText()).toBe(""); // icon only
    expect(await page.locator('[data-gk-id="panel-files"]').getAttribute("title")).toBe("Files");
    expect(await page.locator('[data-gk-id="close-crosbox/t1"]').count()).toBe(0); // squeezed: no ×
    // The active tab is kept in view (ScrollHandle.scroll_to_item) when it is the last.
    await page.locator('[data-gk-id="tab-scroll"]').evaluate((n) => (n.scrollLeft = 0));
    await spike(page, `s.change("spaces", (m) => { for (const t of m.spaces[0].tabs) t.active = t.id === "crosbox/t4"; })`);
    await settle(page);
    const area = await box(page, "tab-scroll");
    const tab = await box(page, "tab-crosbox/t4");
    expect(tab.x + tab.width).toBeLessThanOrEqual(area.x + area.width + 0.5);
    await page.mouse.move(300, 30); // Scrollbar.horizontal shows on hover, over the overflowing tabs
    await settle(page);
    const thumb = page.locator('[data-gk-id="tab-scroll"] + div > div');
    expect(await thumb.evaluate((n) => [getComputedStyle(n.parentElement!).display, n.style.opacity])).toEqual(["block", "1"]);
    await page.screenshot({ path: join(SHOTS, "sheet-tabs-narrow.png") });
  });
});

describe("confirm", () => {
  test("renders as the app's 380 px dialog, focused", async () => {
    const { page, violations, errors } = await open("confirm");
    await page.waitForSelector('[data-gk-id="confirm"]');
    await settle(page);
    const theme = await spike(page, "s.theme");
    const body = (await page.locator("[data-overlay]").boundingBox())!;
    expect(body.width).toBe(380);
    expect(body.height).toBeLessThan(720 * 0.85); // as tall as its content
    const root = await box(page, "confirm");
    expect(root.height).toBeCloseTo(body.height - 2, 0); // the body's 1 px border
    expect(await style(page, "confirm", "padding")).toBe("18px");
    expect(await style(page, "confirm", "background-color")).toBe(rgb(theme.popover));
    expect((await box(page, "yes")).height).toBe(32);
    expect((await box(page, "no")).height).toBe(32);
    expect(await style(page, "yes", "background-color")).toBe(rgb(theme.solid));
    expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.gkId)).toBe("confirm");
    await page.screenshot({ path: join(SHOTS, "confirm.png") });
    await page.locator('[data-gk-id="yes"]').hover();
    await page.screenshot({ path: join(SHOTS, "confirm-hover.png"), clip: { x: body.x - 10, y: body.y - 10, width: body.width + 20, height: body.height + 20 } });
    expect(await style(page, "yes", "opacity")).toBe("0.88");
    expect(violations).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("Enter runs the command and closes; the tab row follows the model", async () => {
    const { page } = await open("confirm");
    await page.waitForSelector('[data-gk-id="confirm"]');
    const confirmRenders = await spike(page, "s.copies.confirm.renders");
    await page.keyboard.press("Enter");
    const calls = (await spike(page, "s.calls")).map((c: any) => c.fn === "run" ? [c.name, c.args] : [c.fn, c.id]);
    expect(calls).toEqual([["closeOverlay", "overlay-confirm"], ["tab.close", { id: "crosbox/t1" }]]);
    await settle(page);
    expect(await page.locator('[data-gk-id="confirm"]').count()).toBe(0);
    expect(await page.locator('[data-gk-id="tab-crosbox/t1"]').count()).toBe(0);
    expect(await spike(page, "s.copies.confirm.renders")).toBe(confirmRenders); // it read no spaces: not re-rendered
  });

  test("Esc, Cancel and a click beside it close without running; Confirm runs", async () => {
    for (const [how, ran] of [["Escape", false], ["no", false], ["scrim", false], ["yes", true]] as const) {
      const { page } = await open("confirm");
      await page.waitForSelector('[data-gk-id="confirm"]');
      if (how === "Escape") await page.keyboard.press("Escape");
      else if (how === "scrim") await page.mouse.click(40, 600);
      else await page.locator(`[data-gk-id="${how}"]`).click();
      await settle(page);
      expect(await page.locator('[data-gk-id="confirm"]').count()).toBe(0);
      expect(await runs(page)).toEqual(ran ? [["tab.close", { id: "crosbox/t1" }]] : []);
      await page.close();
    }
  });
});

describe("the kit against GPUI's rules", () => {
  test("text lines are phi (1.618) high; truncate() is inherited; cx.notify re-renders; a missing method throws", async () => {
    const { page } = await open("probe");
    await page.waitForTimeout(120);
    expect((await box(page, "lh-13")).height).toBeCloseTo(13 * 1.618, 1);
    expect((await box(page, "lh-16")).height).toBeCloseTo(16 * 1.618, 1); // ShellRoot's md text size, 16 px
    for (const id of ["tr-own", "tr-inherited", "tr-flex"]) {
      expect((await box(page, id)).width).toBe(90);
      const span = page.locator(`[data-gk-id="${id}"] span`).first();
      expect(await span.evaluate((n) => [getComputedStyle(n).textOverflow, n.scrollWidth > n.clientWidth])).toEqual(["ellipsis", true]);
    }
    expect(await page.locator('[data-gk-id="count"]').innerText()).toBe("clicks 0 ticks 1"); // timer.after + notify
    await page.locator('[data-gk-id="count"]').click();
    await page.locator('[data-gk-id="count"]').click();
    await settle(page);
    expect(await page.locator('[data-gk-id="count"]').innerText()).toBe("clicks 2 ticks 1");
    expect(await spike(page, "s.errors()")).toEqual(["Error: gpui-kit (DOM subset): text_xs() is not implemented"]);
    await page.screenshot({ path: join(SHOTS, "kit-probe.png"), clip: { x: 0, y: 0, width: 400, height: 160 } });
  });

  test("v_virtual_list builds the rows on screen only, places them by size, and keeps its scroll across renders", async () => {
    const { page, errors } = await open("probe");
    const list = page.locator('[data-gk-id="vl"]');
    const drawn = () => list.evaluate((n) => [...n.firstElementChild!.children].map((c) => (c as HTMLElement).innerText));
    expect(await list.evaluate((n) => [n.clientHeight, n.scrollHeight])).toEqual([200, 20_000]);
    expect(await drawn()).toEqual(Array.from({ length: 11 }, (_, i) => `row ${i}`)); // 200 px of 20 px rows, and the one under the edge
    expect(await list.evaluate((n) => (n.firstElementChild!.children[3] as HTMLElement).style.top)).toBe("60px");
    await list.evaluate((n) => (n.scrollTop = 5000));
    await page.waitForFunction(() => document.querySelector('[data-gk-id="vl"]')!.firstElementChild!.firstElementChild!.textContent === "row 250");
    expect((await drawn()).at(-1)).toBe("row 260");
    // A render of the mod (cx.notify) builds the list again where it was.
    await spike(page, "(s.copies.VirtualRows.cx.notify(), 0)");
    await settle(page);
    expect(await spike(page, "s.copies.VirtualRows.view.renders")).toBe(2);
    expect(await list.evaluate((n) => n.scrollTop)).toBe(5000);
    expect((await drawn())[0]).toBe("row 250");
    // The Scrollbar of the same id drives it.
    expect(await page.locator('[data-gk-id="vl-box"] [data-gk-mode], [data-gk-id="vl-box"] > div:last-child').count()).toBeGreaterThan(0);
    expect(errors.filter((e) => !e.includes("mod Missing"))).toEqual([]); // the Missing probe fails on purpose
  });

  test("the read-only Editor: numbered lines, golden-ratio rows, semantic colors, Ctrl+A copies all", async () => {
    const { page, errors } = await open("probe");
    const ed = page.locator('[data-gk-id="code-box"] .gk-editor');
    await page.waitForFunction(() => document.querySelector(".gk-editor div[data-gk-line]"));
    const rows = await ed.evaluate((n) => [...n.querySelectorAll("[data-gk-line]")].map((r) => [(r as HTMLElement).style.top, (r as HTMLElement).style.height]));
    expect(rows[1]).toEqual(["21px", "21px"]); // round(13 × 1.618)
    expect(rows.length).toBeLessThan(20); // 160 px of 100 lines: those on screen and a few more
    const nums = await ed.evaluate((n) => [...n.querySelectorAll("div[style*='sticky'] > div")].map((d) => [d.textContent, getComputedStyle(d).color]));
    expect(nums[0]![0]).toBe("1");
    expect(nums[0]![1]).toBe("rgb(17, 17, 17)"); // the cursor's line: the foreground
    expect(nums[1]![1]).not.toBe(nums[0]![1]); // the others: muted
    const color = (text: string) => ed.locator("span", { hasText: new RegExp(`^\\s*${text.replace(/[()+]/g, "\\$&")}$`) }).first().evaluate((n) => getComputedStyle(n).color);
    expect(await color("export")).toBe("rgb(170, 0, 170)"); // keyword
    expect(await color("f")).toBe("rgb(0, 0, 170)"); // function, after `function` (syntect's JavaScript reads `export function f(` with no `async` as a call)
    expect(await color("one")).toBe("rgb(136, 136, 136)"); // comment; its `//` is punctuation, plain, as in herdr-app
    expect(await color("s")).toBe("rgb(0, 170, 0)"); // string; its quotes are punctuation, plain
    expect(await color("42")).toBe("rgb(170, 0, 0)"); // number
    expect(await color("A")).toBe("rgb(170, 170, 0)"); // type, after `class`
    expect(await ed.locator("span", { hasText: /^B$/ }).count()).toBe(0); // plain after `extends`, as syntect's JavaScript has it
    expect(await color("+")).toBe("rgb(86, 182, 194)"); // operator: syntax.rs's default, as the mod sets none
    expect(await ed.evaluate((n) => getComputedStyle(n).fontFamily)).toBe("monospace");
    // The indent is kept; typing changes nothing; Ctrl+A then copy gives the whole text.
    expect(await ed.locator('[data-gk-line="1"]').innerText()).toBe("  // one");
    await ed.click();
    await page.keyboard.type("zz");
    expect(await ed.innerText()).not.toContain("zz");
    const copied = await ed.evaluate((n) => {
      n.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }));
      const data = new DataTransfer();
      n.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData("text/plain");
    });
    expect(copied.split("\n")).toHaveLength(100);
    expect(copied.startsWith("export async function f(x) {\n  // one")).toBe(true);
    // Scrolled to the end, the last lines are drawn.
    await ed.evaluate((n) => { const s = n.firstElementChild as HTMLElement; s.scrollTop = s.scrollHeight; });
    await page.waitForFunction(() => [...document.querySelectorAll(".gk-editor [data-gk-line]")].some((r) => r.textContent === "const v94 = 94;"));
    expect(errors.filter((e) => !e.includes("mod Missing"))).toEqual([]);
  });

  test("text keeps its spaces; a host call's await resumes as the copy; localeCompare is QuickJS's", async () => {
    const { page } = await open("probe");
    const lead = page.locator('[data-gk-id="sp-lead"] span');
    expect(await lead.evaluate((n) => getComputedStyle(n).whiteSpace)).toBe("pre-wrap");
    expect(await lead.evaluate((n) => n.textContent)).toBe("    four");
    expect(await page.locator('[data-gk-id="sp-trunc"] span').evaluate((n) => [getComputedStyle(n).whiteSpace, getComputedStyle(n).textOverflow])).toEqual(["pre", "ellipsis"]);
    await page.waitForFunction(() => document.querySelector('[data-gk-id="rs"]')?.textContent?.includes(","));
    expect(await page.locator('[data-gk-id="rs"]').innerText()).toBe("mine,mine,");
    // Code point order, as QuickJS compares without locale data: upper case first.
    expect(await page.evaluate(() => ["package.json", "README.md", "docs", "Zeta", "éa", "eb"].sort((a, b) => a.localeCompare(b)))).toEqual(["README.md", "Zeta", "docs", "eb", "package.json", "éa"]);
  });
});

describe("the IWA's policy", () => {
  test("an inline import map is refused, so the bare imports are mapped at build time", async () => {
    const page = await browser.newPage();
    const violations: string[] = [];
    page.on("console", (m) => m.type() === "error" && violations.push(m.text()));
    await page.goto(`${origin}/importmap.html`);
    await page.waitForFunction(() => document.body?.dataset.importmap);
    expect(await page.evaluate(() => document.body.dataset.importmap)).toStartWith("failed");
    expect(violations.some((v) => v.includes("Content Security Policy"))).toBe(true);
  });
});

test.if(existsSync(join(herdrApp, "defaults/mods")))("the mods are herdr-app's, byte for byte", () => {
  const home = join(import.meta.dir, "fixtures/home");
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]);
  const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
  for (const f of walk(home)) expect([relative(home, f), sha(f)]).toEqual([relative(home, f), sha(join(herdrApp, "defaults", relative(home, f)))]);
});
