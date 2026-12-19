// The whole app in a browser, end to end, under the IWA's policy:
//   Playwright's Chromium → dist/iwa (test build) with the IWA's headers →
//   app/boot.ts → herdr-app's interface (src/workspace over src/herdr) →
//   the in-app core → WebAssembly SSH → a same-origin relay standing in for
//   Direct Sockets → testsshd → an isolated `hc connect`.
// The app's device key is authorized the way the owner does it: its line,
// read from This computer's terminal where the machine refused it, appended
// to testsshd's authorized_keys.
//
// Steps: the first run, through herdr-app's welcome (This computer listed)
// and Add machine, which says to run `hc machine add` in a terminal; it runs
// in This computer's terminal, in a space there (the host key asked there and
// written to ~/.ssh/known_hosts, a Host written to ~/.ssh/config, the refused
// key's line, then added), and a space with a shell on the machine; a
// relaunch with no question; a second machine from the sidebar's Add
// machine, each terminal on its own machine; Settings' sections (a Network
// page only where the build has network components, a group for each),
// its machines, its ~/.ssh/config editor and a live font size; herdr-app's Files and Changes
// panels and New worktree on a git repository there; the app's home in
// This computer's shell, its files written, moved and removed there, browsed
// in Files, and herdr-app's readTextFile and exec there; both connections
// let go while hidden and back when shown; a machine that stops accepting the key
// (herdr-app's "needs login" with `hc machine login`, run in This computer's
// terminal); an update from 0.3.0's saved data (one machine and its pin in
// localStorage, the key in IndexedDB v1); an update from version 2's
// (e4899ed: the machine and its pin in the core's store); an update from
// 0.4.0's (IndexedDB v3: the core's store and the home), every store and key
// kept; and two screens on one terminal (size_control, or with an hc that
// lacks it, the size of the last screen to resize). No update asks anything:
// the pins move to known_hosts.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/iwa.ts [--headed] [--shots <dir>]
//
// Exits 1 on a failed step or any CSP or Trusted Types violation.

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { root, startTestSshd, splitAddress, type Fixture } from "../support.ts";
import { addMachine, asked, closeMachineAdd, knownName, load, log, machineAdd, openApp, savedCore, screenOf, screenShows, setHidden, skipWelcome, spaceHere, spaceOn, spaces, startRig, STEP, typeIn, views, watch } from "./harness.ts";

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
/** Whether the in-app core keeps a screen for one of This computer's terminals, and its text there. */
function coreScreenOf(page: Page, address: string): Promise<{ screen: boolean; text: string }> {
  return page.evaluate((a) => {
    // deno-lint-ignore no-explicit-any
    const local = (Reflect.get(window, "herdrApp") as any).core.core.local;
    // deno-lint-ignore no-explicit-any
    const t = [...local.terms.values()].find((x: any) => x.record.address === a);
    return { screen: t?.screen !== undefined, text: t ? local.text(t, 0) : "" };
  }, address);
}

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

  // 1. The first run: the welcome opens, as herdr-app's on a first install, This computer listed; its Add a machine opens Add
  //    machine, which says to run `hc machine add` in a terminal; in This computer's, the host key is asked, the refused key's
  //    line shown, and once it is authorized the machine is added.
  const first = await openApp(rig, page, m1, "", (card) => shot(page, `1-first-run-${card}`));
  if (!first.line) problems.push("the first run did not show the device key's line where the machine refused it");
  if (!first.message?.includes(`Run \`hc machine add tester@${h1}:${p1}\` in a terminal.`)) problems.push(`Add machine said ${JSON.stringify(first.message)}`);
  const a1 = await asked(page);
  if (a1.welcome !== 1 || a1.machineAdd !== 1 || a1.hostKey !== 0 || a1.refused !== 0) problems.push(`the first run asked ${JSON.stringify(a1)}`);
  if (!(await page.evaluate(() => document.body.innerText)).includes("This computer")) problems.push("the sidebar does not list This computer");
  const here = await spaceHere(page);
  await screenShows(page, here, "added ");
  // The in-app core keeps a screen of its own for the terminal, on the window's ghostty engine.
  const coreScreen = await coreScreenOf(page, here);
  if (!coreScreen.screen || !coreScreen.text.includes("added ")) problems.push(`This computer's terminal has no screen in the core: ${JSON.stringify(coreScreen)}`);
  await shot(page, "1-first-run-this-computer");
  let saved = await savedCore(page);
  if (!saved.docs["herdr-app"]) problems.push(`This computer's layout is not in IndexedDB: docs ${JSON.stringify(Object.keys(saved.docs))}`);
  if (!saved.terminals.some((t) => t.address === here && t.state === "live")) problems.push(`This computer's terminal is not kept: ${JSON.stringify(saved.terminals)}`);
  if (!new RegExp(`^\\[${h1!.replace(/\./g, "\\.")}\\]:${p1} ssh-ed25519 AAAA\\S+$`, "m").test(saved.knownHosts)) problems.push(`known_hosts after the first run: ${saved.knownHosts}`);
  if (saved.config !== `Host ${h1}\n  HostName ${h1}\n  User tester\n  Port ${p1}\n`) problems.push(`~/.ssh/config after the first run: ${JSON.stringify(saved.config)}`);
  if (saved.machines.length !== 1 || saved.machines[0]?.target !== h1) problems.push(`after the first run the machines are ${JSON.stringify(saved.machines)}`);
  const files = await page.evaluate(async () => {
    const home = Reflect.get(window, "herdrHome") as { readTextFile(p: string): Promise<string | null>; writeTextFile?: unknown };
    return { pub: await home.readTextFile("~/.ssh/id_ed25519.pub"), key: await home.readTextFile("~/.ssh/id_ed25519"), writes: typeof home.writeTextFile };
  });
  if (files.pub !== `${first.line}\n`) problems.push(`~/.ssh/id_ed25519.pub is ${JSON.stringify(files.pub)}`);
  // The device key is a file, as on a laptop (app/device-key.ts); its contents stay out of the test's output.
  if (!files.key?.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n")) problems.push("~/.ssh/id_ed25519 is not an OpenSSH private key");
  if (files.writes !== "undefined") problems.push("the home's reader can write");
  await echoOn(page, m1, rig.sshd);
  await shot(page, "1-first-run");
  step("first run: the welcome with This computer, Add machine's run-in-a-terminal, hc machine add in This computer's terminal (the host key, the refused key's line), known_hosts and a Host written, a shell there");

  // 2. A relaunch: nothing asked, the same key (the only one authorized), the space again.
  const line = first.line!;
  await page.reload();
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  await echoOn(page, m1, rig.sshd);
  await noQuestions(page, "the relaunch");
  step("relaunch: connected, nothing asked, the space and its shell again");

  // 2b. A relaunch while the machine cannot be reached yet (a connect into a VPN not up): the window is drawn at once, not
  //     after the machine (it waited up to 6 s until 0.9.4); once the machine answers, its space and shell are back.
  rig.offline(true, true);
  const relaunched = Date.now();
  await page.reload();
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  const drawnMs = Date.now() - relaunched;
  if (drawnMs > 3000) problems.push(`with the machine unreachable, the window was drawn after ${drawnMs} ms`);
  rig.offline(false);
  await echoOn(page, m1, rig.sshd);
  // The relay's refusals while offline, as away.ts drops them: the browser logs each as an error.
  problems.splice(0, problems.length, ...problems.filter((p) => !/__bridge.*Unexpected response code: 503/.test(p)));
  await noQuestions(page, "the relaunch with the machine late");
  step(`relaunch with the machine unreachable: the window in ${drawnMs} ms, the space and its shell once it answers`);

  // 3. A second machine from the sidebar's machine menu; each terminal stays on its own machine.
  const f2 = await newSshd(line);
  await page.locator('[data-gk-id="sheet-machines"]').click();
  await page.getByText("Add machine", { exact: true }).first().click();
  await machineAdd(page).waitFor({ timeout: STEP });
  // The Host from the first run is listed, as added.
  await machineAdd(page).locator('[data-gk-id="ma-added"]').getByText(m1, { exact: true }).first().waitFor({ timeout: STEP })
    .catch(() => problems.push("Add machine does not list the first machine as added"));
  await shot(page, "3-add-machine");
  const second = await addMachine(page, f2, { expectHostKey: true, seen: (card) => (card === "add-machine-message" ? shot(page, "3-add-machine-message") : Promise.resolve()) });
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
    // Deviation 17: a Network page only where the build has network components, a group for each one.
    const built = JSON.parse(await readFile(join(root, "dist/iwa/app/build.json"), "utf8")) as { components: string[] };
    const nav = (await page.locator('[data-gk-id="st-nav"]').innerText()).split("\n").filter(Boolean);
    const wantNav = ["Settings", "Look", "Machines", ...(built.components.length ? ["Network"] : []), "Alerts", "Updates"];
    if (JSON.stringify(nav) !== JSON.stringify(wantNav)) problems.push(`Settings' sections with components [${built.components}]: ${nav.join(", ")}, not ${wantNav.join(", ")}`);
    if (built.components.length) {
      await page.locator('[data-gk-id="st-s-network"]').click();
      const groups = { tailscale: "This device:", wireguard: "Import a .conf", xray: "Import config.json" } as Record<string, string>;
      for (const [id, text] of Object.entries(groups)) {
        const has = await page.locator('[data-gk-id="st-body"]').getByText(text, { exact: false }).first().waitFor({ timeout: built.components.includes(id) ? STEP : 1000 }).then(() => true, () => false);
        if (has !== built.components.includes(id)) problems.push(`Settings > Network ${has ? "has" : "lacks"} the ${id} group with components [${built.components}]`);
      }
      await page.locator('[data-gk-id="st-s-machines"]').click();
      await page.locator('[data-gk-id="st-ssh-edit"]').waitFor({ timeout: STEP });
    }
    for (const m of [m1, m2]) await page.locator(`[data-gk-id="st-m-rename-${m}"]`).waitFor({ timeout: STEP }).catch(() => problems.push(`Settings does not list ${m}`));
    if (!(await s.innerText()).includes("2 Hosts. Add machine lists them.")) problems.push("Settings does not count the two Hosts of ~/.ssh/config");
    if (!(await s.innerText()).includes("This computer")) problems.push("Settings does not list This computer");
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
    step(`Settings: a Network page for components [${built.components}] (none: no page), both machines listed, ~/.ssh/config edited and saved in the app's home, the font size live in the terminal`);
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

  // 3d. This computer's files: the app's home in This computer's shell, Files on the pane's folder (as the shell's OSC 7
  //     says it), and herdr-app's readTextFile and exec there, as a mod calls them.
  {
    const id = (gk: string) => page.locator(`[data-gk-id="${gk}"]`).first();
    const until = async (probe: () => Promise<boolean>, what: string) => {
      for (const end = Date.now() + STEP; !(await probe().catch(() => false)); await page.waitForTimeout(150)) {
        if (Date.now() > end) throw new Error(`${what}: not within ${STEP} ms`);
      }
    };
    const homeText = (path: string) =>
      page.evaluate((p) => (Reflect.get(window, "herdrHome") as { home: string; readTextFile(p: string): Promise<string | null> }).readTextFile(p), path);
    const here = await spaceHere(page);
    await typeIn(page, here, "mkdir -p ~/e2e/docs/a && cd ~/e2e && echo hello from the home > hello.txt && echo written > new.txt && mv new.txt docs/a/moved.txt && cp hello.txt copy.txt && rm copy.txt && echo more >> hello.txt && ls docs/a && printf '%s-%s\\n' files ok\n");
    await screenShows(page, here, "files-ok");
    if ((await homeText("~/e2e/docs/a/moved.txt")) !== "written\n") problems.push(`~/e2e/docs/a/moved.txt holds ${JSON.stringify(await homeText("~/e2e/docs/a/moved.txt"))}`);
    if ((await homeText("~/e2e/new.txt")) !== null || (await homeText("~/e2e/copy.txt")) !== null) problems.push("mv or rm left a file in ~/e2e");
    if ((await homeText("~/e2e/hello.txt")) !== "hello from the home\nmore\n") problems.push(`~/e2e/hello.txt holds ${JSON.stringify(await homeText("~/e2e/hello.txt"))}`);
    // Files on This computer: the pane's folder (~/e2e), its tree and a file in the viewer.
    await id("panel-files").click();
    await until(async () => (await id("file-hello.txt").count()) === 1 && (await id("file-docs").count()) === 1, "Files lists ~/e2e");
    await id("file-hello.txt").click();
    await until(async () => (await page.locator('[data-gk-id="files"] .gk-editor').innerText()).includes("hello from the home"), "hello.txt in the viewer");
    await shot(page, "3d-files");
    await id("files-back").click();
    const api = await page.evaluate(async () => {
      const h = (Reflect.get(window, "herdrWindow") as any).ws.o.herdr;
      const home = (Reflect.get(window, "herdrHome") as { home: string }).home;
      const text = await h.readTextFile(`${home}/e2e/docs/a/moved.txt`);
      const ls = await h.exec("ls", [`${home}/e2e`]);
      const git = await h.exec("git", ["status"]).then(() => "ran", (e: Error) => e.message);
      return { text, ls, git };
    });
    if (api.text !== "written\n" || api.ls.stdout !== "docs\nhello.txt\n" || !api.git.includes('cannot start "git"')) problems.push(`the mod API on this computer: ${JSON.stringify(api)}`);
    await typeIn(page, here, "cd && rm -r ~/e2e && printf '%s-%s\\n' cleaned up\n");
    await screenShows(page, here, "cleaned-up");
    step("This computer's files: the app's home written, moved and removed in the shell, browsed in Files, readTextFile and exec there");
  }

  // 4. Hidden for long: both machines' connections are let go, and come back when shown.
  await page.goto(`${rig.origin}/?relay=${encodeURIComponent(rig.relayUrl)}&hiddenReleaseMs=1500`);
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  // A mark in This computer's terminal, to see again when its view is painted from the core's screen.
  const here4 = await spaceHere(page);
  await typeIn(page, here4, "printf '%s-%s\\n' local mark\n");
  await screenShows(page, here4, "local-mark");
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
  await spaceHere(page);
  await screenShows(page, here4, "local-mark");
  const after = await coreScreenOf(page, here4);
  if (!after.screen) problems.push("shown again: This computer's terminal has no screen in the core");
  step("hidden: both connections let go, both back when shown, the shells reattached, This computer's painted from the core's screen");

  // 5. A machine that no longer accepts the key: herdr-app's "needs login" in the sidebar and Settings, and
  //    `hc machine login` in This computer's terminal, which shows the device key's line, then logs in.
  const keys2 = await readFile(f2.authorizedKeys, "utf8");
  await writeFile(f2.authorizedKeys, keys2.replace(`${line}\n`, ""));
  await page.reload();
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  await page.getByText(`hc machine login ${m2}`, { exact: false }).first().waitFor({ timeout: 2 * STEP })
    .catch(() => problems.push("the sidebar does not say to run hc machine login"));
  if (await page.getByText("doesn't accept this app's key", { exact: false }).count()) problems.push("the sidebar still shows 0.4.0's refused-key line");
  await noQuestions(page, "a refused key at relaunch");
  await shot(page, "5-needs-login-sidebar");
  {
    const s = await settingsMachines(page);
    if (!(await s.innerText()).includes("needs a login: run")) problems.push("Settings does not say the machine needs a login");
    if (!(await s.innerText()).includes(`hc machine login ${m2}`)) problems.push("Settings does not give hc machine login");
    await shot(page, "5-needs-login-settings");
    await closeSettings(page);
  }
  {
    const here5 = await spaceHere(page);
    await typeIn(page, here5, `hc machine login ${m2}\n`);
    await screenShows(page, here5, `logging in to ${m2} failed`);
    const joined = (await screenOf(page, here5)).split("\n").map((r) => r.trimEnd()).join("");
    if (!joined.includes(line)) problems.push("hc machine login does not show the device key's line where the machine refuses it");
    await shot(page, "5-login-refused-terminal");
    await writeFile(f2.authorizedKeys, keys2);
    await typeIn(page, here5, `hc machine login ${m2}\n`);
    await screenShows(page, here5, `logged in to ${m2}: connected`);
    await shot(page, "5-login-terminal");
  }
  await echoOn(page, m2, f2);
  step("a refused key: herdr-app's needs login in the sidebar and Settings, hc machine login in This computer's terminal with the key's line, then connected");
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

  // 7. An update from version 2 (e4899ed): the core's machines and pins in IndexedDB v2, no ~/.ssh yet.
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
      // e4899ed's storage, as it wrote it (app/store.ts and app/boot.ts at e4899ed).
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
  step("update from version 2 (e4899ed): the welcome once, the machine, its pin (now in known_hosts) and the key carried over, nothing asked");
  await v2.close();

  // 7b. An update from 0.4.0: IndexedDB v3 as it left it (the key; the core's identity, machines, documents and flags; the
  //     home's ~/.ssh), every store and key kept, This computer's terminal and layout added beside them.
  // -sh: ssh-copy-id's script runs there (7c).
  const f6 = await startTestSshd(["-sh"]);
  extra.push(f6);
  const v4 = await rig.browser.newContext({ viewport: { width: 1280, height: 800 } });
  const four = await v4.newPage();
  watch(four, problems);
  await four.goto(`${rig.origin}/app/build.json`);
  const [h6, p6] = splitAddress(f6.address);
  const fx6 = await rig.fixture(f6);
  const status6 = await fx6.hc.call("server.status", {}, { timeoutMs: STEP });
  fx6.close();
  const machine6 = { name: "e2e-v4-box", target: "e2e-v4-box", via: false, temporary: false, session: null, id: String(status6.core.id), host: String(status6.core.name), version: "", keeps_running_after_logout: null, logout_linger_user: null };
  const config6 = `Host e2e-v4-box\n  HostName ${h6}\n  User tester\n  Port ${p6}\n`;
  const known6 = `# herdr-chromeos-pin ${knownName(f6.address)} ssh-ed25519 ${f6.fingerprint}\n`;
  const fourLine = await four.evaluate(
    `(async () => {
      ${OLD_KEY}
      // 0.4.0's storage, as it wrote it (app/store.ts, app/home.ts and app/boot.ts at 0.4.0).
      await new Promise((resolve, reject) => {
        const r = indexedDB.open("herdr-chromeos", 3);
        r.onupgradeneeded = () => { for (const n of ["keys", "core", "home"]) r.result.createObjectStore(n); };
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const tx = r.result.transaction(["keys", "core", "home"], "readwrite");
          tx.objectStore("keys").put(pair, "device-key");
          const core = tx.objectStore("core");
          core.put({ id: "fedcba9876543210fedcba9876543210", name: "herdr-chromeos" }, "identity");
          core.put([${JSON.stringify(machine6)}], "machines");
          core.put({ "e2e-note": { value: { kept: true }, version: 3 } }, "docs");
          core.put(true, "migrated-from-0.3");
          core.put(true, "known-hosts-in-home");
          const home = tx.objectStore("home");
          home.put(${JSON.stringify(config6)}, "/home/herdr-chromeos/.ssh/config");
          home.put(${JSON.stringify(known6)}, "/home/herdr-chromeos/.ssh/known_hosts");
          tx.oncomplete = () => (r.result.close(), resolve());
          tx.onerror = () => reject(tx.error);
        };
      });
      return line;
    })()`,
  ) as string;
  await appendFile(f6.authorizedKeys, `${fourLine}\n`);
  await load(rig, four);
  const welcomed6 = (await skipWelcome(four, 3000)) ? 1 : 0;
  await echoOn(four, "e2e-v4-box", f6);
  await noQuestions(four, "the update from 0.4.0", welcomed6);
  const here6 = await spaceHere(four);
  await typeIn(four, here6, "cat ~/.ssh/config\n");
  await screenShows(four, here6, `HostName ${h6}`);
  await four.waitForTimeout(500);
  const from4 = await savedCore(four);
  if (from4.version !== 3 || !from4.key) problems.push(`after the update from 0.4.0: database version ${from4.version}, key kept ${from4.key}`);
  if (from4.identity?.id !== "fedcba9876543210fedcba9876543210") problems.push(`the update from 0.4.0 changed the core's identity: ${JSON.stringify(from4.identity)}`);
  if (from4.machines.length !== 1 || from4.machines[0]?.target !== "e2e-v4-box") problems.push(`after the update from 0.4.0 the machines are ${JSON.stringify(from4.machines)}`);
  if (JSON.stringify(from4.docs["e2e-note"]) !== JSON.stringify({ value: { kept: true }, version: 3 })) problems.push(`the update from 0.4.0 lost a core document: ${JSON.stringify(from4.docs)}`);
  if (!from4.docs["herdr-app"]) problems.push("after the update from 0.4.0, This computer's layout is not kept");
  if (!from4.terminals.some((t) => t.address === here6)) problems.push(`after the update from 0.4.0, This computer's terminal is not kept: ${JSON.stringify(from4.terminals)}`);
  if (from4.config !== config6) problems.push(`the update from 0.4.0 changed ~/.ssh/config: ${JSON.stringify(from4.config)}`);
  if (!from4.knownHosts.includes(`${knownName(f6.address)} ssh-ed25519 AAAA`)) problems.push(`after the update from 0.4.0 known_hosts is ${JSON.stringify(from4.knownHosts)}`);
  await shot(four, "7b-update-from-0.4.0");
  step("update from 0.4.0 (IndexedDB v3): the key, the core's identity, machines and documents, and ~/.ssh kept; This computer's terminal and layout beside them; nothing asked");

  // 7c. The device key as a file (app/device-key.ts): after that update the older WebCrypto key still got in;
  //     ssh-copy-id puts the file's key there over it, rm forgets the older key, and the file's key gets in alone.
  //     Then Settings' export, imported in another window (another install or variant), gets in asking nothing.
  const homeText = (page: Page, path: string) =>
    page.evaluate((p) => (Reflect.get(window, "herdrHome") as { readTextFile(p: string): Promise<string | null> }).readTextFile(p), path);
  if (!(await homeText(four, "~/.ssh/id_ed25519_webcrypto.pub"))?.startsWith(fourLine)) problems.push("after the update, ~/.ssh/id_ed25519_webcrypto.pub is not the older key's line");
  // Through This computer's shell (a mod's exec): OpenSSH's ssh-copy-id in bash cannot use the older key,
  // which WebCrypto holds and never gives out, and its 127.0.0.1 is the in-app Linux's own.
  const copied = await four.evaluate(() => (Reflect.get(window, "herdrWindow") as any).ws.o.herdr.exec("ssh-copy-id", ["e2e-v4-box"]));
  if (!`${copied.stdout}${copied.stderr}`.includes("Number of key(s) added: 1")) problems.push(`ssh-copy-id in This computer's shell: ${JSON.stringify(copied)}`);
  await typeIn(four, here6, "rm ~/.ssh/id_ed25519_webcrypto; ls ~/.ssh\n");
  await four.waitForTimeout(500);
  if ((await homeText(four, "~/.ssh/id_ed25519_webcrypto")) !== null) problems.push("rm ~/.ssh/id_ed25519_webcrypto did not forget the older key");
  const fileLine = (await homeText(four, "~/.ssh/id_ed25519.pub"))!.trim();
  // A picked folder, as ChromeOS's picker gives one: here the window's own private storage.
  const pickOpfs = () => {
    Reflect.set(window, "showDirectoryPicker", async () => (await navigator.storage.getDirectory()).getDirectoryHandle("pick", { create: true }));
  };
  await v4.addInitScript(pickOpfs);
  await load(rig, four);
  await skipWelcome(four, 1500);
  await echoOn(four, "e2e-v4-box", f6);
  await noQuestions(four, "the file's key alone");
  await settingsMachines(four);
  await four.locator('[data-gk-id="st-backup-export"]').click();
  await four.locator('[data-gk-id="st-backup-status"]').filter({ hasText: "Exported" }).waitFor({ timeout: STEP });
  await shot(four, "7c-export");
  await closeSettings(four);
  const exported = (await four.evaluate(async () => {
    const out: Record<string, string> = {};
    const walk = async (d: FileSystemDirectoryHandle, at: string) => {
      for await (const [name, h] of d as unknown as AsyncIterable<[string, FileSystemHandle]>) {
        if (h.kind === "directory") await walk(h as FileSystemDirectoryHandle, `${at}${name}/`);
        else out[`${at}${name}`] = await (await (h as FileSystemFileHandle).getFile()).text();
      }
    };
    await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle("pick"), "");
    return out;
  })) as Record<string, string>;
  const folder = Object.keys(exported)[0]?.split("/")[0] ?? "";
  for (const f of ["README.txt", "home/.ssh/config", "home/.ssh/id_ed25519", "home/.ssh/id_ed25519.pub", "core/machines.json", "core/docs.json"]) {
    if (!(`${folder}/${f}` in exported)) problems.push(`the export has no ${f}: ${Object.keys(exported).join(", ")}`);
  }
  if (Object.keys(exported).some((f) => f.includes("webcrypto"))) problems.push("the export carries the older key's handle");
  await v4.close();

  const v5 = await rig.browser.newContext({ viewport: { width: 1280, height: 800 } });
  // The folder the export made, picked in the other window: the backup itself.
  await v5.addInitScript((name: string) => {
    Reflect.set(window, "showDirectoryPicker", async () => (await (await navigator.storage.getDirectory()).getDirectoryHandle("pick", { create: true })).getDirectoryHandle(name));
  }, folder);
  const five = await v5.newPage();
  watch(five, problems);
  await five.goto(`${rig.origin}/app/build.json`);
  await five.evaluate(async (files: Record<string, string>) => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("pick", { create: true });
    for (const [path, text] of Object.entries(files)) {
      const parts = path.split("/");
      let d = root;
      for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
      const w = await (await d.getFileHandle(parts.at(-1)!, { create: true })).createWritable();
      await w.write(text);
      await w.close();
    }
  }, exported);
  await load(rig, five);
  await skipWelcome(five, 3000);
  if ((await homeText(five, "~/.ssh/id_ed25519.pub"))?.trim() === fileLine) problems.push("the other window had the same key before the import");
  await settingsMachines(five);
  await five.locator('[data-gk-id="st-backup-import"]').click();
  await five.locator('[data-gk-id="st-backup-pick"]').click();
  await five.waitForEvent("load", { timeout: STEP });
  await five.waitForSelector("body[data-ready]", { timeout: STEP });
  await skipWelcome(five, 1500);
  if ((await homeText(five, "~/.ssh/id_ed25519.pub"))?.trim() !== fileLine) problems.push("after the import, the other window's device key is not the export's");
  await echoOn(five, "e2e-v4-box", f6);
  await noQuestions(five, "after the import");
  await shot(five, "7c-imported");
  step("the device key as a file: the older key gets in until ssh-copy-id, rm forgets it, then Settings' export, imported in another window, gets in asking nothing");
  await v5.close();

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
