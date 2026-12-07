// This computer's terminals in the in-app core (src/core/local.ts), with
// Doriterm's HcConnection as the client and a scripted program in place of
// the app's shell.

import { afterEach, describe, expect, test } from "bun:test";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { memoryStorage, startCore, type InAppCore, type ProgramIo, type ProgramSpec, type Saved, type ScreenLoader } from "../../src/core/index.ts";
import { FAST, eventually } from "./support.ts";
import { EnginePool } from "../../upstream/doriterm/packages/ghostty-wasm/src/engine-pool.ts";
import { loadGhosttyWasm, type GhosttyCore } from "../../upstream/doriterm/packages/ghostty-wasm/node_modules/@wterm/ghostty/dist/index.js";
import { SCREEN_HISTORY_BYTES } from "../../src/core/screen.ts";

/** The window's engine, as app/boot.ts gives it to the core, loaded from the file. */
const wasmUrl = new URL("../../upstream/doriterm/packages/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;
const pool = new EnginePool(() => loadGhosttyWasm(wasmUrl));
const screens: ScreenLoader = () => pool.core({ scrollbackLimit: SCREEN_HISTORY_BYTES });

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A program that echoes input as `got <text>`, says its size on `size`, and ends on `exit`. */
class Programs {
  started: Array<{ spec: ProgramSpec; io: ProgramIo; input: string[]; sizes: Array<[number, number]>; killed: boolean }> = [];
  spawn = (spec: ProgramSpec, io: ProgramIo) => {
    if (spec.argv[0] !== "sh") throw new Error(`cannot start ${JSON.stringify(spec.argv[0])}: No such file or directory (os error 2)`);
    const p = { spec, io, input: [] as string[], sizes: [[spec.cols, spec.rows]] as Array<[number, number]>, killed: false };
    this.started.push(p);
    let pending = "";
    queueMicrotask(() => io.output(enc.encode("$ ")));
    return {
      input: (b: Uint8Array) => {
        const text = dec.decode(b);
        p.input.push(text);
        const lines = (pending + text).split("\r");
        pending = lines.pop()!;
        for (const line of lines) {
          if (line === "exit") return io.exit(3, null);
          if (line === "size") io.output(enc.encode(`\r\n${p.sizes.at(-1)!.join("x")}\r\n$ `));
          // As the app's shell says its folder at each prompt (OSC 7).
          else if (line.startsWith("cd ")) io.output(enc.encode(`\r\n\x1b]7;file://herdr-chromeos${encodeURI(line.slice(3))}\x1b\\$ `));
          else io.output(enc.encode(`\r\ngot ${line}\r\n$ `));
        }
      },
      resize: (c: number, r: number) => void p.sizes.push([c, r]),
      kill: () => void (p.killed = true),
    };
  };
}

let cores: InAppCore[] = [];
afterEach(async () => {
  for (const c of cores) await c.stop();
  cores = [];
});

async function setup(saved: Saved = {}, opts: { screens?: ScreenLoader } = {}) {
  const programs = new Programs();
  const storage = memoryStorage({ core: { id: "c0ffee00c0ffee00c0ffee00c0ffee00", name: "here" }, ...saved });
  const core = await startCore({ storage, openLink: async () => Promise.reject(new Error("no machines")), name: "here", timing: FAST, log: () => {}, spawn: programs.spawn, home: "/home/herdr-chromeos", screens: opts.screens });
  cores.push(core);
  const hc = await HcConnection.open(core.connect());
  return { core, hc, programs, storage };
}

function collect(stream: { onData(l: (b: Uint8Array) => void): unknown }): { text(): string } {
  const got: string[] = [];
  stream.onData((b) => got.push(dec.decode(b)));
  return { text: () => got.join("") };
}

describe("This computer's terminals", () => {
  for (const screened of [false, true])
  test(`run, list, attach, type, read, and the end${screened ? ", with screens" : ""}`, async () => {
    const { hc, programs, core } = await setup({}, { screens: screened ? screens : undefined });
    const feed = await hc.subscribe({});
    const events: any[] = [];
    feed.onEvent((e: any) => events.push(e));
    const t = await hc.call("terminal.run", { name: "home", labels: { "herdr.tab": "1" }, keep: true, size: { cols: 100, rows: 30 } });
    expect(t).toMatchObject({ address: "t1", name: "home", state: "live", argv: ["sh"], cwd: "/home/herdr-chromeos", cols: 100, rows: 30, keep: true, labels: { "herdr.tab": "1" } });
    expect(programs.started[0]!.spec.env).toMatchObject({ HC_TERMINAL_ID: "t1", TERM: "xterm-256color" });
    await eventually(() => events.some((e) => e.type === "created" && e.terminal === "t1"));
    const list = await hc.call("terminal.list", {});
    expect(list.terminals.map((r: any) => r.address)).toEqual(["t1"]);
    expect((await hc.call("server.status", {})).live).toBe(1);

    const stream = await hc.attach({ terminal: "t1", cols: 90, rows: 25 });
    const out = collect(stream);
    await eventually(() => out.text().includes("$ "), 3000, "the first paint");
    stream.write("hello\r");
    await eventually(() => out.text().includes("got hello"), 3000, "the echo");
    // The attaching screen leads: its size is the terminal's.
    await eventually(() => programs.started[0]!.sizes.at(-1)!.join("x") === "90x25");
    expect((await hc.call("terminal.get", { terminal: "home" })).cols).toBe(90);
    expect(events.some((e) => e.type === "size" && e.data.cols === 90)).toBe(true);
    stream.resize(120, 40);
    await eventually(() => programs.started[0]!.sizes.at(-1)!.join("x") === "120x40");

    expect((await hc.call("terminal.read", { terminal: "t1" })).text).toContain("got hello");
    await hc.call("terminal.send", { terminal: "t1", text: "again" });
    await eventually(() => out.text().includes("got again"));
    await expect(hc.call("terminal.rm", { terminal: "t1" })).rejects.toMatchObject({ kind: "live", message: "t1 is still running", hint: "kill it first: hc kill t1" });

    const closed = new Promise<any>((r) => stream.onClose((c: any) => r(c)));
    stream.write("exit\r");
    const end = await closed;
    expect(JSON.stringify(end)).toContain("exited");
    const done = await hc.call("terminal.get", { terminal: "t1" });
    expect(done).toMatchObject({ state: "finished", exit_code: 3, reason: "exited" });
    await eventually(() => events.some((e) => e.type === "finished" && e.terminal === "t1"));
    expect((await hc.call("terminal.list", {})).hidden_finished).toBe(1);
    expect((await hc.call("terminal.list", { all: true })).terminals).toHaveLength(1);
    await hc.call("terminal.rm", { terminal: "t1" });
    await eventually(() => events.some((e) => e.type === "removed" && e.terminal === "t1"));
    await expect(hc.call("terminal.get", { terminal: "t1" })).rejects.toMatchObject({ kind: "not_found" });
    expect(core.core.local!.terms.size).toBe(0);
    hc.close();
  });

  test("two screens: both see output, the last active one sets the size", async () => {
    const { hc, core, programs } = await setup();
    const hc2 = await HcConnection.open(core.connect());
    await hc.call("terminal.run", {});
    const a = await hc.attach({ terminal: "t1", cols: 80, rows: 24 });
    const outA = collect(a);
    await eventually(() => programs.started[0]!.sizes.at(-1)!.join("x") === "80x24");
    const b = await hc2.attach({ terminal: "t1", cols: 132, rows: 43 });
    const outB = collect(b);
    await eventually(() => programs.started[0]!.sizes.at(-1)!.join("x") === "132x43");
    a.write("from a\r");
    await eventually(() => outA.text().includes("got from a") && outB.text().includes("got from a"));
    // Typing on the first makes it lead again.
    await eventually(() => programs.started[0]!.sizes.at(-1)!.join("x") === "80x24");
    // The second's first paint replays what was there.
    const c = await hc2.attach({ terminal: "t1", observe: true });
    const outC = collect(c);
    await eventually(() => outC.text().includes("got from a"));
    await c.close();
    await b.close();
    a.write("size\r");
    await eventually(() => outA.text().includes("80x24"));
    await hc.call("terminal.kill", { terminal: "t1" });
    expect(programs.started[0]!.killed).toBe(true);
    expect((await hc.call("terminal.get", { terminal: "t1" })).reason).toBe("killed");
    hc.close();
    hc2.close();
  });

  test("the folder a program says with OSC 7 is its record's foreground cwd, with hc's foreground event", async () => {
    const { hc } = await setup();
    const feed = await hc.subscribe({});
    const events: any[] = [];
    feed.onEvent((e: any) => events.push(e));
    await hc.call("terminal.run", { size: { cols: 80, rows: 24 } });
    const stream = await hc.attach({ terminal: "t1", cols: 80, rows: 24 });
    stream.write("cd /home/herdr-chromeos/My Photos\r");
    await eventually(() => events.some((e) => e.type === "foreground" && e.terminal === "t1"), 3000, "the foreground event");
    expect(events.find((e) => e.type === "foreground")!.data).toMatchObject({ pid: 0, name: "sh", argv: ["sh"], cwd: "/home/herdr-chromeos/My Photos" });
    const [rec] = (await hc.call("terminal.list", {})).terminals;
    expect(rec.foreground.cwd).toBe("/home/herdr-chromeos/My Photos");
    // The same folder again says nothing.
    stream.write("cd /home/herdr-chromeos/My Photos\r");
    stream.write("cd /home\r");
    await eventually(() => events.filter((e) => e.type === "foreground").length === 2, 3000, "the second move");
    expect(events.filter((e) => e.type === "foreground").map((e) => e.data.cwd)).toEqual(["/home/herdr-chromeos/My Photos", "/home"]);
    hc.close();
  });

  test("a program that is not there fails as hc's holder words it", async () => {
    const { hc } = await setup();
    await expect(hc.call("terminal.run", { argv: ["claude"] })).rejects.toMatchObject({
      kind: "spawn_failed",
      message: 'cannot start "claude": No such file or directory (os error 2)',
      hint: "check the program name and cwd",
    });
    expect((await hc.call("terminal.list", { all: true })).terminals).toEqual([]);
    await expect(hc.call("machine.exec", { argv: ["ls"] })).rejects.toMatchObject({ kind: "needs_target", message: "this computer runs terminals only; name a machine with on" });
    hc.close();
  });

  test("kept terminals get a new shell at the next start; others finish", async () => {
    const first = await setup();
    await first.hc.call("terminal.run", { keep: true, name: "kept" });
    await first.hc.call("terminal.run", { name: "gone" });
    first.hc.close();
    await first.core.stop();
    cores = [];
    const saved = first.storage.state;
    expect(saved.terminals!.terminals).toHaveLength(2);

    const second = await setup({ terminals: saved.terminals });
    const all = (await second.hc.call("terminal.list", { all: true })).terminals;
    expect(all.map((r: any) => [r.address, r.name, r.state])).toEqual([
      ["t1", "kept", "live"],
      ["t2", "gone", "finished"],
    ]);
    expect(all[1].reason).toBe("holder_lost");
    expect(second.programs.started).toHaveLength(1);
    const t = await second.hc.call("terminal.run", {});
    expect(t.address).toBe("t3");
    second.hc.close();
  });
});

/** A viewer's terminal: the same engine, painted with what a stream brings. */
async function viewer(cols: number, rows: number, stream: { onData(l: (b: Uint8Array) => void): unknown }) {
  const term = (await pool.core({ scrollbackLines: 5000 })) as GhosttyCore;
  term.init(cols, rows);
  stream.onData((b) => term.writeRaw(b));
  const row = (get: (c: number) => { char: number; chars?: string; width?: number }, n: number) => {
    let s = "";
    for (let c = 0; c < n; c++) {
      const cell = get(c);
      if (cell.width === 0) continue;
      s += cell.chars ?? String.fromCodePoint(cell.char || 32);
    }
    return s.replace(/ +$/, "");
  };
  return {
    term,
    screen: () => Array.from({ length: term.getRows() }, (_, r) => row((c) => term.getCell(r, c), term.getCols())),
    history: () => Array.from({ length: term.getScrollbackCount() }, (_, i) => row((c) => term.getScrollbackCell(term.getScrollbackCount() - 1 - i, c), term.getScrollbackLineLen(term.getScrollbackCount() - 1 - i))),
    cell: (r: number, c: number) => term.getCell(r, c),
    resize: (c: number, r: number) => term.resize(c, r),
  };
}

/** The core's own screen of t1, as rows of text. */
function coreScreen(core: InAppCore): string[] {
  const s = core.core.local!.terms.get(1)!.screen!;
  return Array.from({ length: s.rows }, (_, r) => {
    let t = "";
    for (let c = 0; c < s.cols; c++) {
      const cell = s.core.getCell(r, c);
      if (cell.width === 0) continue;
      t += cell.chars ?? String.fromCodePoint(cell.char || 32);
    }
    return t.replace(/ +$/, "");
  });
}

describe("This computer's screens (the window's ghostty engine)", () => {
  async function started(size = { cols: 40, rows: 10 }) {
    const s = await setup({}, { screens });
    await s.hc.call("terminal.run", { size });
    await eventually(() => s.core.core.local!.terms.get(1)!.screen !== undefined, 3000, "the screen");
    const io = s.programs.started[0]!.io;
    const print = async (text: string) => {
      io.output(enc.encode(text));
      await Promise.resolve();
    };
    return { ...s, io, print };
  }

  test("a full-screen program is painted again on reattach, its primary screen kept behind it", async () => {
    const { hc, core, print } = await started();
    for (let i = 1; i <= 15; i++) await print(`line ${i}\r\n`);
    await print("$ vi notes\r\n");
    // vi: the alternate screen, a frame in color, its cursor, the modes it wants. The switch arrives in two pieces.
    await print("\x1b[?10");
    await print("49h\x1b[H\x1b[2J\x1b[?1h\x1b[?2004h\x1b[?1002h\x1b[?1006h");
    await print("\x1b[1;1H\x1b[7m notes \x1b[0m\x1b[3;5H\x1b[31mred\x1b[0m and \x1b[38;2;10;200;30mgreen\x1b[0m\x1b[10;1H\x1b[1m-- INSERT --\x1b[0m\x1b[3;9H");
    expect(core.core.local!.terms.get(1)!.screen!.alt).toBe(true);

    const s1 = await hc.attach({ terminal: "t1", cols: 40, rows: 10, history: 100 } as any);
    const v = await viewer(40, 10, s1);
    await eventually(() => v.screen()[9] === "-- INSERT --", 3000, "the frame");
    expect(v.term.usingAltScreen()).toBe(true);
    expect(v.screen()).toEqual(coreScreen(core));
    expect(v.screen()[2]).toBe("    red and green");
    expect(v.term.getCursor()).toMatchObject({ row: 2, col: 8 });
    // The program's red is still color 1, so the viewer's theme colors it; truecolor stays truecolor.
    const red = await pool.core({});
    red.init(4, 1);
    red.writeString("\x1b[31mr");
    expect(v.cell(2, 4).fgRgb).toBe(red.getCell(0, 0).fgRgb);
    red.dispose();
    expect(v.cell(2, 12).fgRgb).toBe((10 << 16) | (200 << 8) | 30);
    expect(v.cell(0, 0).flags & 0x20).toBe(0x20);
    expect(v.cell(9, 0).flags & 0x01).toBe(1);
    expect([v.term.cursorKeysApp(), v.term.bracketedPaste(), v.term.mouseTracking(), v.term.mouseEncoding()]).toEqual([true, true, 1002, "sgr"]);

    // vi quits: the viewer's primary screen and history are the ones it hid.
    await print("\x1b[?1049l\x1b[?1l\x1b[?2004l\x1b[?1002l\x1b[?1006l$ ");
    await eventually(() => !v.term.usingAltScreen(), 3000, "the primary screen");
    await eventually(() => v.screen().join("\n") === coreScreen(core).join("\n"), 3000, "the same primary screen");
    expect(v.screen()[8]).toBe("$ vi notes");
    expect(v.history().slice(-2)).toEqual(["line 6", "line 7"]);
    expect(v.term.bracketedPaste()).toBe(false);
    v.term.dispose();
    hc.close();
  });

  for (const mode of [47, 1047, 1049])
  test(`the alternate screen by mode ${mode}: painted on it, the primary screen back after`, async () => {
    const { hc, core, print } = await started({ cols: 30, rows: 4 });
    for (let i = 0; i < 8; i++) await print(`line ${i}\r\n`);
    await print(`\x1b[31mprompt> \x1b[?${mode}h\x1b[2;3HALT\x1b[`);
    const s = await hc.attach({ terminal: "t1", observe: true, cols: 30, rows: 4, history: 3 } as any);
    const v = await viewer(30, 4, s);
    await eventually(() => v.screen()[1] === "  ALT", 3000, "the alternate screen");
    await print(`0m\x1b[?${mode}lafter\r\n`);
    await eventually(() => v.screen().join("\n") === coreScreen(core).join("\n"), 3000, "the primary screen");
    expect(v.history()).toContain("line 3");
    v.term.dispose();
    hc.close();
  });

  test("a viewer with size control keeps soft wraps as wraps", async () => {
    const { hc, core, print } = await started({ cols: 20, rows: 5 });
    await print("y".repeat(30) + "\r\n$ ");
    const s = await hc.attach({ terminal: "t1", cols: 20, rows: 5, size_control: true, history: 10 } as any);
    const v = await viewer(20, 5, s);
    await eventually(() => v.screen().join("\n") === coreScreen(core).join("\n"), 3000, "the screen");
    expect(v.term.getRowMetadata(1)).toMatchObject({ continuesPrevious: true });
    // Widened, the viewer joins the line again, as the core's screen does.
    v.resize(40, 5);
    expect(v.screen()[0]).toBe("$ " + "y".repeat(30));
    v.term.dispose();
    hc.close();
  });

  test("after a resize, a reattach gets the screen at the new size, not the old output", async () => {
    const { hc, core, print, programs } = await started({ cols: 40, rows: 10 });
    const s1 = await hc.attach({ terminal: "t1", cols: 40, rows: 10 });
    await print("short\r\n" + "x".repeat(70) + "\r\n$ ");
    s1.resize(20, 6);
    await eventually(() => programs.started[0]!.sizes.at(-1)!.join("x") === "20x6");
    // A program that redraws at the new size: a status line at the bottom.
    await print("\x1b[6;1H\x1b[2K[20x6]\x1b[5;3H");
    await s1.close();

    const s2 = await hc.attach({ terminal: "t1", cols: 20, rows: 6, history: 50 } as any);
    const v = await viewer(20, 6, s2);
    await eventually(() => v.screen()[5] === "[20x6]", 3000, "the redrawn status line");
    expect(v.screen()).toEqual(coreScreen(core));
    expect(v.term.getCursor()).toMatchObject({ row: 4, col: 2 });
    expect(core.core.local!.terms.get(1)!.screen!.cols).toBe(20);
    // The 70 x's, reflowed by the core's screen to 20 columns.
    expect([...v.history(), ...v.screen()].join("|")).toContain("x".repeat(20) + "|" + "x".repeat(20));
    v.term.dispose();
    hc.close();
  });

  test("history lines: as many as asked for, none by default; read gives the screen and lines above it", async () => {
    const { hc, print } = await started({ cols: 30, rows: 5 });
    for (let i = 1; i <= 40; i++) await print(`n${i}\r\n`);
    await print("$ ");
    const none = await hc.attach({ terminal: "t1", observe: true, cols: 30, rows: 5 } as any);
    const v0 = await viewer(30, 5, none);
    const some = await hc.attach({ terminal: "t1", observe: true, cols: 30, rows: 5, history: 12 } as any);
    const v12 = await viewer(30, 5, some);
    await eventually(() => v0.screen()[4] === "$" && v12.screen()[4] === "$", 3000, "both paints");
    expect(v0.screen()).toEqual(["n37", "n38", "n39", "n40", "$"]);
    expect(v0.history()).toEqual([]);
    expect(v12.history().slice(0, 12)).toEqual(Array.from({ length: 12 }, (_, i) => `n${25 + i}`));
    expect(v12.screen()).toEqual(v0.screen());

    const read = await hc.call("terminal.read", { terminal: "t1", lines: 3 });
    expect(read).toEqual({ text: ["n34", "n35", "n36", "n37", "n38", "n39", "n40", "$"].join("\n"), complete: true, how: "history" });
    expect((await hc.call("terminal.read", { terminal: "t1" })).text).toBe("n37\nn38\nn39\nn40\n$");
    // On the alternate screen, the screen only.
    await print("\x1b[?1049h\x1b[Hfull screen");
    expect(await hc.call("terminal.read", { terminal: "t1", lines: 3 })).toEqual({ text: "full screen", complete: false, how: "screen" });
    v0.term.dispose();
    v12.term.dispose();
    hc.close();
  });

  test("a viewer with resize notifications is painted again after a resize", async () => {
    const { hc, core, print } = await started({ cols: 40, rows: 10 });
    await print("\x1b[?1049h\x1b[2;2Hbox");
    const watch = await hc.attach({ terminal: "t1", observe: true, resize_notifications: true, cols: 40, rows: 10 } as any);
    const v = await viewer(40, 10, watch);
    watch.onResize((s: any) => v.resize(s.cols, s.rows));
    await eventually(() => v.screen()[1] === " box", 3000, "the first paint");
    const typing = await hc.attach({ terminal: "t1", cols: 30, rows: 8 });
    await eventually(() => v.term.getCols() === 30 && v.term.getRows() === 8, 3000, "the new grid");
    await eventually(() => v.screen().join("\n") === coreScreen(core).join("\n"), 3000, "the screen at it");
    expect(v.screen()[1]).toBe(" box");
    await typing.close();
    v.term.dispose();
    hc.close();
  });

  test("the engine is released when the terminal ends, and what it left can be read", async () => {
    let live = 0;
    const counted: ScreenLoader = async () => {
      const c = await screens();
      live++;
      const dispose = c.dispose.bind(c);
      c.dispose = () => {
        live--;
        dispose();
      };
      return c;
    };
    const { hc, core, programs } = await setup({}, { screens: counted });
    await hc.call("terminal.run", { size: { cols: 40, rows: 10 } });
    await eventually(() => core.core.local!.terms.get(1)!.screen !== undefined, 3000, "the screen");
    expect(live).toBe(1);
    const io = programs.started[0]!.io;
    io.output(enc.encode("goodbye\r\n"));
    io.exit(0, null);
    await eventually(() => core.core.local!.terms.get(1)!.record["state"] === "finished");
    expect(core.core.local!.terms.get(1)!.screen).toBeUndefined();
    expect(live).toBe(0);
    // One that ends before its screen is made gives it back as soon as it comes.
    await hc.call("terminal.run", {});
    programs.started[1]!.io.exit(0, null);
    await eventually(() => live === 0 && core.core.local!.terms.get(2)!.record["state"] === "finished");
    await new Promise((r) => setTimeout(r, 50));
    expect(live).toBe(0);
    expect((await hc.call("terminal.read", { terminal: "t1", lines: 10 })).text).toBe("$ goodbye");
    await expect(hc.attach({ terminal: "t1" })).rejects.toMatchObject({ kind: "finished" });
    hc.close();
  });

  test("without the engine, output is replayed", async () => {
    const logs: string[] = [];
    const programs = new Programs();
    const core = await startCore({
      storage: memoryStorage({}),
      openLink: async () => Promise.reject(new Error("no machines")),
      name: "here",
      timing: FAST,
      log: (m) => logs.push(m),
      spawn: programs.spawn,
      screens: () => Promise.reject(new Error("no WebAssembly")),
    });
    cores.push(core);
    const hc = await HcConnection.open(core.connect());
    await hc.call("terminal.run", {});
    await eventually(() => logs.some((l) => l.includes("no WebAssembly")));
    programs.started[0]!.io.output(enc.encode("\x1b[32mplain\x1b[0m\r\n"));
    const out = collect(await hc.attach({ terminal: "t1" }));
    await eventually(() => out.text().includes("\x1b[32mplain"), 3000, "the replay");
    hc.close();
  });
});
