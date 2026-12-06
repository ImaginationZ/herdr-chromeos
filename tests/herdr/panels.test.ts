// herdr-app's Files and Changes panels and its worktree dialog, unchanged,
// in Chromium under the IWA's content security policy, over the in-app core
// with a testsshd machine (PLAN.md, M5, step 6). The machine holds a git
// repository with changes (tests/herdr/fixtures/proj.sh); every git, sh and
// file read the mods make goes through the core's machine.exec with `on`.
// Also the agents list and new-menu with a program that reports its status
// over OSC 7501, as a coding agent does.
//
//   bun test tests/herdr/panels.test.ts

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { IWA_CSP, LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { memoryStorage, startCore, type ByteLink, type InAppCore } from "../../src/core/index.ts";
import { startMachines, type Machines } from "../core/machines-ssh.ts";
import { buildE2e } from "./build.ts";

const STEP = 20_000;
const SHOTS = process.env.SPIKE_SHOTS ?? join(import.meta.dir, "../../dist/herdr-e2e-shots");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ttf": "font/ttf", ".wasm": "application/wasm",
};

let ms: Machines;
let core: InAppCore;
let server: ReturnType<typeof Bun.serve>;
let browser: Browser;
let page: Page;
let repo = "";
const problems: string[] = [];

function serve(dir: string) {
  type Data = { data: Set<(b: Uint8Array) => void>; close: Set<(e: Error | undefined) => void> };
  return Bun.serve<Data, never>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/core") {
        return srv.upgrade(req, { data: { data: new Set(), close: new Set() } }) ? undefined : new Response("no upgrade", { status: 400 });
      }
      let path = normalize(join(dir, decodeURIComponent(url.pathname)));
      if (!path.startsWith(dir)) return new Response(null, { status: 403 });
      try {
        if ((await stat(path)).isDirectory()) path = join(path, "index.html");
        return new Response(await readFile(path), { headers: {
          "Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
          "Content-Security-Policy": IWA_CSP,
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
        } });
      } catch {
        return new Response(null, { status: 404 });
      }
    },
    websocket: {
      open(ws) {
        const link: ByteLink = {
          send: (b) => void ws.sendBinary(b),
          onData: (l) => (ws.data.data.add(l), () => ws.data.data.delete(l)),
          onClose: (l) => (ws.data.close.add(l), () => ws.data.close.delete(l)),
          close: () => ws.close(),
        };
        core.serve(link);
      },
      message(ws, message) {
        const bytes = typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
        for (const l of ws.data.data) l(bytes);
      },
      close(ws) {
        for (const l of ws.data.close) l(undefined);
      },
    },
  });
}

const e2e = (p: Page, f: string) => p.evaluate(`(async () => { const s = window.__e2e; return ${f}; })()`) as Promise<any>;
async function until<T>(probe: () => Promise<T | undefined | false | null>, what: string, ms = STEP): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false && v !== null) return v as T;
    if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const git = (...args: string[]) => Bun.$`git -C ${repo} ${args}`.quiet().text();
const id = (p: Page, gk: string) => p.locator(`[data-gk-id="${gk}"]`).first();
const textOf = async (p: Page, sel: string) => (await p.locator(sel).first().innerText().catch(() => "")) ?? "";
/** A theme color as the page computes it (rgb or rgba). */
const css = (p: Page, color: string) => p.evaluate((c) => {
  const n = document.createElement("div");
  n.style.color = c;
  document.body.append(n);
  const v = getComputedStyle(n).color;
  n.remove();
  return v;
}, color);

beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  const dir = await buildE2e();
  ms = await startMachines();
  core = await startCore({ storage: memoryStorage(), openLink: ms.openLink, name: "herdr-chromeos", log: () => {} });
  // The repository, in the machine's home: what its shell, git and sh see.
  repo = join(ms.fixtures[0].scratch, "proj");
  await Bun.$`sh ${join(import.meta.dir, "fixtures/proj.sh")} ${repo} git`.quiet();
  server = serve(dir);
  browser = await chromium.launch({ args: LAUNCH_ARGS });
  // Light, as the Herdr app in docs/reference.md draws, for frames to set side by side.
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
  page = await context.newPage();
  await page.exposeFunction("__violation", (s: string) => problems.push(`csp: ${s}`));
  await page.addInitScript(() =>
    addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector("body[data-ready]", { timeout: STEP });
  await page.evaluate(() => document.fonts.ready);
}, 120_000);
// A failed step leaves no overlay behind for the next, and says what the mods threw.
afterEach(async () => {
  const errors = await e2e(page, "s.errors()").catch(() => []);
  if (errors.length) console.log("mod errors:", errors);
  for (const o of await e2e(page, "s.overlays()").catch(() => [])) await e2e(page, `s.herdr.closeOverlay(${JSON.stringify(o)})`).catch(() => {});
});
afterAll(async () => {
  await browser?.close();
  server?.stop(true);
  await core?.stop();
  await ms?.stop();
});

describe("Files, Changes and worktree over the in-app core", () => {
  let space = "";

  test("a space on m1 in the repository; the tab row has Files and Changes", async () => {
    const r = await e2e(page, `s.herdr.hc(["machine", "add", ${JSON.stringify(ms.fixtures[0].address)}, "--name", "m1", "--json"])`);
    expect(r.code).toBe(0);
    await until(async () => (await e2e(page, "s.herdr.machines()")).some((m: any) => m.name === "m1" && m.layout === "ready"), "m1 ready");
    await e2e(page, `s.herdr.run("space.new", { machine: "m1", folder: ${JSON.stringify(repo)} })`);
    space = await until(async () => (await e2e(page, "s.herdr.spaces()"))[0]?.id, "the space");
    await until(async () => (await e2e(page, "s.herdr.panes()")).length === 1, "its pane");
    // sheet-tabs draws the panel buttons, with labels at this width (workspace.panels unset: both).
    expect(await id(page, "panel-files").innerText()).toBe("Files");
    expect(await id(page, "panel-changes").innerText()).toBe("Changes");
    expect(await page.locator('[data-node="panel"]').count()).toBe(0);
  }, 60_000);

  test("Files: the folder's tree, git marks, folders open on click", async () => {
    await id(page, "panel-files").click();
    await until(async () => (await page.locator('[data-node="panel"]').count()) === 1, "the panel shows");
    const panel = page.locator('[data-slot="files"][data-mod="files"]');
    await until(async () => (await panel.innerText()).includes("README.md"), "the listing");
    const box = (await page.locator('[data-node="panel"]').boundingBox())!;
    expect(Math.round(box.width)).toBe(368);
    // Folders first, then files, by name; .git is skipped; old.txt was deleted.
    const rows = await page.locator('[data-gk-id^="file-"]').evaluateAll((ns) => ns.map((n) => (n as HTMLElement).dataset.gkId));
    expect(rows).toEqual(["file-docs", "file-src", "file-README.md", "file-package.json"]);
    expect(await textOf(page, '[data-gk-id="files"]')).toContain("proj"); // the folder's name in the header
    await id(page, "file-src").click();
    await until(async () => (await page.locator('[data-gk-id="file-src/main.js"]').count()) === 1, "src opens");
    expect(await id(page, "file-src/main.js").innerText()).toContain("M"); // modified
    await id(page, "file-docs").click();
    await until(async () => (await id(page, "file-docs/new.md").innerText().catch(() => "")).includes("A"), "docs/new.md marked A (new)");
    expect(await id(page, "file-docs/notes.txt").innerText()).not.toMatch(/\b[AMDU]\b/);
    await page.screenshot({ path: join(SHOTS, "s6-files.png") });
  }, 60_000);

  test("Files: a file opens in the read-only code viewer, highlighted, in the terminal font", async () => {
    await id(page, "file-src/main.js").click();
    const editor = page.locator('[data-gk-id="files"] .gk-editor');
    await until(async () => (await editor.count()) === 1 && (await editor.innerText()).includes("class Thing"), "the file's text");
    expect(await textOf(page, '[data-gk-id="files"]')).toContain("src/main.js"); // the path in the header
    // 13 lines, numbered; the first line is the cursor's.
    const nums = await editor.locator("div[style*='sticky'] > div").allInnerTexts();
    expect(nums.slice(0, 3)).toEqual(["1", "2", "3"]);
    expect(nums.at(-1)).toBe("13");
    const theme = await e2e(page, "s.herdr.theme()");
    const settings = await e2e(page, "s.herdr.settings()");
    // files' syntax colors: keyword ansi5, string ansi2, comment dim, function ansi4, type ansi3, number ansi1.
    const color = (word: string) => editor.locator("span", { hasText: new RegExp(`^\\s*${word}$`) }).first().evaluate((n) => getComputedStyle(n).color);
    expect(await color("export")).toBe(await css(page, theme.ansi5));
    expect(await color("herdr")).toBe(await css(page, theme.ansi2)); // the quotes are punctuation, plain, as in herdr-app
    expect(await color("A small module.")).toBe(await css(page, theme.dim)); // and so is the comment's `//`
    expect(await color("load")).toBe(await css(page, theme.ansi4));
    expect(await color("Thing")).toBe(await css(page, theme.ansi3));
    expect(await color("42")).toBe(await css(page, theme.ansi1));
    const font = await editor.evaluate((n) => [getComputedStyle(n).fontFamily, getComputedStyle(n).fontSize]);
    expect(font[0]).toContain(settings.font_family);
    expect(font[1]).toBe(`${settings.font_size}px`);
    // Read-only: typing changes nothing; Ctrl+A and copy give the whole text.
    await editor.click();
    await page.keyboard.type("xyz");
    expect(await editor.innerText()).not.toContain("xyz");
    await page.screenshot({ path: join(SHOTS, "s6-file-view.png") });
    await id(page, "files-back").click();
    await until(async () => (await page.locator('[data-gk-id="files-tree"]').count()) === 1, "back to the tree");
  }, 60_000);

  test("Changes: the changed files, their counts, and the first file's diff", async () => {
    await id(page, "panel-changes").click();
    const panel = page.locator('[data-gk-id="changes"]');
    await until(async () => (await panel.innerText()).includes("3 files"), "three files");
    const list = await textOf(page, '[data-gk-id="changes-list"]');
    expect(list).toContain("old.txt");
    expect(list).toContain("main.js");
    expect(list).toContain("new.md");
    expect(await panel.innerText()).toContain("+7");
    expect(await panel.innerText()).toContain("−5");
    expect(await id(page, "change-old.txt").innerText()).toMatch(/^D/);
    expect(await id(page, "change-src/main.js").innerText()).toMatch(/^M/);
    expect(await id(page, "change-docs/new.md").innerText()).toMatch(/^A/);
    // The first file's diff opens by itself: old.txt's two deleted lines.
    const diff = id(page, "changes-diff");
    await until(async () => (await diff.innerText()).includes("old"), "old.txt's diff");
    expect(await diff.innerText()).toContain("@@ -1,2 +0,0 @@");
  }, 60_000);

  test("Changes: a click shows main.js's diff in the virtual list, numbered, red and green", async () => {
    await id(page, "change-src/main.js").click();
    const diff = id(page, "changes-diff");
    await until(async () => (await diff.innerText()).includes("class Thing"), "main.js's diff");
    const theme = await e2e(page, "s.herdr.theme()");
    const settings = await e2e(page, "s.herdr.settings()");
    const height = Math.ceil(settings.font_size * 1.8);
    // 16 rows (the hunk header and 15 lines), each rowHeight high, as v_virtual_list places them.
    const rows = await diff.evaluate((n) => [...n.firstElementChild!.children].map((c) => [(c as HTMLElement).style.top, (c as HTMLElement).style.height, (c as HTMLElement).innerText]));
    expect(rows).toHaveLength(16);
    expect(rows[1]).toEqual([`${height}px`, `${height}px`, "1\n// A small module."]);
    const bg = (i: number) => diff.evaluate((n, i) => getComputedStyle(n.firstElementChild!.children[i]!.firstElementChild!).backgroundColor, i);
    expect(await bg(2)).toBe(await css(page, `${theme.ansi1}18`));
    expect(await bg(3)).toBe(await css(page, `${theme.ansi2}18`));
    // The selected row; a new file shows as all added.
    await page.mouse.move(0, 400);
    expect(await id(page, "change-src/main.js").evaluate((n) => getComputedStyle(n).backgroundColor)).toBe(await css(page, theme.selected));
    await page.screenshot({ path: join(SHOTS, "s6-changes.png") });
    await id(page, "change-docs/new.md").click();
    await until(async () => (await diff.innerText()).includes("@@ -0,0 +1,3 @@"), "new.md as added lines");
    expect(await diff.innerText()).toContain("A new file.");
  }, 60_000);

  test("Changes: a long diff draws only the rows on screen, and scrolls", async () => {
    const long = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    await Bun.write(join(repo, "docs/long.txt"), long);
    await until(async () => (await textOf(page, '[data-gk-id="changes"]')).includes("4 files"), "the poll finds long.txt", 30_000);
    await id(page, "change-docs/long.txt").click();
    const diff = id(page, "changes-diff");
    await until(async () => (await diff.innerText()).includes("line 1\n"), "long.txt's diff");
    const drawn = await diff.evaluate((n) => n.firstElementChild!.children.length);
    expect(drawn).toBeGreaterThan(5);
    expect(drawn).toBeLessThan(60);
    await diff.evaluate((n) => (n.scrollTop = n.scrollHeight));
    await until(async () => (await diff.innerText()).includes("line 400"), "the last rows after a scroll");
    await Bun.$`rm ${join(repo, "docs/long.txt")}`.quiet();
  }, 60_000);

  test("worktree from the space's menu: New worktree makes a checkout and a space there", async () => {
    // worktrees.directory from appHome()'s settings.json, as herdr-app's worktree reads it.
    const dir = join(ms.fixtures[0].scratch, "wt");
    await e2e(page, `(async () => { const f = s.herdr.appHome() + "/settings.json"; const t = await s.herdr.readTextFile(f); const v = t ? JSON.parse(t) : {}; v.worktrees = { directory: ${JSON.stringify(dir)} }; await s.herdr.writeTextFile(f, JSON.stringify(v, null, 2), t); })()`);
    // sheet-side's space menu offers worktrees once it knows the space is in git.
    const row = page.locator('[data-slot="spaces"]').getByText("proj").first();
    await row.click({ button: "right" });
    const menu = page.locator("[data-overlay-body]").last();
    // The menu asks git on the machine before it lists them.
    await until(async () => (await menu.innerText().catch(() => "")).includes("New worktree"), "the space menu's New worktree");
    expect(await menu.innerText()).toContain("Open worktree");
    expect(await menu.innerText()).not.toContain("Remove worktree"); // the main checkout
    await page.locator("[data-overlay-body]").last().getByText("New worktree").click();
    const dialog = page.locator('[data-gk-id="worktree"]');
    await until(async () => (await dialog.innerText()).includes("New worktree of proj"), "the dialog").catch(async (e) => { console.log("dialog:", await dialog.innerText().catch(() => "?")); throw e; });
    // The machine's home is the fixture's scratch folder, so the folder shows as ~/…
    expect(await dialog.innerText()).toContain("A new space on a checkout in ~/wt/proj/.");
    await page.screenshot({ path: join(SHOTS, "s6-worktree-new.png") });
    await until(() => page.evaluate(() => document.activeElement?.tagName === "INPUT"), "the branch input has the keyboard");
    await page.keyboard.type("feature/x");
    await page.keyboard.press("Enter");
    const path = `${dir}/proj/feature-x`;
    await until(async () => (await e2e(page, "s.herdr.spaces()")).length === 2, "a second space");
    const spaces = await e2e(page, "s.herdr.spaces()");
    const made = spaces.find((s: any) => s.id !== space);
    expect([made.machine, made.folder, made.active]).toEqual(["m1", path, true]);
    expect(existsSync(join(path, "src/main.js"))).toBe(true);
    expect(await git("worktree", "list", "--porcelain")).toContain(`worktree ${path}\nHEAD`);
    expect(await git("branch", "--list", "feature/x")).toContain("feature/x");
  }, 90_000);

  test("worktree: Open lists the checkouts, and Enter shows the space of one", async () => {
    await e2e(page, `s.herdr.run("space.select", { id: ${JSON.stringify(space)} })`);
    // As new-menu opens it.
    await e2e(page, `s.herdr.openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: ${JSON.stringify(space)}, action: "open" } })`);
    const dialog = page.locator('[data-gk-id="worktree"]');
    await until(async () => (await dialog.innerText()).includes("2 checkouts"), "two checkouts");
    const text = await dialog.innerText();
    expect(text).toContain("Open worktree of proj");
    expect(text).toContain("main checkout");
    expect(text).toContain("feature/x");
    expect((text.match(/\bopen\b/g) ?? []).length).toBeGreaterThanOrEqual(2); // both are shown by a space
    await page.screenshot({ path: join(SHOTS, "s6-worktree-open.png") });
    await page.keyboard.type("feature");
    await until(async () => (await dialog.innerText()).includes("1/2 checkouts"), "filtered");
    await page.keyboard.press("Enter");
    await until(async () => (await e2e(page, "s.herdr.spaces()")).find((s: any) => s.active)?.id !== space, "the worktree's space shown");
    expect(await e2e(page, "s.overlays()")).toEqual([]);
  }, 60_000);

  test("worktree: Remove closes the space and deletes the checkout; the branch stays", async () => {
    const wt = (await e2e(page, "s.herdr.spaces()")).find((s: any) => s.active);
    await e2e(page, `s.herdr.openOverlay({ mod: "worktree", kind: "dialog", width: 440, height: 260, props: { space: ${JSON.stringify(wt.id)}, action: "remove" } })`);
    const dialog = page.locator('[data-gk-id="worktree"]');
    await until(async () => (await dialog.innerText()).includes("Closes the space and deletes"), "the question");
    expect(await dialog.innerText()).toContain(`Remove worktree ${wt.name}?`);
    expect(await dialog.innerText()).toContain("↵ remove · esc cancel");
    await page.screenshot({ path: join(SHOTS, "s6-worktree-remove.png") });
    await page.keyboard.press("Enter");
    await until(async () => (await e2e(page, "s.herdr.spaces()")).length === 1, "the space closed", 30_000);
    await until(async () => !existsSync(wt.folder), "the checkout deleted", 30_000);
    expect(await git("worktree", "list", "--porcelain")).not.toContain(wt.folder);
    expect(await git("branch", "--list", "feature/x")).toContain("feature/x");
    await until(async () => (await e2e(page, "s.overlays()")).length === 0, "the dialog closes");
    // The main checkout is not removed.
    await e2e(page, `s.herdr.openOverlay({ mod: "worktree", kind: "dialog", width: 440, height: 260, props: { space: ${JSON.stringify(space)}, action: "remove" } })`);
    await until(async () => (await dialog.innerText()).includes("This is the repository's main checkout, not a worktree."), "refused");
    await page.keyboard.press("Escape");
    await until(async () => (await e2e(page, "s.overlays()")).length === 0, "closed");
  }, 90_000);

  test("Changes: Commit runs git add and commit on the machine", async () => {
    await e2e(page, `s.herdr.run("space.select", { id: ${JSON.stringify(space)} })`);
    // sheet-tabs keeps each space's panel (savePanel): this space's was Changes.
    await until(async () => (await page.locator('[data-gk-id="changes"]').count()) === 1, "the space's Changes panel again");
    // The input is InputState's one node, moved into each render's frame: focus it as a click does.
    await page.locator('[data-gk-id="commit-message"] input').focus();
    await page.keyboard.type("Change the module");
    await page.keyboard.press("Enter");
    // The machine's git has no identity yet: the mod shows git's own refusal, and keeps the message.
    await until(async () => (await textOf(page, '[data-gk-id="changes"]')).includes("Commit failed: Error: Author identity unknown"), "git's refusal", 30_000)
      .catch(async (e) => { console.log("changes:", JSON.stringify(await textOf(page, '[data-gk-id="changes"]')), "input:", JSON.stringify(await page.locator('[data-gk-id="commit-message"] input').inputValue())); throw e; });
    expect(await page.locator('[data-gk-id="commit-message"] input').inputValue()).toBe("Change the module");
    await git("config", "user.name", "Tester");
    await git("config", "user.email", "tester@example.invalid");
    // Enter commits once the refresh after the failure is done (commit() waits for no load).
    await until(async () => {
      if ((await textOf(page, '[data-gk-id="changes"]')).includes("No uncommitted changes")) return true;
      await page.locator('[data-gk-id="commit-message"] input').focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(1000);
      return false;
    }, "committed", 30_000).catch(async (e) => { console.log("changes:", JSON.stringify(await textOf(page, '[data-gk-id="changes"]'))); throw e; });
    expect(await page.locator('[data-gk-id="commit-message"] input').inputValue()).toBe("");
    expect((await git("log", "-1", "--format=%s")).trim()).toBe("Change the module");
    expect((await git("status", "--porcelain")).trim()).toBe("");
  }, 60_000);

  test("new-menu lists the machine's agents; one started from it reports over OSC 7501, and the sidebar and its tab show its status", async () => {
    // A stand-in for Claude Code on m1: `claude` on its login shell's PATH. It
    // reports working with app=claude-code (programs.json's match for Claude
    // Code), then the state in each line typed into it.
    const home = ms.fixtures[0].scratch;
    mkdirSync(join(home, "bin"), { recursive: true });
    await Bun.write(join(home, "bin/claude"),
      "#!/bin/sh\nreport() { printf '\\033]7501;state=%s:app=claude-code\\033\\\\' \"$1\"; }\nreport working\nwhile read -r s; do report \"$s\"; done\n");
    await Bun.$`chmod 755 ${join(home, "bin/claude")}`.quiet();
    await Bun.write(join(home, ".zshrc"), `${await Bun.file(join(home, ".zshrc")).text()}PATH="$HOME/bin:$PATH"\n`);
    await e2e(page, `s.herdr.run("space.select", { id: ${JSON.stringify(space)} })`);
    const tabs = (await e2e(page, "s.herdr.panes()")).length;
    // sheet-tabs' + opens new-menu, as a popup.
    await id(page, "tab-new").click();
    const menu = page.locator('[data-gk-id="new-menu"]');
    await until(async () => (await id(page, "claude").innerText().catch(() => "")).includes("Claude Code"), "Claude Code listed");
    // knownAgents({ on: "m1" }) asked m1's login shell: the stand-in is installed and comes first, so 1 starts it.
    expect(await id(page, "claude").innerText()).toBe("Claude Code\n1");
    const rows = await menu.locator(":scope > div").allInnerTexts();
    expect(rows[0]).toMatch(/^Terminal\nCtrl ⇧ T|^Terminal/);
    expect(rows[1]).toBe("Start an agent");
    const text = await menu.innerText();
    for (const row of ["New space", "New worktree…", "Open worktree…"]) expect(text).toContain(row);
    expect(text).toContain("not installed"); // two of the rest, as herdr-app shows them
    await page.screenshot({ path: join(SHOTS, "s6-new-menu.png") });
    await page.keyboard.press("1");
    await until(async () => (await e2e(page, "s.herdr.panes()")).length === tabs + 1, "the agent's tab");
    // The core reads the report; agents() has it, as the sidebar's list.
    const agent = await until(async () => (await e2e(page, "s.herdr.agents()")).find((a: any) => a.status === "working"), "a working agent");
    expect(agent.program?.name ?? agent.program).toContain("Claude Code");
    const row = id(page, `agent-${agent.address}`);
    await until(async () => (await row.count()) === 1, "the sidebar's row");
    expect(await textOf(page, '[data-slot="agents"]')).toContain("Working");
    // The kit draws an svg as a mask in the text color: the spinner, in the working color, in the row and on the tab.
    const theme = await e2e(page, "s.herdr.theme()");
    const working = await css(page, theme.working);
    const spinners = (sel: string) => page.locator(sel).evaluateAll((ns, c) =>
      ns.filter((n) => (n as HTMLElement).style.maskImage.includes("spinner.svg") && getComputedStyle(n).color === c).length, working);
    // The row can be drawn a frame before its spinner (a slow machine): wait for both, then count exactly one each.
    await until(async () => (await spinners(`[data-gk-id="agent-${agent.address}"] span`)) > 0 && (await spinners('[data-slot="tabs"] span')) > 0, "the spinners");
    expect(await spinners(`[data-gk-id="agent-${agent.address}"] span`)).toBe(1);
    expect(await spinners('[data-slot="tabs"] span')).toBe(1);
    await page.screenshot({ path: join(SHOTS, "s6-agent-working.png") });
    // It asks for the person: Needs you, and a dot on its tab.
    await page.locator(`[data-terminal="${agent.address}"]`).click();
    await page.keyboard.type("blocked\n");
    await until(async () => (await e2e(page, "s.herdr.agents()")).find((a: any) => a.address === agent.address)?.status === "blocked", "blocked");
    await until(async () => (await textOf(page, '[data-slot="agents"]')).includes("Needs you"), "Needs you in the sidebar");
    const blocked = await css(page, theme.blocked);
    await until(() => page.locator('[data-slot="tabs"] div').evaluateAll((ns, c) => ns.some((n) => getComputedStyle(n).backgroundColor === c), blocked), "the tab's dot");
    await page.screenshot({ path: join(SHOTS, "s6-agent-blocked.png") });
    // The agents mod's sort menu, as the sidebar opens it.
    await e2e(page, `s.herdr.openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } })`);
    await until(async () => (await textOf(page, "[data-overlay-body]")).includes("Sort agents"), "the sort menu");
    await page.keyboard.press("Escape");
    await until(async () => (await e2e(page, "s.overlays()")).length === 0, "closed");
    await page.locator(`[data-terminal="${agent.address}"]`).click();
    await page.keyboard.type("idle\n");
    await until(async () => (await e2e(page, "s.herdr.agents()")).find((a: any) => a.address === agent.address)?.status === "idle", "idle");
  }, 90_000);

  test("deviation 15: an unshown pane's terminal lets go of its stream after a while, its status stays right, and shown again it attaches and repaints", async () => {
    const agent = (await e2e(page, "s.herdr.agents()")).find((a: any) => a.status === "idle" && String(a.program?.name ?? a.program).includes("Claude"));
    expect(agent).toBeDefined();
    const addr = agent.address as string;
    const panes = await e2e(page, "s.herdr.panes()");
    const mine = panes.find((p: any) => p.terminal === addr);
    const other = panes.find((p: any) => p.terminal && p.tab !== mine.tab);
    expect(other).toBeDefined();
    const view = (f: string) => e2e(page, `(() => { const t = s.ws.terminals.get(${JSON.stringify(addr)}); return ${f}; })()`);
    expect(await view("t.detached === false && t.stream?.state === 'open'")).toBe(true);
    // Shown, a terminal keeps its stream however long; the wait starts once its pane is not drawn.
    await e2e(page, "s.ws.idleDetachMs = 800");
    await page.waitForTimeout(1200);
    expect(await view("t.detached")).toBe(false);
    await e2e(page, `s.herdr.run("tab.select", { id: ${JSON.stringify(other.tab)} })`);
    await page.waitForTimeout(300);
    expect(await view("t.detached === false && t.stream !== null")).toBe(true);
    await until(() => view("t.detached === true && t.stream === null && t.element.dataset.detached === 'true'"), "the view lets go of its stream");
    // No view: terminalRows() answers null, as herdr.d.ts says without an attached one.
    expect(await e2e(page, `s.herdr.terminalRows(${JSON.stringify(addr)}, 0, 1)`)).toBeNull();
    // The program asks for the person while no view is attached: the core's events still say so.
    await e2e(page, `s.app.core.call("terminal.send", { terminal: ${JSON.stringify(addr)}, text: "blocked\\r" })`);
    await until(async () => (await e2e(page, "s.herdr.agents()")).find((a: any) => a.address === addr)?.status === "blocked", "blocked while detached");
    await until(async () => (await textOf(page, '[data-slot="agents"]')).includes("Needs you"), "Needs you in the sidebar");
    const blocked = await css(page, (await e2e(page, "s.herdr.theme()")).blocked);
    await until(() => page.locator('[data-slot="tabs"] div').evaluateAll((ns, c) => ns.some((n) => getComputedStyle(n).backgroundColor === c), blocked), "the tab's dot");
    expect(await view("t.detached")).toBe(true);
    // Shown again: it attaches (a reattach, claiming nothing), and the core repaints what came meanwhile.
    await e2e(page, `s.herdr.run("tab.select", { id: ${JSON.stringify(mine.tab)} })`);
    await until(() => view("t.detached === false && t.stream?.state === 'open' && !t.element.dataset.detached"), "attached again");
    await until(async () => (await e2e(page, `s.screenText(${JSON.stringify(addr)})`))?.includes("blocked"), "the screen repainted");
    await page.locator(`[data-terminal="${addr}"]`).click();
    await page.keyboard.type("idle\n");
    await until(async () => (await e2e(page, "s.herdr.agents()")).find((a: any) => a.address === addr)?.status === "idle", "typing reaches it again");
    await e2e(page, "s.ws.idleDetachMs = 120000");
  }, 90_000);

  test("the welcome's page 3: the panels picked are the tab bar's buttons, and one turned on shows", async () => {
    await e2e(page, `s.herdr.run("app.welcome", {})`);
    const w = page.locator('[data-gk-id="welcome"]');
    await until(async () => (await w.count()) === 1, "the welcome");
    await id(page, "w-next").click();
    await id(page, "w-next").click();
    await until(async () => (await w.innerText()).includes("Choose your panels"), "page 3");
    // The first look picks none: the tab bar has no panel buttons.
    expect(await e2e(page, `s.herdr.shared("workspace.panels")`)).toEqual([]);
    await until(async () => (await page.locator('[data-gk-id="panel-files"], [data-gk-id="panel-changes"]').count()) === 0, "no panel buttons");
    await page.screenshot({ path: join(SHOTS, "s6-welcome-panels.png") });
    await id(page, "w-panel-files").click();
    expect(await e2e(page, `s.herdr.shared("workspace.panels")`)).toEqual(["files"]);
    await until(async () => (await page.locator('[data-gk-id="panel-files"]').count()) === 1, "Files' button");
    expect(await page.locator('[data-gk-id="panel-changes"]').count()).toBe(0);
    // Turned on, it shows beside the terminals.
    await until(async () => (await page.locator('[data-node="panel"]').count()) === 1 && (await page.locator('[data-gk-id="files"]').isVisible()), "the Files panel");
    await id(page, "w-panel-changes").click();
    expect(await e2e(page, `s.herdr.shared("workspace.panels")`)).toEqual(["files", "changes"]);
    await until(async () => (await page.locator('[data-gk-id="changes"]').isVisible().catch(() => false)), "the Changes panel");
    await until(async () => (await page.locator('[data-gk-id="panel-files"], [data-gk-id="panel-changes"]').count()) === 2, "both buttons");
    // Off again: the panel shown goes, its button too.
    await id(page, "w-panel-changes").click();
    await id(page, "w-panel-files").click();
    await until(async () => (await page.locator('[data-node="panel"]').count()) === 0, "the panel hidden");
    await until(async () => (await page.locator('[data-gk-id="panel-files"], [data-gk-id="panel-changes"]').count()) === 0, "no buttons");
    await page.keyboard.press("Escape");
    await until(async () => (await w.count()) === 0, "the welcome closes");
  }, 60_000);

  test("no page errors, CSP violations, frame errors or missing kit methods", async () => {
    expect(await e2e(page, "s.errors()")).toEqual([]);
    expect(await e2e(page, "s.missing()")).toEqual([]);
    expect(problems).toEqual([]);
  });
});
