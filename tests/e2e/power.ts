// What the app costs while it sits there: main-thread time and SSH traffic
// per second, in four states (visible or hidden, an idle or a streaming
// terminal selected). The numbers are for comparing builds and settings, not
// battery life: headless Chromium does not throttle a hidden page's timers
// the way a real hidden window is throttled, so hidden costs read high.
// The two terminals are spaces' shells on the machine: one at its prompt,
// one running a loop the test types there.
//
// With `--query '&idleDetachMs=2000'` the streaming terminal lets go of its
// stream 2 s after its space is no longer shown (deviation 15), so the idle
// rows read what an idle window costs once a background terminal is detached.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/power.ts [--seconds N] [--json out.json] [--query '&x=y']

import { writeFileSync } from "node:fs";
import { cpuMeter, log, newSpace, openApp, screenShows, setHidden, showSpace, startRig, STEP, typeIn, watch } from "./harness.ts";

const argv = process.argv.slice(2);
const opt = (name: string, fallback: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1]! : fallback);
const seconds = Number(opt("--seconds", "30"));
const query = opt("--query", "");
const jsonOut = argv.includes("--json") ? opt("--json", "") : undefined;

const rig = await startRig();
const problems: string[] = [];
const rows: Array<Record<string, number | string>> = [];
let failed = false;
try {
  const page = await rig.browser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);
  const machine = rig.sshd.address.split(":")[0]!;
  await openApp(rig, page, machine, query);
  const idle = await newSpace(page, machine);
  const stream = await newSpace(page, machine);
  // about 100 lines a second, as a busy agent writes
  await typeIn(page, stream.address, "i=0; while :; do i=$((i+1)); echo \"streaming line $i: the agent is writing output to the terminal\"; sleep 0.01; done\n");
  await screenShows(page, stream.address, "streaming line 5");
  const meter = await cpuMeter(page);

  async function phase(name: string, hidden: boolean, space: { id: string }): Promise<void> {
    await setHidden(page, false);
    await showSpace(page, space.id);
    await page.waitForTimeout(1000);
    if (hidden) await setHidden(page, true);
    await page.waitForTimeout(2000); // settle
    const c0 = await meter();
    const t0 = { ...rig.traffic };
    const w0 = performance.now();
    await page.waitForTimeout(seconds * 1000);
    const dt = (performance.now() - w0) / 1000;
    const c1 = await meter();
    const t1 = { ...rig.traffic };
    const row = {
      phase: name,
      cpuPct: +(((c1.task - c0.task) / 1000 / dt) * 100).toFixed(2),
      scriptPct: +(((c1.script - c0.script) / 1000 / dt) * 100).toFixed(2),
      kbDownPerS: +((t1.down - t0.down) / 1024 / dt).toFixed(2),
      kbUpPerS: +((t1.up - t0.up) / 1024 / dt).toFixed(2),
      msgsUpPerS: +((t1.messagesUp - t0.messagesUp) / dt).toFixed(2),
      sockets: t1.open,
    };
    rows.push(row);
    log(`${name}: ${JSON.stringify(row)}`);
  }

  await phase("visible, idle terminal", false, idle);
  await phase("visible, streaming terminal", false, stream);
  await phase("hidden, streaming terminal", true, stream);
  await phase("hidden, idle terminal", true, idle);
  if (query.includes("idleDetachMs")) {
    // Deviation 15: with the streaming space not shown, its view has let go of its stream.
    for (const r of rows.filter((r) => String(r.phase).endsWith("idle terminal"))) {
      if (Number(r.kbDownPerS) > 2) problems.push(`${r.phase}: ${r.kbDownPerS} KB/s down, want the streaming terminal detached`);
    }
  }
  if (query.includes("hiddenReleaseMs")) {
    await phase("hidden, after release", true, stream);
    if (rows.at(-1)!.sockets !== 0) problems.push("the connection was not let go while hidden");
    // shown again: the window reconnects to the in-app core and reattaches
    await setHidden(page, false);
    const t = performance.now();
    const shown = await showSpace(page, stream.id);
    const was = (await rig.fixture()).hc;
    const before = JSON.stringify(await was.call("terminal.read", { terminal: shown.slice(machine.length + 1), lines: 1 }, { timeoutMs: STEP })).match(/streaming line (\d+)/)?.[1];
    was.close();
    await screenShows(page, shown, `streaming line ${Number(before ?? 0) + 50}`);
    await page.waitForTimeout(500);
    log(`shown again: ${rig.traffic.open} socket(s), output flowing ${(performance.now() - t).toFixed(0)} ms after`);
    if (rig.traffic.open !== 1) problems.push(`after showing again: ${rig.traffic.open} sockets, want 1`);
  }
  await setHidden(page, false);
  await typeIn(page, await showSpace(page, stream.id), "\x03");
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
} finally {
  await rig.stop();
}
console.table(rows);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ seconds, query, rows, problems }, null, 2));
for (const p of problems) console.log(`problem: ${p.slice(0, 300)}`);
process.exit(failed || problems.length ? 1 : 0);
