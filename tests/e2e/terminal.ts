// A pane's terminal beyond typing and output, in the test build:
// - touch, as on a Chromebook's touch screen (a fine primary pointer, the
//   touchpad; touches through Chromium's own pipeline, CDP
//   Input.dispatchTouchEvent): a one-finger swipe pans the normal screen's
//   history and turns the wheel on the alternate screen, which a program
//   tracking the mouse hears;
// - the scrollbar (`pane_scrollbars`): drawn over the grid, the browser's own
//   hidden; dragging the thumb to the top shows the oldest row;
// - `terminal_scroll_speed` 3 moves the history three times as far a notch;
// - `copy_on_select`: a mouse drag over text puts it on the clipboard;
// - Ctrl over a URL underlines it, and Ctrl+click opens it in a new tab;
// - the find bar (ctrl-shift-f): a count, Enter to the newest match, marks,
//   Escape closes it and the terminal has the keyboard again.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/terminal.ts

import { mkdirSync } from "node:fs";
import type { Page } from "playwright";
import { log, newSpace, openApp, screenShows, startRig, STEP, typeIn, watch } from "./harness.ts";

interface Point {
  x: number;
  y: number;
}

/** A one-finger swipe from `a` to `b` in even moves, each awaited as a finger's lands after the last. */
async function swipe(page: Page, a: Point, b: Point, steps = 12): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const t0 = Date.now() / 1000;
  const at = (i: number) => t0 + 0.4 * (i / steps);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [a], timestamp: at(0) });
  for (let i = 1; i <= steps; i++) {
    const p = { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [p], timestamp: at(i) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: at(steps) });
  await cdp.detach();
}

async function until<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean, timeout = STEP): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`${what}: last ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

mkdirSync("dist/herdr-e2e-shots", { recursive: true });
const rig = await startRig();
const problems: string[] = [];
let failed = false;
try {
  const page = await rig.browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: rig.origin });
  watch(page, problems);
  log(`primary pointer fine: ${await page.evaluate(() => matchMedia("(pointer: fine)").matches)}`);
  const machine = rig.sshd.address.split(":")[0]!;
  await openApp(rig, page, machine);
  const { address } = await newSpace(page, machine);
  const term = page.locator(`[data-terminal="${address}"]`);
  const holder = term.locator("xpath=..");
  const scroll = () => term.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight, native: el.offsetWidth - el.clientWidth }));
  const setSettings = (s: Record<string, unknown>) =>
    page.evaluate((s) => {
      const home = (Reflect.get(window, "herdrWindow") as any).app.home;
      const now = JSON.parse(home.read("settings.json") ?? "{}");
      home.put("settings.json", JSON.stringify({ ...now, ...s }));
    }, s);

  await typeIn(page, address, "seq 1 400; echo https://example.com/herdr-link-test; echo seq-done\n");
  await screenShows(page, address, "seq-done");
  await page.waitForTimeout(300);
  const b = (await term.boundingBox())!;
  const mid = { x: b.x + b.width / 2, y: b.y + b.height * 0.3 };

  // Touch: the normal screen pans.
  const before = await scroll();
  if (before.max <= 0) throw new Error("the terminal has no scrollback");
  await swipe(page, mid, { x: mid.x, y: b.y + b.height * 0.8 });
  await page.waitForTimeout(500);
  const panned = await scroll();
  log(`touch, normal screen: top ${before.top} → ${panned.top}`);
  if (!(panned.top < before.top - 50)) throw new Error("a swipe down did not pan the history");
  if ((await page.evaluate(() => getSelection()?.toString() ?? "")) !== "") throw new Error("a swipe selected text");

  // The scrollbar: the browser's own is hidden; the thumb dragged to the top shows the oldest row.
  if (before.native !== 0) throw new Error(`the browser's scrollbar takes ${before.native} px`);
  const thumb = holder.locator("[data-scrollbar-thumb]");
  await until("the scrollbar's thumb", () => thumb.isVisible(), (v) => v);
  const tb = (await thumb.boundingBox())!;
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  await page.mouse.down();
  await page.mouse.move(tb.x + tb.width / 2, b.y - 50, { steps: 8 });
  await page.mouse.up();
  const dragged = await scroll();
  log(`scrollbar: thumb ${Math.round(tb.height)} px; dragged to the top, scrollTop ${dragged.top}`);
  if (dragged.top > 2) throw new Error("dragging the thumb to the top did not reach the oldest row");

  // terminal_scroll_speed: a notch at 1, then at 3, from the middle of the history.
  const notch = async () => {
    await term.evaluate((el) => (el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2)));
    const from = (await scroll()).top;
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.wheel(0, 100);
    await page.waitForTimeout(300);
    return (await scroll()).top - from;
  };
  const one = await notch();
  await setSettings({ terminal_scroll_speed: 3 });
  await page.waitForTimeout(500);
  const three = await notch();
  await setSettings({ terminal_scroll_speed: 1 });
  log(`scroll speed: a notch moves ${one} px at 1, ${three} px at 3`);
  if (!(one > 0 && Math.abs(three - 3 * one) <= 3)) throw new Error("terminal_scroll_speed 3 did not scroll three times as far");

  // The URL row in view, for the selection and the link.
  await term.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await page.waitForTimeout(300);
  const urlAt = await term.evaluate((el) => {
    const row = [...el.querySelectorAll(".term-row")].find((r) => r.textContent?.includes("https://example.com/herdr-link-test"))!;
    const box = row.getBoundingClientRect();
    const cell = parseFloat(el.style.getPropertyValue("--term-cell-width"));
    const col = row.textContent!.indexOf("https://");
    return { y: box.top + box.height / 2, x0: box.left + (col + 0.5) * cell, x1: box.left + (col + 19.2) * cell, cell };
  });

  // copy_on_select: a drag over "https://example.com" puts it on the clipboard.
  await page.evaluate(() => navigator.clipboard.writeText("before"));
  await page.mouse.move(urlAt.x0, urlAt.y);
  await page.mouse.down();
  await page.mouse.move(urlAt.x1, urlAt.y, { steps: 6 });
  await page.mouse.up();
  const copied = await until("the clipboard after a selection", () => page.evaluate(() => navigator.clipboard.readText()), (t) => t !== "before");
  log(`copy on select: ${JSON.stringify(copied)}`);
  if (copied !== "https://example.com") throw new Error("the selection did not reach the clipboard");
  await page.mouse.click(mid.x, mid.y);

  // Links: Ctrl over the URL underlines it; Ctrl+click opens it in a new tab.
  await page.mouse.move(urlAt.x0 + 3 * urlAt.cell, urlAt.y);
  await page.keyboard.down("Control");
  await page.mouse.move(urlAt.x0 + 4 * urlAt.cell, urlAt.y);
  await until("the link's underline", () => holder.locator("[data-link-underline]").count(), (n) => n > 0);
  const popup = page.context().waitForEvent("page", { timeout: STEP });
  await page.mouse.click(urlAt.x0 + 4 * urlAt.cell, urlAt.y);
  const opened = await popup;
  await page.keyboard.up("Control");
  log(`link: Ctrl+click opened ${opened.url()}`);
  if (!opened.url().startsWith("https://example.com/herdr-link-test")) throw new Error(`Ctrl+click opened ${opened.url()}`);
  await opened.close();
  if ((await holder.locator("[data-link-underline]").count()) !== 0) throw new Error("the underline stayed without Ctrl");

  // The find bar.
  await term.click();
  await page.keyboard.press("Control+Shift+F");
  const bar = holder.locator("[data-find-bar]");
  await until("the find bar", () => bar.isVisible(), (v) => v);
  await page.keyboard.type("herdr-link");
  const count = holder.locator("[data-find-count]");
  const label = await until("the count", () => count.innerText(), (t) => /matches$/.test(t));
  await page.keyboard.press("Enter");
  const chosen = await until("the chosen match", () => count.innerText(), (t) => /^1 \/ \d+$/.test(t));
  const marks = await holder.locator('[data-find-match="current"]').count();
  await page.screenshot({ path: "dist/herdr-e2e-shots/terminal-find.png" });
  log(`find: "${label}", then "${chosen}"; ${marks} current mark(s)`);
  if (marks === 0) throw new Error("the chosen match is not marked");
  await page.keyboard.press("Escape");
  await until("the find bar closed", () => bar.isVisible(), (v) => !v);
  const back = await page.evaluate(() => document.activeElement?.closest(".herdr-terminal") !== null);
  if (!back) throw new Error("the terminal did not take the keyboard back");

  // Touch on the alternate screen, with SGR mouse tracking: `cat -v` echoes each wheel report.
  await typeIn(page, address, "clear; printf '\\033[?1049h\\033[?1000h\\033[?1006h'; cat -v\n");
  await page.waitForTimeout(800);
  await swipe(page, mid, { x: mid.x, y: b.y + b.height * 0.6 });
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
  const shown = await until("a wheel report", () => term.evaluate((el) => el.textContent ?? ""), (t) => t.includes("^[[<64;"));
  log(`touch, alternate screen: ${shown.split("^[[<64;").length - 1} wheel-up reports`);
  if (await holder.locator("[data-scrollbar-thumb]").isVisible()) throw new Error("the scrollbar shows on the alternate screen");
  await page.keyboard.press("Control+C");
  await typeIn(page, address, "printf '\\033[?1000l\\033[?1006l\\033[?1049l'\n");
  log("terminal: ok");
} catch (e) {
  failed = true;
  log(`FAILED: ${(e as Error).stack ?? e}`);
} finally {
  if (problems.length) log(`page problems:\n${problems.join("\n")}`);
  await rig.stop();
}
process.exit(failed || problems.length ? 1 : 0);
