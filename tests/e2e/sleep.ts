// What happens around sleep: the lid closes (the page is hidden and frozen,
// its socket carries nothing), time passes, the lid opens. Three cases:
//   short     the socket survives the sleep;
//   network   the network changed during the sleep: the socket is gone;
//   silent    the socket died without a word (packets dropped for good).
// In each, the owner types right after waking. The line must reach the
// target exactly once, and the time to a working terminal is reported.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/sleep.ts [--sleep-seconds N] [--json out.json]

import { writeFileSync } from "node:fs";
import type { Page } from "playwright";
import { log, openApp, setFrozen, setHidden, startRig, STEP, watch, type Rig } from "./harness.ts";

const argv = process.argv.slice(2);
const opt = (name: string, fallback: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1]! : fallback);
const sleepSeconds = Number(opt("--sleep-seconds", "20"));
const jsonOut = argv.includes("--json") ? opt("--json", "") : undefined;

const rig = await startRig();
const problems: string[] = [];
const results: Array<Record<string, string | number | boolean>> = [];
let failed = false;

async function typeLine(page: Page, text: string): Promise<void> {
  await page.locator(".wterm, [data-terminal], canvas, .terminal").first().click({ timeout: 2000 }).catch(() => {});
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

async function count(rig: Rig, hc: Awaited<ReturnType<Rig["fixture"]>>["hc"], terminal: string, needle: string): Promise<number> {
  const screen = await hc.call("terminal.read", { terminal, lines: 200 }, { timeoutMs: STEP });
  const text = JSON.stringify(screen);
  return text.split(`got:${needle}`).length - 1;
}

try {
  const fx = await rig.fixture();
  // Echoes each line it reads as got:<line>, so a doubled line shows twice.
  const term = await fx.hc.call(
    "terminal.run",
    { argv: ["/bin/sh", "-c", "stty -echo 2>/dev/null; while IFS= read -r l; do echo \"got:$l\"; done"], name: "sleep-term" },
    { timeoutMs: STEP },
  );
  const page = await rig.browser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);
  await openApp(rig, page, "sleep-term");
  await page.getByText("sleep-term", { exact: false }).first().click();
  await page.waitForTimeout(1000);

  // A baseline: typing works and arrives once.
  await typeLine(page, "baseline");
  await page.waitForFunction(() => document.body.innerText.includes("got:baseline"), null, { timeout: STEP });
  if ((await count(rig, fx.hc, term.address, "baseline")) !== 1) problems.push("baseline: not exactly once");
  log("baseline typed once");

  for (const kind of ["short", "network", "silent"] as const) {
    const socketsBefore = rig.traffic.sockets;
    // the lid closes
    await setHidden(page, true);
    rig.stall(kind === "silent");
    await setFrozen(page, true);
    if (kind === "network") rig.dropAll();
    log(`${kind}: asleep for ${sleepSeconds} s`);
    await Bun.sleep(sleepSeconds * 1000);
    // the lid opens
    if (kind === "short") rig.unstall();
    await setFrozen(page, false);
    await setHidden(page, false);
    const woke = performance.now();
    const line = `${kind}-${Math.random().toString(36).slice(2, 7)}`;
    await typeLine(page, line);
    let ms = -1;
    try {
      await page.waitForFunction((l) => document.body.innerText.includes(`got:${l}`), line, { timeout: 90_000 });
      ms = Math.round(performance.now() - woke);
    } catch {
      problems.push(`${kind}: the line typed after waking never arrived`);
    }
    await page.waitForTimeout(3000); // time for a duplicate to show, if there is one
    const times = await count(rig, fx.hc, term.address, line);
    const newSockets = rig.traffic.sockets - socketsBefore;
    const row = { case: kind, msToTypedLine: ms, typedTimes: times, newSockets, openSockets: rig.traffic.open };
    results.push(row);
    log(`${kind}: ${JSON.stringify(row)}`);
    if (times !== 1) problems.push(`${kind}: the typed line arrived ${times} times`);
    // A frozen page's clock keeps running (a real suspend's does not), so past the 15 s keepalive's 30 s
    // limit and hc's 45 s heartbeat timeout the app rightly replaces a link it cannot prove; only a sleep
    // shorter than that must keep its socket.
    if (kind === "short" && sleepSeconds < 30 && newSockets !== 0) problems.push("short: a surviving socket was replaced");
    if (rig.traffic.open !== 1) problems.push(`${kind}: ${rig.traffic.open} sockets open afterwards, want 1`);
  }

  await fx.hc.call("terminal.kill", { terminal: term.address }, { timeoutMs: STEP }).catch(() => {});
  fx.close();
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
} finally {
  await rig.stop();
}
console.table(results);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ sleepSeconds, results, problems }, null, 2));
for (const p of problems) console.log(`problem: ${p.slice(0, 300)}`);
console.log(failed || problems.length ? "sleep: FAIL" : "sleep: PASS");
process.exit(failed || problems.length ? 1 : 0);
