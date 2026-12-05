// Away from the Chromebook and back: after each way of being away, the
// shown terminal must show live output again, without restarting the app.
// The space's shell prints a tick every second (`tick<unix seconds>`), and
// a case passes once the view shows a tick from after the wake.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/away.ts [--only name,name] [--json out.json]

import { writeFileSync } from "node:fs";
import type { Page } from "playwright";
import { log, newSpace, openApp, screenOf, setFrozen, setHidden, startRig, typeIn, watch } from "./harness.ts";

const argv = process.argv.slice(2);
const opt = (name: string, fallback: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1]! : fallback);
const only = argv.includes("--only") ? new Set(opt("--only", "").split(",")) : null;
const jsonOut = argv.includes("--json") ? opt("--json", "") : undefined;
/** The window lets go of its connections after this long hidden (a test build's ?hiddenReleaseMs=). */
const RELEASE_MS = 1500;

const rig = await startRig();
const problems: string[] = [];
const results: Array<Record<string, string | number | boolean>> = [];
let failed = false;

const lastTick = async (page: Page, address: string): Promise<number> => {
  const ticks = [...(await screenOf(page, address)).matchAll(/tick(\d{10})/g)].map((m) => Number(m[1]));
  return ticks.length ? Math.max(...ticks) : 0;
};

/** Waits until the view shows a tick from `since` (unix seconds) or later; resolves ms waited, or -1. */
async function live(page: Page, address: string, since: number, timeout = 90_000): Promise<number> {
  const t0 = performance.now();
  while (performance.now() - t0 < timeout) {
    if ((await lastTick(page, address)) >= since) return Math.round(performance.now() - t0);
    await page.waitForTimeout(250);
  }
  return -1;
}

/** The shown view's notice of why no output comes ("" when hidden). */
const noticeOf = (page: Page): Promise<string> =>
  page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".herdr-terminal-notice")].find((n) => n.isConnected && n.style.display !== "none")?.textContent ?? "");

type Away = { name: string; run(page: Page): Promise<void> };
const cases: Away[] = [
  {
    name: "hidden-released",
    async run(page) {
      await setHidden(page, true);
      await page.waitForTimeout(RELEASE_MS + 2500);
      await setHidden(page, false);
    },
  },
  {
    // The lid opens with the window released, before Wi-Fi is back: the first dials fail.
    name: "hidden-released-offline",
    async run(page) {
      await setHidden(page, true);
      await page.waitForTimeout(RELEASE_MS + 2500);
      rig.offline(true);
      await setHidden(page, false);
      await page.waitForTimeout(3000);
      // Meanwhile the view says so, as herdr-app's does.
      const notice = await noticeOf(page);
      if (notice !== "[reconnecting to core…]") problems.push(`hidden-released-offline: the view's notice says ${JSON.stringify(notice)} while its machine is down`);
      rig.offline(false);
    },
  },
  {
    // The same, but a connect gets no answer at all (into a VPN not up yet) until the network is back, 25 s later.
    name: "hidden-released-hang",
    async run(page) {
      await setHidden(page, true);
      await page.waitForTimeout(RELEASE_MS + 2500);
      rig.offline(true, true);
      await setHidden(page, false);
      await page.waitForTimeout(25_000);
      rig.offline(false);
    },
  },
  {
    name: "frozen-short",
    async run(page) {
      await setFrozen(page, true);
      await Bun.sleep(5000);
      await setFrozen(page, false);
    },
  },
  {
    // Lid closed (hidden, frozen), the connection dead without a word; it opens.
    name: "frozen-silent",
    async run(page) {
      await setHidden(page, true);
      rig.stall(true);
      await setFrozen(page, true);
      await Bun.sleep(20_000);
      await setFrozen(page, false);
      await setHidden(page, false);
    },
  },
  {
    // The same, with no network yet when the lid opens.
    name: "frozen-silent-offline",
    async run(page) {
      await setHidden(page, true);
      rig.stall(true);
      await setFrozen(page, true);
      await Bun.sleep(20_000);
      rig.offline(true);
      await setFrozen(page, false);
      await setHidden(page, false);
      await page.waitForTimeout(8000);
      rig.offline(false);
    },
  },
  {
    // The network changed while asleep and is not back yet at wake.
    name: "frozen-network-offline",
    async run(page) {
      await setHidden(page, true);
      await setFrozen(page, true);
      rig.dropAll();
      await Bun.sleep(5000);
      rig.offline(true);
      await setFrozen(page, false);
      await setHidden(page, false);
      await page.waitForTimeout(3000);
      rig.offline(false);
    },
  },
  {
    // Visible, the connection silently dead: the heartbeat finds it.
    name: "visible-silent",
    async run() {
      rig.stall(true);
    },
  },
  {
    // A long stall the keepalive and heartbeat give up on, then the network is back.
    name: "visible-stall-70s",
    async run(page) {
      rig.stall();
      await page.waitForTimeout(70_000);
      rig.unstall();
    },
  },
];

try {
  const page = await rig.browser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);
  page.on("console", (m) => (process.env.AWAY_DEBUG || /terminal .*attach/.test(m.text())) && log(`page ${m.type()}: ${m.text()}`));
  const machine = rig.sshd.address.split(":")[0]!;
  await openApp(rig, page, machine, `&hiddenReleaseMs=${RELEASE_MS}`);
  const { address } = await newSpace(page, machine);
  await typeIn(page, address, "while :; do date +tick%s; sleep 1; done\n");
  if ((await live(page, address, Math.floor(Date.now() / 1000), 20_000)) < 0) throw new Error("no ticks before the first case");

  for (const c of cases) {
    if (only && !only.has(c.name)) continue;
    log(`${c.name}: away`);
    const socketsBefore = rig.traffic.sockets;
    await c.run(page);
    const back = Math.floor(Date.now() / 1000) + 1;
    log(`${c.name}: back`);
    const ms = await live(page, address, back);
    const view = await page.evaluate((a) => {
      const t = (Reflect.get(window, "herdrWindow") as any).ws.terminals.get(a);
      return { stream: t?.stream?.state ?? null, ended: t?.ended ?? null, detached: t?.detached ?? null, linkUp: (Reflect.get(window, "herdrWindow") as any).link.connected };
    }, address);
    const row = { case: c.name, msToLive: ms, notice: await noticeOf(page), newSockets: rig.traffic.sockets - socketsBefore, openSockets: rig.traffic.open, ...view };
    results.push(row);
    log(`${c.name}: ${JSON.stringify(row)}`);
    if (ms >= 0 && row.notice !== "") problems.push(`${c.name}: live again, but the view still says ${row.notice}`);
    if (ms < 0) {
      log(`lines: ${await page.evaluate(() => JSON.stringify([...(Reflect.get(window, "herdrApp") as any).core.core.lines.entries()].map(([k, v]: any) => [k, v.state, v.why ?? null])))}`);
      problems.push(`${c.name}: the terminal shows no output after coming back (last tick ${await lastTick(page, address)}, want ${back})`);
      // Back to a working view for the next case, as a restart does; the loop runs on in hc.
      await page.reload();
      await page.locator("body[data-ready]").waitFor({ timeout: 30_000 });
      if ((await live(page, address, Math.floor(Date.now() / 1000), 30_000)) < 0) throw new Error(`${c.name}: no output even after a restart`);
    }
  }
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
} finally {
  await rig.stop();
}
// The relay's refusals while offline are the case, not a problem: Chrome logs each refused WebSocket.
problems.splice(0, problems.length, ...problems.filter((p) => !/__bridge.*Unexpected response code: 503/.test(p)));
console.table(results);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ results, problems }, null, 2));
for (const p of problems) console.log(`problem: ${p.slice(0, 300)}`);
console.log(failed || problems.length ? "away: FAIL" : "away: PASS");
process.exit(failed || problems.length ? 1 : 0);
