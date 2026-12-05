// The herdr module's window (src/herdr/window.ts) end to end: the in-app
// core with two testsshd machines, two screens (two windows, each with its
// own HcConnection and app home) sharing each machine's herdr-app document.
// A command on one screen changes the document on its machine; the other
// screen sees it. Also the window.rs tests that need no window.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { startCore, memoryStorage, type InAppCore } from "../../src/core/index.ts";
import { AppHome, memoryKeyValue } from "../../src/herdr/apphome.ts";
import { CoreError, coreOver, type Core } from "../../src/herdr/core.ts";
import { hc } from "../../src/herdr/hc-cli.ts";
import { Model, Tab } from "../../src/herdr/model.ts";
import { AppWindow, FOLDER_FALLBACK_MS, adoptLayouts, adoptable, folderBusy, folderRecheck, killTargets, newSpaceMachine, runFollowingFolder } from "../../src/herdr/window.ts";
import { within } from "../support.ts";
import { startMachines, type Machines } from "../core/machines-ssh.ts";

const STEP = 20_000;

async function until<T>(probe: () => T | undefined | false | null | Promise<T | undefined | false | null>, what: string, ms = STEP): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false && v !== null) return v as T;
    if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("window.rs tests", () => {
  test("a folder is asked again only when its answer could have changed", () => {
    const now = 1_000_000;
    const checked = (busy: boolean, repo: boolean, ago: number) => ({ at: now - ago, cwd: "/src", busy, repo });
    const later = FOLDER_FALLBACK_MS + 1_000;
    expect(folderRecheck(undefined, "/src", false, false, now)).toBe(true); // never asked
    expect(folderRecheck(checked(false, true, 0), "/src", false, true, now)).toBe(false); // nothing happened
    expect(folderRecheck(checked(false, true, 0), "/elsewhere", false, false, now)).toBe(true); // it moved
    expect(folderRecheck(checked(true, true, 0), "/src", false, false, now)).toBe(true); // a command or turn ended
    expect(folderRecheck(checked(false, true, 0), "/src", true, true, now)).toBe(false); // one started
    expect(folderRecheck(checked(false, true, later), "/src", false, true, now)).toBe(true); // a repo, a minute on, in front
    expect(folderRecheck(checked(false, true, later), "/src", false, false, now)).toBe(false); // not while the window is behind
    expect(folderRecheck(checked(false, false, later), "/src", false, true, now)).toBe(false); // not a repo: never on a timer
  });

  test("busy is an agent working or a program in front of the shell", () => {
    const rec = (status: string, shell: boolean, agent: boolean) => ({ status, program: { shell, agent } });
    expect(folderBusy(rec("working", false, true))).toBe(true);
    expect(folderBusy(rec("done", false, true))).toBe(false);
    expect(folderBusy(rec("", false, false))).toBe(true);
    expect(folderBusy(rec("", true, false))).toBe(false);
  });

  test("new spaces follow the person's active machine but keep explicit targets", () => {
    const model = new Model();
    expect(newSpaceMachine({}, true, model)).toBeNull();
    model.addSpace("remote", "", "", Tab.new("tab", "", "pane", "second/t1"));
    model.space("remote")!.machine = "second";
    for (const args of [{}, { machine: null }]) {
      expect(newSpaceMachine(args, true, model)).toBe("second");
      expect(newSpaceMachine(args, false, model)).toBeNull();
    }
    for (const person of [true, false]) {
      expect(newSpaceMachine({ machine: "other" }, person, model)).toBe("other");
      expect(newSpaceMachine({ machine: "" }, person, model)).toBeNull();
    }
    model.addSpace("local", "", "", Tab.new("local-tab", "", "local-pane", "t1"));
    expect(newSpaceMachine({}, true, model)).toBeNull();
    model.active = "remote";
    expect(newSpaceMachine({}, true, model)).toBe("second");
  });

  test("terminal folders retry only definite spawn failures in home", async () => {
    const failed = (message: string) => new CoreError(message, "spawn_failed");
    const folders: (string | null)[] = [];
    const home = "/home/me";
    let r = await runFollowingFolder("deleted", true, null, home, async (f) => {
      folders.push(f);
      if (f === "deleted") throw failed("invalid directory");
      return "t2";
    });
    expect(folders).toEqual(["deleted", home]);
    expect(r).toEqual(["t2", home]);
    r = await runFollowingFolder("/remote/deleted", true, "remote", home, async (f) => {
      if (f !== null) throw failed("invalid directory");
      return "remote/t2";
    });
    expect(r).toEqual(["remote/t2", ""]);
    for (const [follow, folder, message] of [[false, "explicit", "invalid directory"], [true, "", "invalid directory"], [true, "inherited", "the holder did not answer"]] as const) {
      let calls = 0;
      await expect(runFollowingFolder(folder, follow, null, home, async () => {
        calls++;
        throw failed(message);
      })).rejects.toThrow();
      expect(calls).toBe(1);
    }
    let calls = 0;
    await expect(runFollowingFolder("inherited", true, null, home, async () => {
      calls++;
      throw new Error("lost the core");
    })).rejects.toThrow();
    expect(calls).toBe(1);
    calls = 0;
    expect(await runFollowingFolder("existing", true, null, home, async () => (calls++, "t1"))).toEqual(["t1", "existing"]);
    expect(calls).toBe(1);
    calls = 0;
    await expect(runFollowingFolder("deleted", true, null, home, async () => {
      calls++;
      throw failed(calls === 1 ? "first" : "second");
    })).rejects.toThrow("second");
    expect(calls).toBe(2);
  });

  test("kill targets follow sub-agents without a pane or a space label", () => {
    const m = new Model();
    m.addSpace("s", "", "", Tab.new("t", "", "p", "m/t1"));
    m.split("p", "row", "p2", "m/t4");
    const live = new Map<string, any>([
      ["m/t1", {}],
      ["m/t2", { parent: "m/t1" }],
      ["m/t3", { parent: "m/t2" }],
      ["m/t4", { parent: "m/t1" }],
      ["m/t5", { parent: "m/t1", labels: { "herdr.space": "s" } }],
      ["m/t6", { parent: "m/t1", labels: { "herdr.space": "" } }],
    ]);
    expect(killTargets(["m/t1"], m, live, () => true).sort()).toEqual(["m/t1", "m/t2", "m/t3", "m/t6"]);
    expect(killTargets(["m/t1"], m, live, (a) => a !== "m/t2").sort()).toEqual(["m/t1", "m/t6"]);
  });

  test("adoption makes the same layout on every screen", () => {
    const record = { state: "live", labels: { "herdr.space": "sp1", "herdr.tab": "tb1" } };
    expect(adoptable(record, "m/sp1", "m/tb1", "m")).toBe(true);
    expect(adoptable(record, "m/sp1", null, "m")).toBe(false);
    expect(adoptable({ ...record, state: "finished" }, "m/sp1", "m/tb1", "m")).toBe(false);
    const make = (order: [string, string, string | null][]) => {
      const m = new Model();
      adoptLayouts(m, order, () => "/w");
      return JSON.stringify(m.spaces.map((s) => [s.id, s.tabs.map((t) => t.root)]));
    };
    const batch: [string, string, string | null][] = [["m/t2", "m/sp1", "m/tb1"], ["m/t1", "m/sp1", "m/tb1"], ["m/t3", "m/sp1", null]];
    expect(make(batch)).toBe(make([...batch].reverse()));
    const m = new Model();
    adoptLayouts(m, batch, () => "/w");
    expect(m.space("m/sp1")!.machine).toBe("m");
    expect(m.space("m/sp1")!.tabs.map((t) => t.id)).toEqual(["m/tb1", "m/adopt:tb:t3"]);
    expect(m.paneOf("m/t1")).toBe("m/adopt:p:t1");
  });
});

describe("two screens over the in-app core with two machines", () => {
  let ms: Machines;
  let core: InAppCore;
  const conns: HcConnection[] = [];
  const screens: { w: AppWindow; home: AppHome; overlays: [string, any][]; changed: string[] }[] = [];

  async function screen(hooks: { terminalRunning?(address: string): void } = {}) {
    const conn = await within(HcConnection.open(core.connect()), STEP, "hello");
    conns.push(conn);
    const home = new AppHome(memoryKeyValue());
    const overlays: [string, any][] = [];
    const changed: string[] = [];
    const w = new AppWindow({ core: coreOver(conn), home, tickMs: 50, hooks: { openOverlay: (id, spec) => overlays.push([id, spec]), changed: (k) => changed.push(k), modJson: (n) => (["machine-add", "confirm", "sheet-side"].includes(n) ? { overlay: { kind: "dialog", width: 560 } } : null), ...hooks } });
    const s = { w, home, overlays, changed };
    screens.push(s);
    w.start();
    return s;
  }

  beforeAll(async () => {
    ms = await startMachines();
    // This computer's terminals run a stand-in for the app's shell: a prompt that echoes.
    const spawn = (_spec: unknown, io: { output(b: Uint8Array): void; exit(c: number | null, s: number | null): void }) => {
      queueMicrotask(() => io.output(new TextEncoder().encode("~ $ ")));
      return { input: (b: Uint8Array) => io.output(b), resize: () => {}, kill: () => {} };
    };
    core = await startCore({ storage: memoryStorage(), openLink: ms.openLink, name: "Test Chromebook", log: () => {}, spawn, home: "/home/herdr-chromeos" });
  }, 60_000);
  afterAll(async () => {
    for (const s of screens) s.w.stop();
    for (const c of conns) c.close();
    await core?.stop();
    await ms?.stop();
  });

  /** A space on this computer, made and closed: no later test sees it. */
  async function onThisComputer(a: (typeof screens)[number], script = false) {
    const made = script ? await a.w.runScript("space.new") : await a.w.run("space.new");
    expect(made.error).toBeUndefined();
    expect(made.terminal).toMatch(/^t\d+$/);
    expect(a.w.value("spaces").find((s: any) => s.id === made.space).machine).toBeNull();
    expect(await a.w.run("space.close", { id: made.space, confirmed: true })).toMatchObject({ ok: true });
    await a.w.idle();
  }

  test("with no machine, a new space goes on this computer, as herdr-app's does", async () => {
    const a = await screen();
    await until(() => JSON.stringify(a.w.value("machines")) === JSON.stringify([{ name: null, layout: "ready" }]), "this computer ready");
    await onThisComputer(a);
    await onThisComputer(a, true);
  });

  test("hc machine add through the mods' hc(): both machines connect and show as ready", async () => {
    const a = screens[0]!;
    const [f1, f2] = ms.fixtures;
    const added = await hc(a.w.core, ["machine", "add", f1.address, "--name", "m1", "--json"]);
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ name: "m1" });
    expect((await hc(a.w.core, ["machine", "add", f2.address, "--name", "m2", "--json"])).code).toBe(0);
    const again = await hc(a.w.core, ["machine", "add", f1.address, "--json"]);
    expect(again.code).toBe(1);
    expect(JSON.parse(again.stdout).error.kind).toBe("already_added");
    const ls = JSON.parse((await hc(a.w.core, ["machine", "ls", "--json"])).stdout);
    expect(ls.machines.map((m: any) => m.name)).toEqual(["m1", "m2"]);
    expect((await hc(a.w.core, ["status"])).code).toBe(2);
    await until(
      () => JSON.stringify(a.w.value("machines")) === JSON.stringify([{ name: null, layout: "ready" }, { name: "m1", layout: "ready" }, { name: "m2", layout: "ready" }]),
      "both ready",
    );
  });

  test("with two machines and no space shown, a new space still goes on this computer", async () => {
    await onThisComputer(screens[0]!);
  });

  test("space.new on m1 writes m1's document; a second screen shows it", async () => {
    const a = screens[0]!;
    const made = await a.w.run("space.new", { machine: "m1", name: "work" });
    expect(made.error).toBeUndefined();
    expect(made.space).toMatch(/^m1\/sp[0-9a-f]{32}$/);
    expect(made.terminal).toMatch(/^m1\/t\d+$/);
    await a.w.idle();
    const doc = await a.w.core.call("doc.get", { name: "herdr-app", on: "m1" });
    expect(doc.value.spaces.map((s: any) => [s.id, s.name])).toEqual([[made.space.slice(3), "work"]]);
    expect(doc.value.spaces[0].tabs[0].root.children[0].content.terminal).toBe(made.terminal.slice(3));
    const b = await screen();
    const spaces = await until(() => (b.w.value("spaces")?.length ? b.w.value("spaces") : null), "the other screen's spaces");
    expect(spaces.map((s: any) => [s.id, s.name, s.machine, s.tabs.length])).toEqual([[made.space, "work", "m1", 1]]);
    const panes = await until(() => b.w.value("panes")?.length && b.w.value("panes"), "panes");
    expect(panes[0]).toMatchObject({ terminal: made.terminal, tab: made.tab });
    // The terminal was started with the labels that place it.
    const rec = await a.w.core.call("terminal.get", { terminal: made.terminal });
    expect(rec.labels).toMatchObject({ "herdr.space": made.space.slice(3), "herdr.tab": made.tab.slice(3), "herdr.seen": "0" });
    await until(async () => (await a.w.core.call("terminal.get", { terminal: made.terminal })).labels.where === "work / 1", "where label");
  });

  test("each tick offers the terminals the core lists as running to the page, which reattaches its lost views (window.rs:2576-2579)", async () => {
    const terminal = screens[0]!.w.value("panes")[0].terminal as string;
    const running: string[] = [];
    const c = await screen({ terminalRunning: (a) => running.push(a) });
    await until(() => running.includes(terminal), "the terminal offered");
    const n = running.filter((a) => a === terminal).length;
    // Again on later ticks, not only when the list changes: a view whose attach failed is retried.
    await until(() => running.filter((a) => a === terminal).length > n + 1, "offered again");
    c.w.stop();
    screens.splice(screens.indexOf(c), 1);
  });

  test("an unnamed space is called after its first terminal's checkout, as git says on its machine", async () => {
    const a = screens[0]!;
    const repo = Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "--show-toplevel"]).stdout.toString().trim();
    const made = await a.w.run("space.new", { machine: "m1", folder: `${repo}/tests/herdr` });
    expect(made.error).toBeUndefined();
    const name = repo.split("/").at(-1);
    await until(() => a.w.value("spaces")?.find((s: any) => s.id === made.space)?.name === name, `the space called ${name}`);
    await until(async () => (await a.w.core.call("terminal.get", { terminal: made.terminal })).labels.where === `${name} / 1`, "where label");
    await a.w.run("space.close", { id: made.space, confirmed: true });
    await a.w.idle();
  });

  test("a new space follows the shown space's machine; tabs, splits and renames reach the other screen", async () => {
    const [a, b] = [screens[0]!, screens[1]!];
    const space = a.w.value("spaces")[0].id;
    const tab = await a.w.run("tab.new", { name: "logs" });
    expect(tab.space).toBe(space);
    const split = await a.w.run("pane.split", { direction: "right" });
    expect(split.terminal).toMatch(/^m1\//);
    expect(await a.w.run("tab.rename", { id: tab.tab, name: "build" })).toEqual({ ok: true });
    await a.w.idle();
    const seen = await until(() => {
      const s = b.w.value("spaces")?.[0];
      return s?.tabs.length === 2 && s.tabs[1].name === "build" && s.tabs[1].panes === 2 ? s : null;
    }, "tabs on the other screen");
    expect(seen.tabs.map((t: any) => t.name)).toEqual(["1", "build"]);
    // The shown tab is each screen's own.
    expect(a.w.value("spaces")[0].tabs[1].active).toBe(true);
    expect(seen.tabs[0].active).toBe(true);
    const next = await a.w.run("space.new");
    expect(next.space).toMatch(/^m1\//);
  });

  test("a person's space.close asks first; confirmed, it ends the space on every screen", async () => {
    const [a, b] = [screens[0]!, screens[1]!];
    const last = a.w.value("spaces").at(-1);
    expect(await a.w.run("space.close", { id: last.id })).toEqual({ ok: true });
    const [, dialog] = a.overlays.at(-1)!;
    expect(dialog).toEqual({ mod: "confirm", kind: "dialog", width: 380, props: { title: "Close space?", detail: `${last.name} — 1 tabs, 1 terminals`, command: { name: "space.close", args: { id: last.id, confirmed: true } } } });
    expect((await a.w.runScript("space.close", { id: last.id })).error).toBe("space.close ends its terminals: pass confirmed: true");
    expect(await a.w.run("space.close", { id: last.id, confirmed: true })).toEqual({ ok: true });
    await until(() => b.w.value("spaces")?.length === 1 && a.w.value("spaces")?.length === 1, "one space left on both");
  });

  test("concurrent edits: the later writer re-reads and takes the other screen's version", async () => {
    const [a, b] = [screens[0]!, screens[1]!];
    await until(() => b.w.value("spaces")?.[0]?.tabs.length === 2, "b caught up");
    const id = a.w.value("spaces")[0].id;
    await Promise.all([a.w.run("space.rename", { id, name: "from-a" }), b.w.run("space.rename", { id, name: "from-b" })]);
    await a.w.idle();
    await b.w.idle();
    const name = await until(async () => {
      const [x, y] = [a.w.value("spaces")[0].name, b.w.value("spaces")[0].name];
      const doc = await a.w.core.call("doc.get", { name: "herdr-app", on: "m1" });
      return x === y && doc.value.spaces[0].name === x ? x : null;
    }, "both screens agree");
    expect(["from-a", "from-b"]).toContain(name);
  });

  test("errors: unknown commands and arguments, missing ones, a machine that isn't there", async () => {
    const a = screens[0]!;
    expect(AppWindow.check("tab.close", { tab: "x" })).toBe("tab.close: unknown argument(s): tab; valid arguments: id, confirmed");
    expect((await a.w.runScript("nope.cmd")).error).toBe('unknown command "nope.cmd": see `herdr-app commands`; a mod\'s are <mod>.<command> and need the mod loaded');
    expect((await a.w.runScript("space.move", { id: " ", index: 1 })).error).toBe("space.move needs id");
    expect((await a.w.runScript("space.new", { machine: "ghost" })).error).toBe("Herdr has no machine called ghost. See hc machine ls; machines added with --temp stay out of Herdr.");
    expect((await a.w.runScript("tab.select:9")).error).toBe("no such tab");
    const toasts = a.overlays.length;
    await a.w.run("tab.select", { index: 9 });
    expect(a.overlays.at(-1)).toEqual([expect.stringMatching(/^o\d+$/), { kind: "toast", notification: { title: "tab.select failed", body: "no such tab", level: "error" } }]);
    expect(a.overlays.length).toBe(toasts + 1);
  });

  test("view.json keeps this screen's choices; layout commands change layout()", async () => {
    const a = screens[0]!;
    await a.w.run("layout.hide", { id: "sidebar" });
    expect(a.w.value("layout").children.find((n: any) => n.id === "sidebar")?.hidden).toBe(true);
    expect(JSON.parse(a.home.read("layouts/.state/main.json")!)).toEqual({ nodes: { sidebar: { hidden: true } } });
    expect((await a.w.runScript("layout.select", { stack: "nope", child: "x" })).error).toBe('no stack "nope" with a child "x"');
    await a.w.run("layout.show", { id: "sidebar" });
    const view = JSON.parse(a.home.read("view.json")!);
    expect(view.active).toBe(a.w.value("spaces")[0].id);
  });
});
