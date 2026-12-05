// The whole app in a browser, end to end, under the IWA's policy:
//   Playwright's Chromium → dist/iwa (test build) with the IWA's headers →
//   app/boot.ts → the in-app core → WebAssembly SSH → a same-origin relay
//   standing in for Direct Sockets → testsshd → an isolated `hc connect` →
//   Doriterm's UI.
// The app's device key is authorized the way the owner does it: its line,
// read from the setup screen, appended to testsshd's authorized_keys.
//
// Steps: the first run, its machine written as a Host in the app's
// ~/.ssh/config and its host key in ~/.ssh/known_hosts; a relaunch with no
// setup screen; a second machine from Add machine, a Host of its own, each
// terminal on its own machine; both connections let go while hidden and
// back when shown; a machine that stops accepting the key (its line, Try
// again); an update from 0.3.0's saved data (one machine and its pin in
// localStorage, the key in IndexedDB v1); and an update from version 2's
// (fbd586f: the machine and its pin in the core's store). Neither update
// asks about a host key: the pins move to known_hosts.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/iwa.ts [--headed] [--shot <png>]
//
// Exits 1 on a failed step or any CSP or Trusted Types violation.

import { appendFile, readFile, writeFile } from "node:fs/promises";
import type { Page } from "playwright";
import { startTestSshd, splitAddress, type Fixture } from "../support.ts";
import { knownName, log, openApp, savedCore, setHidden, setupAsked, startRig, STEP, watch, watchSetup } from "./harness.ts";

const argv = process.argv.slice(2);
const shot = argv.includes("--shot") ? argv[argv.indexOf("--shot") + 1] : undefined;
const rig = await startRig({ headed: argv.includes("--headed") });
const problems: string[] = [];
const extra: Fixture[] = [];
let failed = false;
let steps = 0;
const step = (what: string) => {
  steps++;
  log(`ok ${steps}: ${what}`);
};

/** A terminal printing `marker` on `f`'s machine, named `name`. */
async function terminal(f: Fixture, name: string) {
  const fx = await rig.fixture(f);
  const marker = `${name}-${Math.random().toString(36).slice(2, 8)}`;
  const term = await fx.hc.call("terminal.run", { argv: ["/bin/sh", "-c", `printf '%s\\n' ${marker}; exec sleep 600`], name }, { timeoutMs: STEP });
  return { fx, marker, term };
}

/** Selects the terminal by its name in the sidebar and waits for its marker on screen. */
async function shows(page: Page, name: string, marker: string): Promise<void> {
  // Each machine's terminals are in a space of their own (testsshd's folder): open spaces until the tab shows.
  const end = Date.now() + STEP;
  for (let i = 0; !(await page.getByText(name, { exact: false }).first().isVisible()); i++) {
    if (Date.now() > end) throw new Error(`no terminal ${name} in any space`);
    const spaces = page.getByText("herdr-chromeos-testsshd-", { exact: false });
    const n = await spaces.count();
    if (n > 0) await spaces.nth(i % n).click().catch(() => {});
    await page.waitForTimeout(300);
  }
  await page.getByText(name, { exact: false }).first().click().catch(() => {});
  await page.getByText(marker).first().waitFor({ timeout: STEP });
}

async function newSshd(line?: string): Promise<Fixture> {
  const f = await startTestSshd();
  extra.push(f);
  if (line) await appendFile(f.authorizedKeys, `${line}\n`);
  return f;
}

try {
  const one = await terminal(rig.sshd, "e2e-one");
  const page = await rig.browser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);

  // 1. The first run: the setup screen, the key authorized, the host key trusted once.
  await openApp(rig, page, "e2e-one");
  await shows(page, "e2e-one", one.marker);
  let saved = await savedCore(page);
  const [h1, p1] = splitAddress(rig.sshd.address);
  if (!new RegExp(`^\\[${h1!.replace(/\./g, "\\.")}\\]:${p1} ssh-ed25519 AAAA\\S+$`, "m").test(saved.knownHosts)) problems.push(`known_hosts after the first run: ${saved.knownHosts}`);
  if (saved.config !== `Host ${h1}\n  HostName ${h1}\n  User tester\n  Port ${p1}\n`) problems.push(`~/.ssh/config after the first run: ${JSON.stringify(saved.config)}`);
  if (saved.machines.length !== 1 || saved.machines[0]?.target !== h1) problems.push(`after the first run the machines are ${JSON.stringify(saved.machines)}`);
  const files = await page.evaluate(async () => {
    const home = Reflect.get(window, "herdrHome") as { readTextFile(p: string): Promise<string | null>; writeTextFile?: unknown };
    return { pub: await home.readTextFile("~/.ssh/id_ed25519.pub"), handle: await home.readTextFile("~/.ssh/id_ed25519"), writes: typeof home.writeTextFile };
  });
  const shownLine = (await readFile(rig.sshd.authorizedKeys, "utf8")).trim().split("\n").at(-1)!;
  if (files.pub !== `${shownLine}\n`) problems.push(`~/.ssh/id_ed25519.pub is ${JSON.stringify(files.pub)}`);
  if (!files.handle?.includes("a handle, not a key") || /PRIVATE KEY/.test(files.handle)) problems.push(`~/.ssh/id_ed25519 reads ${JSON.stringify(files.handle)}`);
  if (files.writes !== "undefined") problems.push("the home's reader can write");
  step("first run: setup, the host key confirmed once and in known_hosts, a Host written, Doriterm shows the machine's terminal");

  // 2. A relaunch: no setup screen, the same key (the only one authorized), the terminal again.
  const line = (await readFile(rig.sshd.authorizedKeys, "utf8")).trim().split("\n").at(-1)!;
  await page.reload();
  await shows(page, "e2e-one", one.marker);
  if ((await setupAsked(page)) !== 0) problems.push("the relaunch showed the setup screen");
  if (await page.getByRole("dialog").count()) problems.push("the relaunch asked about the host key again");
  step("relaunch: connected with no setup screen");

  // 3. A second machine from Add machine; each terminal stays on its own machine.
  const f2 = await newSshd(line);
  const two = await terminal(f2, "e2e-two");
  await page.getByRole("button", { name: "Add machine" }).click();
  const [host, port] = splitAddress(f2.address);
  await page.locator('input[name="host"]').fill(host!);
  await page.locator('input[name="port"]').fill(String(port));
  await page.locator('input[name="user"]').fill("tester");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("dialog").waitFor({ timeout: STEP });
  if (!(await page.getByRole("dialog").locator("code").first().textContent())?.includes(f2.fingerprint)) problems.push("Add machine showed another fingerprint");
  await page.getByRole("button", { name: "Trust this key" }).click();
  await page.locator(".hc-setup").waitFor({ state: "detached", timeout: STEP });
  await shows(page, "e2e-two", two.marker);
  await shows(page, "e2e-one", one.marker);
  const typed = async (t: { fx: typeof one.fx; term: { address: string } }) => JSON.stringify(await t.fx.hc.call("terminal.read", { terminal: t.term.address, lines: 50 }, { timeoutMs: STEP }));
  if ((await typed(one)).includes(two.marker) || (await typed(two)).includes(one.marker)) problems.push("a marker reached the other machine");
  saved = await savedCore(page);
  if (saved.machines.length !== 2) problems.push(`with two machines ${saved.machines.length} saved, want 2`);
  const alias2 = `${host}-2`;
  if (!saved.config.includes(`\nHost ${alias2}\n  HostName ${host}\n  User tester\n  Port ${port}\n`)) problems.push(`~/.ssh/config with two machines: ${JSON.stringify(saved.config)}`);
  if (!saved.machines.some((m) => m.name === alias2 && m.target === alias2)) problems.push(`the second machine is not ${alias2}: ${JSON.stringify(saved.machines)}`);
  if (!saved.knownHosts.includes(`${knownName(f2.address)} ssh-ed25519 `)) problems.push("the second machine's key is not in known_hosts");
  if (shot) await page.screenshot({ path: shot });
  step(`two machines: ${saved.machines.map((m) => m.name).join(", ")}, each a Host, each terminal drawn from its own`);

  // 4. Hidden for long: both machines' connections are let go, and come back when shown.
  await page.goto(`${rig.origin}/?relay=${encodeURIComponent(rig.relayUrl)}&hiddenReleaseMs=1500`);
  await shows(page, "e2e-one", one.marker);
  if (rig.traffic.open !== 2) problems.push(`with two machines ${rig.traffic.open} sockets open, want 2`);
  await setHidden(page, true);
  for (const end = Date.now() + STEP; rig.traffic.open !== 0 && Date.now() < end; ) await page.waitForTimeout(100);
  if (rig.traffic.open !== 0) problems.push(`hidden: ${rig.traffic.open} sockets still open`);
  await page.waitForTimeout(1000);
  if (rig.traffic.open !== 0) problems.push("hidden: a connection was opened again while released");
  await setHidden(page, false);
  await shows(page, "e2e-two", two.marker);
  await shows(page, "e2e-one", one.marker);
  if (rig.traffic.open !== 2) problems.push(`shown again: ${rig.traffic.open} sockets open, want 2`);
  step("hidden: both connections let go, both back when shown");

  // 5. A machine that no longer accepts the key: its line and Try again, the other machine still there.
  const keys2 = await readFile(f2.authorizedKeys, "utf8");
  await writeFile(f2.authorizedKeys, keys2.replace(`${line}\n`, ""));
  await page.reload();
  const card = page.getByRole("alertdialog");
  await card.waitFor({ timeout: STEP });
  if (!(await card.locator("code.line").textContent())?.includes(line.split(" ")[1]!)) problems.push("the refused card does not show the device key's line");
  if ((await setupAsked(page)) !== 0) problems.push("a refused key brought back the machine form");
  await writeFile(f2.authorizedKeys, keys2);
  await card.getByRole("button", { name: "Try again" }).click();
  await page.locator(".hc-setup").waitFor({ state: "detached", timeout: STEP });
  await shows(page, "e2e-two", two.marker);
  step("a refused key: the authorized_keys line, Try again, connected");
  await page.close();

  // 6. An update from 0.3.0: its saved machine, pin and key carry over, with no setup screen.
  const f3 = await newSshd();
  const three = await terminal(f3, "e2e-old");
  const context = await rig.browser.newContext({ viewport: { width: 1280, height: 800 } });
  const old = await context.newPage();
  watch(old, problems);
  await old.goto(`${rig.origin}/herdr/build.json`);
  const [h3, p3] = splitAddress(f3.address);
  const oldLine = await old.evaluate(
    async ({ host, port, address, fingerprint }) => {
      // 0.3.0's storage, as it wrote it (app/machine.ts and app/device-key.ts at 0.3.0).
      localStorage.setItem("herdr-chromeos.machine", JSON.stringify({ host, port, user: "tester" }));
      localStorage.setItem("herdr-chromeos.known-hosts", JSON.stringify({ [address]: { type: "ssh-ed25519", fingerprint } }));
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
      await new Promise<void>((resolve, reject) => {
        const r = indexedDB.open("herdr-chromeos", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("keys");
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const tx = r.result.transaction("keys", "readwrite");
          tx.objectStore("keys").put(pair, "device-key");
          tx.oncomplete = () => (r.result.close(), resolve());
          tx.onerror = () => reject(tx.error);
        };
      });
      const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const str = (b: Uint8Array) => new Uint8Array([(b.length >>> 24) & 255, (b.length >>> 16) & 255, (b.length >>> 8) & 255, b.length & 255, ...b]);
      const wire = new Uint8Array([...str(new TextEncoder().encode("ssh-ed25519")), ...str(raw)]);
      return `ssh-ed25519 ${btoa(String.fromCharCode(...wire))} herdr-chromeos`;
    },
    { host: h3!, port: p3, address: f3.address, fingerprint: f3.fingerprint },
  );
  await appendFile(f3.authorizedKeys, `${oldLine}\n`);
  await watchSetup(old);
  await old.goto(`${rig.origin}/?relay=${encodeURIComponent(rig.relayUrl)}`);
  await shows(old, "e2e-old", three.marker);
  if ((await setupAsked(old)) !== 0) problems.push("the update showed the setup screen");
  if (await old.getByRole("dialog").count()) problems.push("the update asked about the pinned host key");
  const migrated = await savedCore(old);
  if (migrated.version !== 3 || !migrated.key) problems.push(`after the update: database version ${migrated.version}, key kept ${migrated.key}`);
  if (migrated.machines.length !== 1 || migrated.machines[0]?.target !== h3) problems.push(`after the update the machines are ${JSON.stringify(migrated.machines)}`);
  if (!migrated.config.startsWith(`Host ${h3}\n`)) problems.push(`after the update ~/.ssh/config is ${JSON.stringify(migrated.config)}`);
  // The pin moved in as a comment line, then became the full key on the first connection.
  if (!new RegExp(`^${knownName(f3.address).replace(/[.[\]]/g, "\\$&")} ssh-ed25519 AAAA`, "m").test(migrated.knownHosts) || /^# herdr-chromeos-pin /m.test(migrated.knownHosts))
    problems.push(`after the update known_hosts is ${JSON.stringify(migrated.knownHosts)}`);
  await old.reload();
  await shows(old, "e2e-old", three.marker);
  if ((await setupAsked(old)) !== 0) problems.push("a relaunch after the update showed the setup screen");
  if ((await savedCore(old)).machines.length !== 1) problems.push("a relaunch after the update added the machine again");
  step("update from 0.3.0: the machine (now a Host), its pin (now in known_hosts) and the key carried over, no question");
  await context.close();

  // 7. An update from version 2 (fbd586f): the core's machines and pins in IndexedDB v2, no ~/.ssh yet.
  const f4 = await newSshd();
  const four = await terminal(f4, "e2e-v2");
  const status = await four.fx.hc.call("server.status", {}, { timeoutMs: STEP });
  const v2 = await rig.browser.newContext({ viewport: { width: 1280, height: 800 } });
  const mid = await v2.newPage();
  watch(mid, problems);
  await mid.goto(`${rig.origin}/herdr/build.json`);
  const midLine = await mid.evaluate(
    async ({ address, fingerprint, id, host }) => {
      // fbd586f's storage, as it wrote it (app/store.ts and app/boot.ts at fbd586f).
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
      const machine = { name: "e2e-v2-box", target: `ssh://tester@${address}`, via: false, temporary: false, session: null, id, host, version: "", keeps_running_after_logout: null, logout_linger_user: null };
      await new Promise<void>((resolve, reject) => {
        const r = indexedDB.open("herdr-chromeos", 2);
        r.onupgradeneeded = () => {
          r.result.createObjectStore("keys");
          r.result.createObjectStore("core");
        };
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const tx = r.result.transaction(["keys", "core"], "readwrite");
          tx.objectStore("keys").put(pair, "device-key");
          const core = tx.objectStore("core");
          core.put({ id: "0123456789abcdef0123456789abcdef", name: "chromebook" }, "identity");
          core.put([machine], "machines");
          core.put({ [address]: { type: "ssh-ed25519", fingerprint } }, "known-hosts");
          core.put(true, "migrated-from-0.3");
          tx.oncomplete = () => (r.result.close(), resolve());
          tx.onerror = () => reject(tx.error);
        };
      });
      const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const str = (b: Uint8Array) => new Uint8Array([(b.length >>> 24) & 255, (b.length >>> 16) & 255, (b.length >>> 8) & 255, b.length & 255, ...b]);
      const wire = new Uint8Array([...str(new TextEncoder().encode("ssh-ed25519")), ...str(raw)]);
      return `ssh-ed25519 ${btoa(String.fromCharCode(...wire))} herdr-chromeos`;
    },
    { address: f4.address, fingerprint: f4.fingerprint, id: String(status.core.id), host: String(status.core.name) },
  );
  await appendFile(f4.authorizedKeys, `${midLine}\n`);
  await watchSetup(mid);
  await mid.goto(`${rig.origin}/?relay=${encodeURIComponent(rig.relayUrl)}`);
  await shows(mid, "e2e-v2", four.marker);
  if ((await setupAsked(mid)) !== 0) problems.push("the update from version 2 showed the setup screen");
  if (await mid.getByRole("dialog").count()) problems.push("the update from version 2 asked about the pinned host key");
  const fromV2 = await savedCore(mid);
  if (fromV2.version !== 3 || !fromV2.key) problems.push(`after the update from version 2: database version ${fromV2.version}, key kept ${fromV2.key}`);
  if (fromV2.machines.length !== 1 || fromV2.machines[0]?.target !== `ssh://tester@${f4.address}`) problems.push(`after the update from version 2 the machines are ${JSON.stringify(fromV2.machines)}`);
  if (fromV2.pins[f4.address]?.fingerprint !== f4.fingerprint) problems.push("the update from version 2 lost the core store's pin");
  if (!fromV2.knownHosts.includes(`\n${knownName(f4.address)} ssh-ed25519 AAAA`) || /^# herdr-chromeos-pin /m.test(fromV2.knownHosts))
    problems.push(`after the update from version 2 known_hosts is ${JSON.stringify(fromV2.knownHosts)}`);
  await mid.reload();
  await shows(mid, "e2e-v2", four.marker);
  if (await mid.getByRole("dialog").count()) problems.push("a relaunch after the update from version 2 asked about the host key");
  if ((await savedCore(mid)).knownHosts !== fromV2.knownHosts) problems.push("a relaunch after the update from version 2 changed known_hosts");
  step("update from version 2 (fbd586f): the machine, its pin (now in known_hosts) and the key carried over, no question");
  await v2.close();

  for (const t of [one, two, three, four]) {
    await t.fx.hc.call("terminal.kill", { terminal: t.term.address }, { timeoutMs: STEP }).catch(() => {});
    t.fx.close();
  }
} catch (error) {
  for (const p of rig.browser.contexts().flatMap((c) => c.pages())) await p.screenshot({ path: `${process.env.SHOT_DIR ?? "/tmp"}/iwa-fail-${Math.random().toString(36).slice(2, 6)}.png` }).catch(() => {});
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
} finally {
  await rig.stop();
  for (const f of extra) await f.stop();
}
for (const p of problems) console.log(`problem: ${p.slice(0, 400)}`);
console.log(failed || problems.length ? `e2e: FAIL (${problems.length} problems, ${steps} steps passed)` : `e2e: PASS (${steps} steps)`);
process.exit(failed || problems.length ? 1 : 0);
