// The whole app in a browser, end to end, under the IWA's policy:
//   Playwright's Chromium → dist/iwa (test build) with the IWA's headers →
//   app/boot.ts → herdr-app's interface (src/workspace over src/herdr) →
//   the in-app core → WebAssembly SSH → a same-origin relay standing in for
//   Direct Sockets → testsshd → an isolated `hc connect`.
// The app's device key is authorized the way the owner does it: its line,
// read from the page where the machine refused it, appended to testsshd's
// authorized_keys.
//
// Steps: the first run, through herdr-app's welcome and Add machine (its host key asked
// in the page and written to ~/.ssh/known_hosts, a Host written to
// ~/.ssh/config, the refused key's line and Try again), and a space with a
// shell there; a relaunch with no question; a second machine from the
// sidebar's Add machine, each terminal on its own machine; Settings' machines,
// its ~/.ssh/config editor and a live font size; herdr-app's Files and
// Changes panels and New worktree on a git repository there; both connections
// let go while hidden and back when shown; a machine that stops accepting
// the key (the sidebar's line and Try again, deviation 3); an update from
// 0.3.0's saved data (one machine and its pin in localStorage, the key in
// IndexedDB v1); an update from version 2's (fbd586f: the machine and its
// pin in the core's store); and two screens on one terminal (size_control,
// or with an hc that lacks it, the size of the last screen to resize).
// Neither update asks anything: the pins move to known_hosts.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/iwa.ts [--headed] [--shots <dir>]
//
// Exits 1 on a failed step or any CSP or Trusted Types violation.

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { root, startTestSshd, splitAddress, type Fixture } from "../support.ts";
import { addMachine, asked, closeMachineAdd, knownName, load, log, machineAdd, openApp, savedCore, screenShows, setHidden, skipWelcome, spaceOn, spaces, startRig, STEP, typeIn, views, watch } from "./harness.ts";

const argv = process.argv.slice(2);
const shots = argv.includes("--shots") ? argv[argv.indexOf("--shots") + 1]! : join(root, "dist/e2e-shots");
await mkdir(shots, { recursive: true });
const rig = await startRig({ headed: argv.includes("--headed") });
const problems: string[] = [];
const extra: Fixture[] = [];
let failed = false;
let steps = 0;
const step = (what: string) => {
  steps++;
  log(`ok ${steps}: ${what}`);
};
const shot = (page: Page, name: string) => page.screenshot({ path: join(shots, `${name}.png`) });

/** Types a command into the shown space's shell on `machine` and waits for its output there; resolves the output's marker. */
async function echoOn(page: Page, machine: string, f?: Fixture): Promise<string> {
  const address = await spaceOn(page, machine);
  const id = Math.random().toString(36).slice(2, 8);
  await typeIn(page, address, `printf '%s-%s\\n' mark ${id}\n`);
  const marker = `mark-${id}`;
  await screenShows(page, address, marker);
  if (f) {
    const fx = await rig.fixture(f);
    const read = JSON.stringify(await fx.hc.call("terminal.read", { terminal: address.slice(machine.length + 1), lines: 50 }, { timeoutMs: STEP }));
    fx.close();
    if (!read.includes(marker)) problems.push(`${marker} typed on ${machine} is not in its terminal there`);
  }
  return marker;
}

/** What the machine's terminals hold, all of them. */
async function machineText(f: Fixture): Promise<string> {
  const fx = await rig.fixture(f);
  const list = await fx.hc.call("terminal.list", {}, { timeoutMs: STEP });
  let text = "";
  for (const t of (list as any).terminals ?? []) text += JSON.stringify(await fx.hc.call("terminal.read", { terminal: t.address, lines: 200 }, { timeoutMs: STEP }));
  fx.close();
  return text;
}

async function newSshd(line?: string): Promise<Fixture> {
  const f = await startTestSshd();
  extra.push(f);
  if (line) await appendFile(f.authorizedKeys, `${line}\n`);
  return f;
}

const noQuestions = async (page: Page, when: string, welcomed = 0) => {
  const a = await asked(page);
  if (a.hostKey || a.refused || a.machineAdd || a.welcome !== welcomed) problems.push(`${when}: asked ${JSON.stringify(a)}, want nothing${welcomed ? " but the welcome" : ""}`);
};

/** Settings, from the sidebar's gear (herdr-app's `app.settings`), on its Machines section. */
async function settingsMachines(page: Page): Promise<ReturnType<Page["locator"]>> {
  await page.locator('[data-gk-id="sheet-settings"]').click();
  const s = page.locator('[data-gk-id="settings"]');
  await s.waitFor({ timeout: STEP });
  await page.locator('[data-gk-id="st-s-machines"]').click();
  await page.locator('[data-gk-id="st-ssh-edit"]').waitFor({ timeout: STEP });
  return s;
}

const closeSettings = async (page: Page) => {
  await page.keyboard.press("Escape");
  await page.locator('[data-gk-id="settings"]').waitFor({ state: "detached", timeout: STEP });
};

/** An Ed25519 key as 0.3.0 and version 2 made it, in IndexedDB; resolves its authorized_keys line. */
const OLD_KEY = `
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const str = (b) => new Uint8Array([(b.length >>> 24) & 255, (b.length >>> 16) & 255, (b.length >>> 8) & 255, b.length & 255, ...b]);
  const wire = new Uint8Array([...str(new TextEncoder().encode("ssh-ed25519")), ...str(raw)]);
  const line = "ssh-ed25519 " + btoa(String.fromCharCode(...wire)) + " herdr-chromeos";
`;

try {
  const page = await rig.browser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);
  const [h1, p1] = splitAddress(rig.sshd.address);
  const m1 = h1!;

  // 1. The first run: the welcome opens, as herdr-app's on a first install; its Add a machine opens Add machine, where the typed
  //    target asks the host key, then shows the refused key's line; Try again adds it, and the welcome lists it.
  const first = await openApp(rig, page, m1, "", (card) => shot(page, `1-first-run-${card}`));
  if (!first.line) problems.push("the first run did not show the device key's line where the machine refused it");
  const a1 = await asked(page);
  if (a1.welcome !== 1 || a1.machineAdd !== 1 || a1.hostKey !== 1 || a1.refused !== 1) problems.push(`the first run asked ${JSON.stringify(a1)}`);
  let saved = await savedCore(page);
  if (!new RegExp(`^\\[${h1!.replace(/\./g, "\\.")}\\]:${p1} ssh-ed25519 AAAA\\S+$`, "m").test(saved.knownHosts)) problems.push(`known_hosts after the first run: ${saved.knownHosts}`);
  if (saved.config !== `Host ${h1}\n  HostName ${h1}\n  User tester\n  Port ${p1}\n`) problems.push(`~/.ssh/config after the first run: ${JSON.stringify(saved.config)}`);
  if (saved.machines.length !== 1 || saved.machines[0]?.target !== h1) problems.push(`after the first run the machines are ${JSON.stringify(saved.machines)}`);
  const files = await page.evaluate(async () => {
    const home = Reflect.get(window, "herdrHome") as { readTextFile(p: string): Promise<string | null>; writeTextFile?: unknown };
    return { pub: await home.readTextFile("~/.ssh/id_ed25519.pub"), handle: await home.readTextFile("~/.ssh/id_ed25519"), writes: typeof home.writeTextFile };
  });
  if (files.pub !== `${first.line}\n`) problems.push(`~/.ssh/id_ed25519.pub is ${JSON.stringify(files.pub)}`);
  if (!files.handle?.includes("a handle, not a key") || /PRIVATE KEY/.test(files.handle)) problems.push(`~/.ssh/id_ed25519 reads ${JSON.stringify(files.handle)}`);
  if (files.writes !== "undefined") problems.push("the home's reader can write");
  await echoOn(page, m1, rig.sshd);
  await shot(page, "1-first-run");
  step("first run: the welcome, its Add a machine, the host key asked once and in known_hosts, a Host written, the refused key's line and Try again, a shell there");

  // 2. A relaunch: nothing asked, the same key (the only one authorized), the space again.
  const line = first.line!;
  await page.reload();
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  await echoOn(page, m1, rig.sshd);
  await noQuestions(page, "the relaunch");
  step("relaunch: connected, nothing asked, the space and its shell again");

  // 3. A second machine from the sidebar's machine menu; each terminal stays on its own machine.
  const f2 = await newSshd(line);
  await page.locator('[data-gk-id="sheet-machines"]').click();
  await page.getByText("Add machine", { exact: true }).first().click();
  await machineAdd(page).waitFor({ timeout: STEP });
  // The Host from the first run is listed, as added.
  await machineAdd(page).locator('[data-gk-id="ma-added"]').getByText(m1, { exact: true }).first().waitFor({ timeout: STEP })
    .catch(() => problems.push("Add machine does not list the first machine as added"));
  await shot(page, "3-add-machine");
  const second = await addMachine(page, f2, { expectHostKey: true });
  if (second.line) problems.push("the second machine refused a key it has");
  await closeMachineAdd(page);
  const [h2, port2] = splitAddress(f2.address);
  const m2 = `${h2}-2`;
  const mark2 = await echoOn(page, m2, f2);
  const mark1 = await echoOn(page, m1, rig.sshd);
  if ((await machineText(rig.sshd)).includes(mark2) || (await machineText(f2)).includes(mark1)) problems.push("a marker reached the other machine");
  saved = await savedCore(page);
  if (saved.machines.length !== 2) problems.push(`with two machines ${saved.machines.length} saved, want 2`);
  if (!saved.config.includes(`\nHost ${m2}\n  HostName ${h2}\n  User tester\n  Port ${port2}\n`)) problems.push(`~/.ssh/config with two machines: ${JSON.stringify(saved.config)}`);
  if (!saved.machines.some((m) => m.name === m2 && m.target === m2)) problems.push(`the second machine is not ${m2}: ${JSON.stringify(saved.machines)}`);
  if (!saved.knownHosts.includes(`${knownName(f2.address)} ssh-ed25519 `)) problems.push("the second machine's key is not in known_hosts");
  await shot(page, "3-two-machines");
  step(`two machines: ${saved.machines.map((m) => m.name).join(", ")}, each a Host, each shell on its own machine`);

  // 3b. Settings > Machines (herdr-app's frame): both machines, and the app home's ~/.ssh/config edited (deviation 4).
  {
    const s = await settingsMachines(page);
    for (const m of [m1, m2]) await page.locator(`[data-gk-id="st-m-rename-${m}"]`).waitFor({ timeout: STEP }).catch(() => problems.push(`Settings does not list ${m}`));
    if (!(await s.innerText()).includes("2 Hosts. Add machine lists them.")) problems.push("Settings does not count the two Hosts of ~/.ssh/config");
    if (/this computer/i.test(await s.innerText())) problems.push("Settings names this computer");
    await shot(page, "3b-settings-machines");
    await page.locator('[data-gk-id="st-ssh-edit"]').click();
    const area = page.locator('[data-gk-id="st-ssh-input"] textarea');
    await area.waitFor({ timeout: STEP });
    const before = await area.inputValue();
    if (before !== saved.config) problems.push(`Settings' editor holds ${JSON.stringify(before)}, the file ${JSON.stringify(saved.config)}`);
    await area.fill(`${before}\n# Edited in Settings\n`);
    await page.locator('[data-gk-id="st-ssh-save"]').click();
    await s.getByText("Saved.", { exact: true }).waitFor({ timeout: STEP }).catch(() => problems.push("Settings did not save ~/.ssh/config"));
    if ((await savedCore(page)).config !== `${before}\n# Edited in Settings\n`) problems.push("~/.ssh/config does not hold Settings' edit");
    await shot(page, "3b-settings-ssh-config");
    await closeSettings(page);
    // Settings > Look: a font size written to settings.json takes effect in the open terminal.
    await page.locator('[data-gk-id="sheet-settings"]').click();
    await page.locator('[data-gk-id="st-font_size-plus"]').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".herdr-terminal")!).getPropertyValue("--term-font-size").trim() === "15px", null, { timeout: STEP })
      .catch(() => problems.push("the terminal did not take Settings' font size"));
    await shot(page, "3b-settings-look");
    await page.locator('[data-gk-id="st-font_size-minus"]').click();
    await closeSettings(page);
    await echoOn(page, m1, rig.sshd);
    step("Settings: both machines listed, ~/.ssh/config edited and saved in the app's home, the font size live in the terminal");
  }

  // 3c. herdr-app's panels and worktree dialog on m1: a git repository with changes there, the shell cd'd into it.
  {
    const repo = join(rig.sshd.scratch, "proj");
    await Bun.$`sh ${join(root, "tests/herdr/fixtures/proj.sh")} ${repo} git`.quiet();
    const address = await spaceOn(page, m1);
    await typeIn(page, address, "cd ~/proj\n");
    const id = (gk: string) => page.locator(`[data-gk-id="${gk}"]`).first();
    const until = async (probe: () => Promise<boolean>, what: string) => {
      for (const end = Date.now() + STEP; !(await probe().catch(() => false)); await page.waitForTimeout(150)) {
        if (Date.now() > end) throw new Error(`${what}: not within ${STEP} ms`);
      }
    };
    // Files: the pane's folder as a tree (once hc reports the shell's new folder), a file in the read-only viewer.
    await id("panel-files").click();
    await until(async () => (await id("file-README.md").count()) === 1, "Files lists ~/proj");
    await id("file-src").click();
    await id("file-src/main.js").click();
    await until(async () => (await page.locator('[data-gk-id="files"] .gk-editor').innerText()).includes("class Thing"), "src/main.js in the viewer");
    await shot(page, "3c-files");
    await id("files-back").click();
    // Changes: the three changed files, main.js's diff.
    await id("panel-changes").click();
    await until(async () => (await id("changes").innerText()).includes("3 files"), "Changes counts three files");
    await id("change-src/main.js").click();
    await until(async () => (await id("changes-diff").innerText()).includes("class Thing"), "main.js's diff");
    await shot(page, "3c-changes");
    // New worktree… from new-menu: a checkout in ~/.herdr/worktrees and a space there.
    const before = (await spaces(page)).length;
    await id("tab-new").click();
    await page.locator('[data-gk-id="new-menu"] [data-gk-id="worktree"]').click();
    const dialog = page.locator('[data-gk-id="worktree"]').last();
    await until(async () => (await dialog.innerText()).includes("New worktree of proj"), "the worktree dialog");
    await shot(page, "3c-worktree");
    await until(() => page.evaluate(() => document.activeElement?.tagName === "INPUT"), "the branch input has the keyboard");
    await page.keyboard.type("e2e/x");
    await page.keyboard.press("Enter");
    await until(async () => (await spaces(page)).length === before + 1, "the worktree's space");
    const checkout = join(rig.sshd.scratch, ".herdr/worktrees/proj/e2e-x");
    if (!(await Bun.file(join(checkout, "src/main.js")).exists())) problems.push(`no checkout at ${checkout}`);
    if (!(await Bun.$`git -C ${repo} worktree list`.quiet().text()).includes(checkout)) problems.push("git does not list the new worktree");
    await shot(page, "3c-worktree-space");
    step("panels: Files' tree and viewer, Changes' list and diff, and New worktree from new-menu, on m1 over the in-app core");
  }

  // 4. Hidden for long: both machines' connections are let go, and come back when shown.
  await page.goto(`${rig.origin}/?relay=${encodeURIComponent(rig.relayUrl)}&hiddenReleaseMs=1500`);
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  await echoOn(page, m1);
  for (const end = Date.now() + STEP; rig.traffic.open !== 2 && Date.now() < end; ) await page.waitForTimeout(100);
  if (rig.traffic.open !== 2) problems.push(`with two machines ${rig.traffic.open} sockets open, want 2`);
  await setHidden(page, true);
  for (const end = Date.now() + STEP; rig.traffic.open !== 0 && Date.now() < end; ) await page.waitForTimeout(100);
  if (rig.traffic.open !== 0) problems.push(`hidden: ${rig.traffic.open} sockets still open`);
  await page.waitForTimeout(1000);
  if (rig.traffic.open !== 0) problems.push("hidden: a connection was opened again while released");
  await setHidden(page, false);
  await echoOn(page, m2, f2);
  await echoOn(page, m1, rig.sshd);
  if (rig.traffic.open !== 2) problems.push(`shown again: ${rig.traffic.open} sockets open, want 2`);
  step("hidden: both connections let go, both back when shown, the shells reattached");

  // 5. A machine that no longer accepts the key: the sidebar shows its line and Try again (deviation 3).
  const keys2 = await readFile(f2.authorizedKeys, "utf8");
  await writeFile(f2.authorizedKeys, keys2.replace(`${line}\n`, ""));
  await page.reload();
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  const retry = page.locator(`[data-gk-id="machine-login-retry-${m2}"]`);
  await retry.waitFor({ timeout: 2 * STEP });
  if (!(await page.getByText("doesn't accept this app's key", { exact: false }).count())) problems.push("the sidebar does not say the machine refuses the key");
  if (!(await page.getByText(line.split(" ")[1]!.slice(0, 20), { exact: false }).count())) problems.push("the sidebar does not show the device key's line");
  await noQuestions(page, "a refused key at relaunch");
  await shot(page, "5-refused-sidebar");
  // Settings > Machines says the same, with the line and Try again (patch 0006).
  {
    const s = await settingsMachines(page);
    await page.locator(`[data-gk-id="st-m-login-retry-${m2}"]`).waitFor({ timeout: STEP }).catch(() => problems.push("Settings has no Try again for the refusing machine"));
    if (!(await s.innerText()).includes(line.split(" ")[1]!.slice(0, 20))) problems.push("Settings does not show the device key's line");
    await shot(page, "5-refused-settings");
    await closeSettings(page);
  }
  await writeFile(f2.authorizedKeys, keys2);
  await retry.click();
  await echoOn(page, m2, f2);
  step("a refused key: the sidebar's authorized_keys line, Try again, connected");
  await page.close();

  // 6. An update from 0.3.0: its saved machine, pin and key carry over, nothing asked.
  const f3 = await newSshd();
  const context = await rig.browser.newContext({ viewport: { width: 1280, height: 800 } });
  const old = await context.newPage();
  watch(old, problems);
  await old.goto(`${rig.origin}/app/build.json`);
  const [h3, p3] = splitAddress(f3.address);
  const oldLine = await old.evaluate(
    `(async () => {
      ${OLD_KEY}
      // 0.3.0's storage, as it wrote it (app/machine.ts and app/device-key.ts at 0.3.0).
      localStorage.setItem("herdr-chromeos.machine", JSON.stringify({ host: ${JSON.stringify(h3)}, port: ${p3}, user: "tester" }));
      localStorage.setItem("herdr-chromeos.known-hosts", JSON.stringify({ ${JSON.stringify(f3.address)}: { type: "ssh-ed25519", fingerprint: ${JSON.stringify(f3.fingerprint)} } }));
      await new Promise((resolve, reject) => {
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
      return line;
    })()`,
  ) as string;
  await appendFile(f3.authorizedKeys, `${oldLine}\n`);
  await load(rig, old);
  // 0.3.0 had no welcome: herdr-app's first install (no frame.welcomed) shows it once.
  if (!(await skipWelcome(old, STEP))) problems.push("the update from 0.3.0 did not show the welcome once");
  await echoOn(old, h3!, f3);
  await noQuestions(old, "the update from 0.3.0", 1);
  const migrated = await savedCore(old);
  if (migrated.version !== 3 || !migrated.key) problems.push(`after the update: database version ${migrated.version}, key kept ${migrated.key}`);
  if (migrated.machines.length !== 1 || migrated.machines[0]?.target !== h3) problems.push(`after the update the machines are ${JSON.stringify(migrated.machines)}`);
  if (!migrated.config.startsWith(`Host ${h3}\n`)) problems.push(`after the update ~/.ssh/config is ${JSON.stringify(migrated.config)}`);
  // The pin moved in as a comment line, then became the full key on the first connection.
  if (!new RegExp(`^${knownName(f3.address).replace(/[.[\]]/g, "\\$&")} ssh-ed25519 AAAA`, "m").test(migrated.knownHosts) || /^# herdr-chromeos-pin /m.test(migrated.knownHosts))
    problems.push(`after the update known_hosts is ${JSON.stringify(migrated.knownHosts)}`);
  await shot(old, "6-update-from-0.3.0");
  await old.reload();
  await old.waitForSelector("body[data-ready]", { timeout: STEP });
  await echoOn(old, h3!, f3);
  await noQuestions(old, "a relaunch after the update");
  if ((await savedCore(old)).machines.length !== 1) problems.push("a relaunch after the update added the machine again");
  step("update from 0.3.0: the welcome once, the machine (now a Host), its pin (now in known_hosts) and the key carried over, nothing asked");
  await context.close();

  // 7. An update from version 2 (fbd586f): the core's machines and pins in IndexedDB v2, no ~/.ssh yet.
  const f4 = await newSshd();
  const fx4 = await rig.fixture(f4);
  const status = await fx4.hc.call("server.status", {}, { timeoutMs: STEP });
  fx4.close();
  const v2 = await rig.browser.newContext({ viewport: { width: 1280, height: 800 } });
  const mid = await v2.newPage();
  watch(mid, problems);
  await mid.goto(`${rig.origin}/app/build.json`);
  const machine4 = { name: "e2e-v2-box", target: `ssh://tester@${f4.address}`, via: false, temporary: false, session: null, id: String(status.core.id), host: String(status.core.name), version: "", keeps_running_after_logout: null, logout_linger_user: null };
  const midLine = await mid.evaluate(
    `(async () => {
      ${OLD_KEY}
      // fbd586f's storage, as it wrote it (app/store.ts and app/boot.ts at fbd586f).
      await new Promise((resolve, reject) => {
        const r = indexedDB.open("herdr-chromeos", 2);
        r.onupgradeneeded = () => { r.result.createObjectStore("keys"); r.result.createObjectStore("core"); };
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const tx = r.result.transaction(["keys", "core"], "readwrite");
          tx.objectStore("keys").put(pair, "device-key");
          const core = tx.objectStore("core");
          core.put({ id: "0123456789abcdef0123456789abcdef", name: "chromebook" }, "identity");
          core.put([${JSON.stringify(machine4)}], "machines");
          core.put({ ${JSON.stringify(f4.address)}: { type: "ssh-ed25519", fingerprint: ${JSON.stringify(f4.fingerprint)} } }, "known-hosts");
          core.put(true, "migrated-from-0.3");
          tx.oncomplete = () => (r.result.close(), resolve());
          tx.onerror = () => reject(tx.error);
        };
      });
      return line;
    })()`,
  ) as string;
  await appendFile(f4.authorizedKeys, `${midLine}\n`);
  await load(rig, mid);
  if (!(await skipWelcome(mid, STEP))) problems.push("the update from version 2 did not show the welcome once");
  await echoOn(mid, "e2e-v2-box", f4);
  await noQuestions(mid, "the update from version 2", 1);
  const fromV2 = await savedCore(mid);
  if (fromV2.version !== 3 || !fromV2.key) problems.push(`after the update from version 2: database version ${fromV2.version}, key kept ${fromV2.key}`);
  if (fromV2.machines.length !== 1 || fromV2.machines[0]?.target !== `ssh://tester@${f4.address}`) problems.push(`after the update from version 2 the machines are ${JSON.stringify(fromV2.machines)}`);
  if (fromV2.pins[f4.address]?.fingerprint !== f4.fingerprint) problems.push("the update from version 2 lost the core store's pin");
  if (!fromV2.knownHosts.includes(`\n${knownName(f4.address)} ssh-ed25519 AAAA`) || /^# herdr-chromeos-pin /m.test(fromV2.knownHosts))
    problems.push(`after the update from version 2 known_hosts is ${JSON.stringify(fromV2.knownHosts)}`);
  await mid.reload();
  await mid.waitForSelector("body[data-ready]", { timeout: STEP });
  await echoOn(mid, "e2e-v2-box", f4);
  await noQuestions(mid, "a relaunch after the update from version 2");
  if ((await savedCore(mid)).knownHosts !== fromV2.knownHosts) problems.push("a relaunch after the update from version 2 changed known_hosts");
  step("update from version 2 (fbd586f): the welcome once, the machine, its pin (now in known_hosts) and the key carried over, nothing asked");
  await v2.close();

  // 8. Two screens on one terminal: two app windows (two contexts, each its own device key and in-app core) on f5's shell.
  const f5 = await newSshd();
  const screens: Page[] = [];
  for (const [w, h] of [[1280, 800], [900, 560]] as const) {
    const ctx = await rig.browser.newContext({ viewport: { width: w, height: h } });
    const p = await ctx.newPage();
    watch(p, problems);
    await load(rig, p);
    // The welcome, skipped; Add machine from the sidebar's machine menu.
    await skipWelcome(p, STEP);
    await p.locator('[data-gk-id="sheet-machines"]').click();
    await p.getByText("Add machine", { exact: true }).first().click();
    await machineAdd(p).waitFor({ timeout: STEP });
    await addMachine(p, f5);
    await closeMachineAdd(p);
    screens.push(p);
  }
  const [a, b] = screens as [Page, Page];
  const [h5] = splitAddress(f5.address);
  await echoOn(a, h5!, f5);
  // The other screen shows the same space (the machine's herdr-app document) and its shell.
  await spaceOn(b, h5!);
  const fx5 = await rig.fixture(f5);
  const lineSc = [...fx5.hc.features].includes("size_control");
  const pty = async () => {
    const list = (await fx5.hc.call("terminal.list", {}, { timeoutMs: STEP })) as any;
    const t = list.terminals.find((x: any) => x.state === "live");
    return `${t.cols}x${t.rows}`;
  };
  const viewOf = async (p: Page) => (await views(p)).find((x) => x.address.startsWith(`${h5}/`) && x.shown)!;
  await echoOn(a, h5!);
  await a.waitForTimeout(500);
  const [va, vb] = [await viewOf(a), await viewOf(b)];
  if (lineSc) {
    // Negotiated: the screen typed into leads, the other shows its grid and does not resize the terminal.
    if (!va.sizeControl || !vb.sizeControl) problems.push(`size_control offered by the machine but not negotiated: ${JSON.stringify([va, vb])}`);
    if (!va.leads || vb.leads) problems.push(`after typing on the first screen, leads: ${va.leads}, ${vb.leads}`);
    if (`${vb.cols}x${vb.rows}` !== `${va.cols}x${va.rows}` || (await pty()) !== `${va.cols}x${va.rows}`) problems.push(`the grids: ${JSON.stringify([va, vb, await pty()])}`);
    await b.setViewportSize({ width: 700, height: 500 });
    await b.waitForTimeout(800);
    if ((await pty()) !== `${va.cols}x${va.rows}`) problems.push("the screen that does not lead resized the terminal");
    await echoOn(b, h5!);
    await b.waitForTimeout(800);
    const vb2 = await viewOf(b);
    if (!vb2.leads || (await pty()) !== `${vb2.cols}x${vb2.rows}`) problems.push(`after typing on the second screen: ${JSON.stringify([vb2, await pty()])}`);
    step("two screens: size_control negotiated, the screen typed into sets the size, the other follows without resizing");
  } else {
    // hc there lacks size_control (0.1.23): as herdr-app with such a core, the last screen to resize sets the size.
    if (va.sizeControl || vb.sizeControl) problems.push("size_control negotiated with an hc that does not offer it");
    await b.setViewportSize({ width: 700, height: 500 });
    await b.waitForTimeout(1000);
    const vb2 = await viewOf(b);
    if ((await pty()) !== `${vb2.cols}x${vb2.rows}`) problems.push(`with no size_control the last resize sets the size: ${JSON.stringify([vb2, await pty()])}`);
    log(`two screens: hc on the machine has no size_control (${[...fx5.hc.features].join(", ")}): the last screen to resize sets the size`);
    step("two screens: the machine's hc lacks size_control, so the app attaches without it, as herdr-app does (tests/workspace/size-control.test.ts covers the negotiation)");
  }
  await shot(a, "8-two-screens-a");
  await shot(b, "8-two-screens-b");
  fx5.close();
} catch (error) {
  for (const p of rig.browser.contexts().flatMap((c) => c.pages())) await p.screenshot({ path: join(shots, `fail-${Math.random().toString(36).slice(2, 6)}.png`) }).catch(() => {});
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.stack?.split("\n").slice(0, 3).join(" | ") : String(error)}`);
} finally {
  await rig.stop();
  for (const f of extra) await f.stop();
}
for (const p of problems) console.log(`problem: ${p.slice(0, 400)}`);
console.log(failed || problems.length ? `e2e: FAIL (${problems.length} problems, ${steps} steps passed)` : `e2e: PASS (${steps} steps)`);
process.exit(failed || problems.length ? 1 : 0);
