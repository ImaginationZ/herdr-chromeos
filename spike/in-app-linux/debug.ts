// Quick checks of linux.js in the app's test page, without the tailnet.
import { LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { load, log, skipWelcome, startRig, STEP } from "./harness.gen.ts";
const rig = await startRig({ args: LAUNCH_ARGS });
try {
  const page = await (await rig.browser.newContext()).newPage();
  page.on("console", (m) => log(`page ${m.type()}: ${m.text().slice(0, 400)}`));
  page.on("pageerror", (e) => log(`pageerror: ${e.message}`));
  await load(rig, page);
  await skipWelcome(page, STEP);
  const r = await page.evaluate(`Promise.race([new Promise((_, j) => setTimeout(() => j(new Error("timed out: " + (globalThis.dbg ?? ""))), 25000)), (async () => { const m = await import("/spike/linux.js"); ${process.argv[2] ?? ""} })()])`);
  log(`result: ${JSON.stringify(r)}`);
} finally {
  await rig.stop();
}
