// This computer's terminals in the in-app core (src/core/local.ts), with
// Doriterm's HcConnection as the client and a scripted program in place of
// the app's shell.

import { afterEach, describe, expect, test } from "bun:test";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import { memoryStorage, startCore, type InAppCore, type ProgramIo, type ProgramSpec, type Saved } from "../../src/core/index.ts";
import { FAST, eventually } from "./support.ts";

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

async function setup(saved: Saved = {}) {
  const programs = new Programs();
  const storage = memoryStorage({ core: { id: "c0ffee00c0ffee00c0ffee00c0ffee00", name: "here" }, ...saved });
  const core = await startCore({ storage, openLink: async () => Promise.reject(new Error("no machines")), name: "here", timing: FAST, log: () => {}, spawn: programs.spawn, home: "/home/herdr-chromeos" });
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
  test("run, list, attach, type, read, and the end", async () => {
    const { hc, programs, core } = await setup();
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
    stream.write("cd /mnt/My Photos\r");
    await eventually(() => events.some((e) => e.type === "foreground" && e.terminal === "t1"), 3000, "the foreground event");
    expect(events.find((e) => e.type === "foreground")!.data).toMatchObject({ pid: 0, name: "sh", argv: ["sh"], cwd: "/mnt/My Photos" });
    const [rec] = (await hc.call("terminal.list", {})).terminals;
    expect(rec.foreground.cwd).toBe("/mnt/My Photos");
    // The same folder again says nothing.
    stream.write("cd /mnt/My Photos\r");
    stream.write("cd /home\r");
    await eventually(() => events.filter((e) => e.type === "foreground").length === 2, 3000, "the second move");
    expect(events.filter((e) => e.type === "foreground").map((e) => e.data.cwd)).toEqual(["/mnt/My Photos", "/home"]);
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
