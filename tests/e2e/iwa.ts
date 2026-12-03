// The whole app in a browser, end to end, under the IWA's policy:
//   Playwright's Chromium → dist/iwa (test build) with the IWA's headers →
//   app/boot.ts → WebAssembly SSH → a same-origin relay standing in for
//   Direct Sockets → testsshd → an isolated `hc connect` → Doriterm's UI.
// The app's device key is authorized the way the owner does it: its line,
// read from the setup screen, appended to testsshd's authorized_keys.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/iwa.ts [--headed] [--shot <png>]
//
// Exits 1 on a failed step or any CSP or Trusted Types violation.

import { readFile } from "node:fs/promises";
import { log, openApp, startRig, STEP, watch } from "./harness.ts";

const argv = process.argv.slice(2);
const shot = argv.includes("--shot") ? argv[argv.indexOf("--shot") + 1] : undefined;
const rig = await startRig({ headed: argv.includes("--headed") });
const problems: string[] = [];
let failed = false;
try {
  const fx = await rig.fixture();
  const marker = `herdr-e2e-${Math.random().toString(36).slice(2, 8)}`;
  const term = await fx.hc.call("terminal.run", { argv: ["/bin/sh", "-c", `printf '%s\\n' ${marker}; exec sleep 600`], name: "e2e" }, { timeoutMs: STEP });
  log(`fixture: terminal ${term.address}`);
  const page = await rig.browser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);
  await openApp(rig, page, "e2e");
  log("Doriterm shows the target's terminal");
  await page.getByText("e2e", { exact: false }).first().click().catch(() => {});
  await page.getByText(marker).first().waitFor({ timeout: STEP }).then(
    () => log("terminal output drawn"),
    () => problems.push(`the terminal's output (${marker}) was not drawn`),
  );
  await page.waitForTimeout(1500);
  if (shot) await page.screenshot({ path: shot });
  const pinned = await page.evaluate(() => localStorage.getItem("herdr-chromeos.known-hosts"));
  if (!pinned?.includes(rig.sshd.fingerprint)) problems.push("the host key was not pinned");
  const authorized = (await readFile(rig.sshd.authorizedKeys, "utf8")).trim();
  await page.reload();
  const again = (await page.locator("code.line").textContent({ timeout: STEP }))?.trim();
  if (again === authorized) log("after a reload, the same device key (kept in IndexedDB)");
  else problems.push(`after a reload the device key changed: ${again} (authorized ${authorized})`);
  await page.close();
  await fx.hc.call("terminal.kill", { terminal: term.address }, { timeoutMs: STEP }).catch(() => {});
  fx.close();
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
} finally {
  await rig.stop();
}
for (const p of problems) console.log(`problem: ${p.slice(0, 400)}`);
console.log(failed || problems.length ? `e2e: FAIL (${problems.length} problems)` : "e2e: PASS");
process.exit(failed || problems.length ? 1 : 0);
