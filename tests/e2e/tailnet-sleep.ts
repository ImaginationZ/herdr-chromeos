// The app's tailnet device when its connections die without a word: the
// DERP and coordination WebSockets stay open but carry nothing either way,
// and the page's UDP socket too (go/cmd/testtailnet's `stall`, the rig's
// `stall(true)`). Seen on the Pixelbook Go, 2026-12-11: after a night's
// sleep the device reconnected DERP at 10:02:34, then reached nothing until
// a new DERP connection at 10:07:20; control stayed offline until 10:22.
//
// Cases, each from a working terminal on the tailnet's peer:
//   visible   the connections die while the window is shown;
//   sleep     the window is hidden and frozen for a few seconds, and they
//             die meanwhile (a short freeze: Chrome's clock stops during a
//             real suspend, so Go's timers see little time pass);
//   reload    they die, and the app is reloaded at once (what a person
//             does when it seems stuck).
// Then a line is typed every 5 s; reported is the time until one's output
// shows, or "never" within the limit.
//
//   bun run build:ssh && node scripts/build-iwa.mjs --test && bun tests/e2e/tailnet-sleep.ts [--limit-seconds N] [--log out.txt]
//
// TAILNET_DEBUG=1 logs tailscale's lines as they come.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { root } from "../support.ts";
import { addInTerminal, load, log, screenOf, screenShows, setFrozen, setHidden, skipWelcome, spaceHere, spaceOn, startRig, STEP, typeIn, watch } from "./harness.ts";

const PEER = "tailpeer";
const argv = process.argv.slice(2);
const opt = (name: string, fallback: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1]! : fallback);
const limitMs = Number(opt("--limit-seconds", "150")) * 1000;
const logOut = opt("--log", join(root, "dist/tailnet-sleep.log"));
const debug = !!process.env.TAILNET_DEBUG;

const rig = await startRig({ args: [...LAUNCH_ARGS, "--ignore-certificate-errors"], connectSrc: "http://127.0.0.1:* ws://127.0.0.1:*" });
const tn = Bun.spawn([join(root, "dist/testtailnet"), "-ssh", rig.sshd.address, "-peer", PEER], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const lines: string[] = [];
const t0 = Date.now();
const mark = (s: string) => lines.push(`${((Date.now() - t0) / 1000).toFixed(1).padStart(7)} ${s}`);
const results: string[] = [];
let failed = false;
try {
  const reader = tn.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("testtailnet exited before it was ready");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const world = JSON.parse(text.split("\n")[0]!) as { control: string; peer: string; peerIP: string };

  const ctx = await rig.browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await ctx.newPage();
  const problems: string[] = [];
  watch(page, problems);
  page.on("console", (m) => {
    mark(`page: ${m.text().slice(0, 400)}`);
    if (debug) log(`page: ${m.text().slice(0, 300)}`);
  });
  await load(rig, page, "&tailnetLog=1");
  await skipWelcome(page, STEP);
  const here = await spaceHere(page);

  // tailscale up, signed in; the peer added by its MagicDNS name; a terminal there.
  await typeIn(page, here, `tailscale up --login-server=${world.control}\n`);
  await screenShows(page, here, "To authenticate, visit:", 3 * STEP);
  let url = "";
  for (const end = Date.now() + STEP; !url; await page.waitForTimeout(200)) {
    const joined = (await screenOf(page, here)).split("\n").map((r) => r.trim()).join("");
    url = /http:\/\/127\.0\.0\.1:\d+\/auth\/[0-9a-f]+/.exec(joined)?.[0] ?? "";
    if (Date.now() > end) throw new Error("no login URL on the screen");
  }
  if (!(await fetch(`${world.control}/test/complete?url=${encodeURIComponent(url)}`)).ok) throw new Error("sign-in failed");
  await screenShows(page, here, "Success.", 3 * STEP);
  await addInTerminal(page, { ...rig.sshd, address: `${PEER}:22` });
  const there = await spaceOn(page, PEER);
  await typeIn(page, there, "echo ready-$((6*7))\n");
  await screenShows(page, there, "ready-42");
  log("tailnet-sleep: a terminal on the peer");

  let n = 0;
  for (const kind of ["visible", "sleep", "reload"] as const) {
    await page.waitForTimeout(3000); // settled: the path chosen, keepalives running
    n++;
    mark(`=== ${kind}: the connections die`);
    if (kind === "sleep") {
      await setHidden(page, true);
      await setFrozen(page, true);
    }
    tn.stdin.write("stall\n");
    tn.stdin.flush();
    rig.stall(true);
    if (kind === "sleep") {
      await new Promise((r) => setTimeout(r, 5000));
      await setFrozen(page, false);
      await setHidden(page, false);
      mark(`=== ${kind}: woke`);
    }
    if (kind === "reload") {
      await load(rig, page, "&tailnetLog=1");
      mark(`=== ${kind}: reloaded`);
    }
    const start = Date.now();
    // A line typed into a connection that is dead without a word is lost (the core drops input to a
    // machine whose line is down, as hc does), so a new one goes every 5 s until one comes back.
    let took = -1;
    let k = 0;
    let typedAt = 0;
    for (const end = start + limitMs; Date.now() < end; await page.waitForTimeout(250)) {
      const v = await spaceOn(page, PEER);
      if (Date.now() - typedAt >= 5000) {
        k++;
        typedAt = Date.now();
        await typeIn(page, v, `echo case${n}-${kind}-try$((${k}*1))\n`);
      }
      // The command line shows `try$((k*1))`; only its output is `tryK` alone on a line.
      if (new RegExp(`^\\s*case${n}-${kind}-try\\d+\\s*$`, "m").test(await screenOf(page, v))) {
        took = Date.now() - start;
        break;
      }
    }
    const what = took < 0 ? `never within ${limitMs / 1000} s` : `${(took / 1000).toFixed(1)} s`;
    mark(`=== ${kind}: output ${what}`);
    results.push(`${kind}: ${what}`);
    log(`tailnet-sleep: ${kind}: the typed line's output after ${what}`);
    if (took < 0) {
      failed = true;
      // A fresh start for the next case: a reload brings the device back from what was kept.
      await load(rig, page, "&tailnetLog=1");
      const again = await spaceOn(page, PEER);
      await typeIn(page, again, "echo reloaded-$((8*8))\n");
      await screenShows(page, again, "reloaded-64", 3 * STEP);
    }
  }
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  writeFileSync(logOut, lines.join("\n") + "\n");
  log(`tailnet-sleep: ${results.join("; ")} (log: ${logOut})`);
  log(`tailnet-sleep: ${failed ? "FAIL" : "PASS"}`);
  void tn.stdin.end();
  await tn.exited;
  await rig.stop();
}
process.exit(failed ? 1 : 0);
