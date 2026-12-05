// herdr-core's remote/tests.rs, ported where the in-app core has the code
// (the peer, Home, grant and notes cases are not ported: neither is the code).

import { describe, expect, test } from "bun:test";
import { subscribe, Filter } from "../../src/core/events.ts";
import { Line, MAX_MIRROR_LINE_BYTES, MAX_MIRROR_TOTAL_BYTES, lostNotice, mirrorEvent, mirrorEvents, mirrorReplace, renameMirror } from "../../src/core/remote.ts";
import { attach, automaticInput, reattach, relayIn, now, type Relayed } from "../../src/core/remote/viewers.ts";
import { RpcError, response } from "../../src/core/rpc.ts";
import { relayKey } from "../../src/core/runtime.ts";
import * as wire from "../../src/core/wire.ts";
import { FakeMachine, bareCore, coreWith, eventually, json, machine, payload, recorder, record, NO_REPLY } from "./support.ts";
import { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";

const flush = () => new Promise((r) => setTimeout(r, 0));
const dec = new TextDecoder();

function relayed(over: Partial<Relayed> & Pick<Relayed, "line" | "conn" | "here" | "there" | "machine">): Relayed {
  return { automaticInput: false, terminal: "t1", params: { terminal: "t1" }, activeAt: now(), sizePending: false, ...over };
}

function openRelayed(conn: wire.Conn, ch: number): void {
  conn.with((out) => {
    out.open(ch);
    out.setRelayed(ch, true);
  });
}

describe("remote/tests.rs", () => {
  test("removing or replacing a machine drops its status poll", async () => {
    for (const replacement of [false, true]) {
      const m = new FakeMachine("a".repeat(32), "away");
      const core = await coreWith([m], { machines: [machine(m.id, "away")], timing: { statusEveryMs: 10 } });
      await m.until(() => m.requests("server.status").length >= 2);
      const line = (core.core.lines.get(m.id) as any).line as Line;
      if (replacement) {
        // A new keep_up replaces the running supervisor.
        await (await HcConnection.open(core.connect())).call("machine.connect", { machine: "away" });
      } else {
        await (await HcConnection.open(core.connect())).call("machine.rm", { machine: "away" });
      }
      if (!replacement) {
        await flush();
        expect(line.closed).toBe(true);
        const polls = m.requests("server.status").length;
        await new Promise((r) => setTimeout(r, 60));
        expect(m.requests("server.status").length).toBe(polls);
      }
      await core.stop();
    }
  });

  test("a send on an already closed line fails without waiting", async () => {
    for (const writerGone of [false, true]) {
      const rec = recorder();
      const line = new Line(rec, {});
      if (writerGone) rec.closed = true;
      else line.close();
      const start = Date.now();
      const sent = line.call("away", "terminal.send", { terminal: "t1", text: "hi" }, 30_000);
      await expect(sent).rejects.toThrow(/lost the line/);
      expect(Date.now() - start).toBeLessThan(200);
      expect(line.pending.size).toBe(0);
    }
  });

  test("automatic input requires support at every hop", () => {
    for (const features of [[], ["automatic_input"]]) {
      const line = new Line(recorder(), { features });
      for (const reply of [{}, { automatic_input: false }, { automatic_input: true }]) {
        expect(automaticInput(line, reply)).toBe(features.length > 0 && (reply as any).automatic_input === true);
      }
    }
  });

  test("automatic input survives relays but not a capability downgrade", async () => {
    for (const [feature, confirmed] of [
      [false, true],
      [true, false],
      [true, true],
    ] as const) {
      const m = machine("remote", "away");
      const core = bareCore([m]);
      const conn = new wire.Conn();
      openRelayed(conn, 7);
      const oldRec = recorder();
      core.relayed.set(relayKey(conn.id, 7), relayed({ automaticInput: true, line: new Line(oldRec, { features: ["automatic_input"] }), there: 9, conn, here: 7, machine: m.id }));
      expect(relayIn(core, conn, 7, wire.AUTOMATIC_INPUT, new Uint8Array([0x1b]))).toBe(true);
      expect(oldRec.take()).toEqual(wire.encode(9, wire.AUTOMATIC_INPUT, new Uint8Array([0x1b])));
      const rec = recorder();
      const line = new Line(rec, { features: feature ? ["automatic_input"] : [] });
      const task = reattach(core, m, line);
      const request = json(rec.take()!);
      line.takeReply({ id: request.id, result: { channel: 10, automatic_input: confirmed } });
      await task;
      if (feature && confirmed) {
        expect(core.relayed.has(relayKey(conn.id, 7))).toBe(true);
        expect(relayIn(core, conn, 7, wire.AUTOMATIC_INPUT, new TextEncoder().encode("[48;24;80t"))).toBe(true);
        expect(rec.take()).toEqual(wire.encode(10, wire.AUTOMATIC_INPUT, "[48;24;80t"));
      } else {
        expect(core.relayed.has(relayKey(conn.id, 7))).toBe(false);
        expect(line.streams.has(10)).toBe(false);
        expect(rec.take()).toEqual(wire.encode(10, wire.CLOSE));
        expect(conn.outbox.nextFrame()![4]).toBe(wire.CLOSE);
      }
    }
  });

  test("detaching a relay drops output waiting for credit", () => {
    const core = bareCore();
    const conn = new wire.Conn();
    openRelayed(conn, 7);
    conn.with((out) => {
      expect(out.data(7, new Uint8Array(wire.WINDOW + 1).fill(120))).toBe(true);
      while (out.nextFrame()) {
        /* sent */
      }
      expect(out.queued(7)).toBe(1);
    });
    const rec = recorder();
    const line = new Line(rec, {});
    line.streams.set(17, { sink: { conn, here: 7 }, remoteCols: undefined, sizeControl: false });
    core.relayed.set(relayKey(conn.id, 7), relayed({ line, there: 17, conn, here: 7, machine: "away" }));
    expect(relayIn(core, conn, 7, wire.CLOSE, new Uint8Array())).toBe(true);
    expect(rec.take()).toEqual(wire.encode(17, wire.CLOSE));
    expect(conn.outbox.nextFrame()).toEqual(wire.encode(7, wire.CLOSE));
    expect(conn.outbox.nextFrame()).toBeUndefined();
    expect(line.streams.has(17)).toBe(false);
    expect(core.relayed.has(relayKey(conn.id, 7))).toBe(false);
  });

  test("reattach applies missed sizes without replaying delivered activity", async () => {
    const m = machine("away", "away");
    const core = bareCore([m]);
    const conn = new wire.Conn();
    const old = new Line(recorder(), {});
    const rec = recorder();
    const line = new Line(rec, {});
    const t = now();
    for (const [ch, activeAt, target, via] of [
      [7, t - 1000, "t1", old],
      [8, t, "t1", old],
      [9, t, "t2", line],
    ] as const) {
      openRelayed(conn, ch);
      core.relayed.set(relayKey(conn.id, ch), relayed({ activeAt, line: via, there: ch, conn, here: ch, machine: m.id, terminal: target, params: { terminal: target, cols: 80, rows: 24 } }));
    }
    const task = reattach(core, m, line);
    const first = json(rec.take()!);
    const size = new Uint8Array([132, 0, 45, 0]);
    expect(relayIn(core, conn, 7, wire.RESIZE, size)).toBe(true);
    line.takeReply({ id: first.id, result: { channel: 17 } });
    await eventually(() => rec.frames.length >= 2);
    expect(rec.take()).toEqual(wire.encode(17, wire.RESIZE, size));
    const second = json(rec.take()!);
    const missed = new Uint8Array([90, 0, 30, 0]);
    expect(relayIn(core, conn, 8, wire.RESIZE, missed)).toBe(true);
    expect(relayIn(core, conn, 7, wire.FOCUS, new Uint8Array([1]))).toBe(true);
    expect(relayIn(core, conn, 9, wire.RESIZE, size)).toBe(true);
    expect(rec.take()).toEqual(wire.encode(17, wire.FOCUS, new Uint8Array([1])));
    expect(rec.take()).toEqual(wire.encode(9, wire.RESIZE, size));
    line.takeReply({ id: second.id, result: { channel: 18 } });
    await task;
    expect(rec.take()).toBeUndefined(); // a newer viewer is already in control and B was never disconnected
    expect(core.relayed.get(relayKey(conn.id, 7))!.params["cols"]).toBe(132);
    expect(core.relayed.get(relayKey(conn.id, 8))!.params["cols"]).toBe(90);
    expect(relayIn(core, conn, 8, wire.FOCUS, new Uint8Array([1]))).toBe(true);
    expect(rec.take()).toEqual(wire.encode(18, wire.RESIZE, missed));
    expect(rec.take()).toEqual(wire.encode(18, wire.FOCUS, new Uint8Array([1])));
  });

  test("reconnect rejects a downgrade before mapping fallback data", async () => {
    for (const feature of ["resize_notifications", "size_control"]) {
      for (const stalled of [false, true]) {
        const rec = recorder();
        const line = new Line(rec, { features: [feature] });
        const conn = new wire.Conn();
        conn.with((out) => {
          out.open(7);
          if (stalled) {
            out.data(7, new Uint8Array(wire.WINDOW).fill(120));
            while (out.nextFrame()) {
              /* sent */
            }
          }
        });
        const call = line.callInto("relay", "terminal.attach", { observe: true, resumed: true, [feature]: true }, { sink: { conn, here: 7 }, required: feature }, 1000);
        const request = json(rec.take()!);
        line.takeReply({ id: request.id, result: { channel: 9, [feature]: false } });
        // Model buffered DATA consumed before the awakened caller can run.
        const s = line.streams.get(9);
        if (s) s.sink.conn.with((out) => void out.data(s.sink.here, new TextEncoder().encode("unsupported fallback paint")));
        await expect(call).rejects.toBeInstanceOf(RpcError);
        expect(conn.outbox.queued(7)).toBe(0); // rejected fallback DATA must not enter the downstream queue
        conn.outbox.close(7);
        expect(conn.outbox.nextFrame()![4]).toBe(wire.CLOSE); // CLOSE must not wait for credit
        expect(conn.outbox.nextFrame()).toBeUndefined();
        expect(line.streams.has(9)).toBe(false); // rejected stream must never be mapped
        expect(rec.take()).toEqual(wire.encode(9, wire.CLOSE));
      }
    }
  });

  test("a failed reattach drains pending data before close", async () => {
    const m = machine("remote", "away");
    const core = bareCore([m]);
    const conn = new wire.Conn();
    conn.with((out) => {
      out.open(7);
      expect(out.data(7, new Uint8Array(wire.WINDOW).fill(120))).toBe(true);
      while (out.nextFrame()) {
        /* sent */
      }
      expect(out.data(7, new TextEncoder().encode("last output before the line dropped"))).toBe(true);
      expect(out.nextFrame()).toBeUndefined();
    });
    const oldRec = recorder();
    oldRec.closed = true; // the viewer survives its old line
    core.relayed.set(relayKey(conn.id, 7), relayed({ automaticInput: true, line: new Line(oldRec, {}), there: 9, conn, here: 7, machine: m.id }));
    const rec = recorder();
    const line = new Line(rec, {});
    const task = reattach(core, m, line);
    const request = json(rec.take()!);
    expect(request.method).toBe("terminal.attach");
    expect(request.params).toMatchObject({ history: 0, resumed: true });
    line.takeReply(response(request.id, { err: RpcError.new("finished", "terminal finished") }));
    await task;
    expect(core.relayed.size).toBe(0);
    conn.outbox.credit(7, wire.WINDOW);
    const data = conn.outbox.nextFrame()!;
    expect(data[4]).toBe(wire.DATA);
    expect(dec.decode(payload(data))).toBe("last output before the line dropped");
    expect(conn.outbox.nextFrame()![4]).toBe(wire.CLOSE);
    expect(conn.outbox.nextFrame()).toBeUndefined();
  });

  test("remote misses and renames keep subscribers on the current machine", () => {
    const m = machine("remote", "rohan");
    const core = bareCore([m]);
    core.events.seq = 7;
    const all = new wire.Conn();
    all.outbox.open(1);
    const filtered = new wire.Conn();
    filtered.outbox.open(1);
    subscribe(core, { filter: new Filter(), conn: all, channel: 1 });
    subscribe(core, { filter: new Filter({ terminal: "t1" }), conn: filtered, channel: 1 });
    const lines = (conn: wire.Conn) => {
      const out: any[] = [];
      for (let f = conn.outbox.nextFrame(); f; f = conn.outbox.nextFrame()) for (const l of dec.decode(payload(f)).split("\n")) if (l) out.push(JSON.parse(l));
      return out;
    };
    const line = new Line(recorder(), {});
    mirrorEvents(core, m, line, new TextEncoder().encode('{"method":"missed","params":{"seq":9999,"terminals":[]}}\n'));
    const missed = lines(all);
    expect(missed.map((l) => [l.method, l.params.seq])).toEqual([["missed", 7]]);
    expect(lines(filtered)).toEqual([]);
    mirrorReplace(core, m, [{ address: "t1", state: "live", status: { state: "working" } }]);
    lines(all);
    const behind = new wire.Conn();
    behind.outbox.open(1);
    expect(behind.outbox.dataLines(1, new Uint8Array(wire.MAX_PENDING).fill(10))).toBe(true);
    subscribe(core, { filter: new Filter({ terminal: "renamed/t1" }), conn: behind, channel: 1 });
    m.name = "renamed";
    renameMirror(core, m.id, "rohan", "renamed");
    behind.outbox.credit(1, Number.MAX_SAFE_INTEGER / 2);
    const snapshot = lines(behind).find((l) => l.method === "missed");
    expect(snapshot.params.terminals[0].address).toBe("renamed/t1");
    const [removed, created] = lines(all);
    expect([removed.params.type, removed.params.terminal]).toEqual(["removed", "rohan/t1"]);
    expect(created.params.terminal).toBe("renamed/t1");
    expect(created.params.data.status.state).toBe("working");
    mirrorEvents(core, m, line, new TextEncoder().encode('{"method":"event","params":{"type":"status","terminal":"t1","data":{"status":{"state":"blocked"}}}}\n'));
    const [status] = lines(all);
    expect(status.params.terminal).toBe("renamed/t1");
    expect(core.mirrors.get(m.id)!.get("renamed/t1")!["status"]).toEqual({ state: "blocked" });
    core.machines = [];
    mirrorEvent(core, m, { type: "doc", data: { name: "app", version: 1 } });
    expect(lines(all)).toEqual([]); // removed machines must not emit doc events
  });

  test("the line lost notice starts with CAN and fits narrow grids", () => {
    expect(lostNotice("rohan", 48)).toBe("\x18\r\x1b[0m\x1b[2K[line to rohan lost; reconnecting...]");
    for (const [cols, text] of [
      [11, "[line lost]"],
      [4, "lost"],
      [1, "!"],
      [0, "!"],
    ] as const) {
      expect(lostNotice("rohan", cols)).toBe(`\x18\r\x1b[0m\x1b[2K${text}`);
    }
  });

  test("frames on a connection or channel that is not relayed are not relayed", () => {
    const core = bareCore();
    const conn = new wire.Conn();
    expect(relayIn(core, conn, 7, wire.CREDIT, wire.u32le(1))).toBe(false);
    conn.with((out) => {
      out.open(1);
      out.setRelayed(1, true);
      out.open(2);
    });
    expect(relayIn(core, conn, 2, wire.CREDIT, wire.u32le(1))).toBe(false);
  });

  test("the mirror takes only a machine's own terminals, within its caps", () => {
    const m = machine("sandbox-id", "sandbox");
    const core = bareCore([m]);
    mirrorReplace(core, m, ["not-an-object", { address: "here/t1", state: "live" }, { address: "other/t2", state: "live" }, { address: "t3", state: "live" }]);
    expect([...core.mirrors.get(m.id)!.keys()]).toEqual(["sandbox/t3"]);
    mirrorEvent(core, m, { type: "created", terminal: "here/t1", data: { address: "here/t1", state: "live" } });
    mirrorEvent(core, m, { type: "created", terminal: "t9", data: [1, 2, 3] });
    mirrorEvent(core, m, { type: "restarted", terminal: "t9", data: "bad" });
    expect([...core.mirrors.get(m.id)!.keys()]).toEqual(["sandbox/t3"]);
    // [hub] The retained-byte budget applies to every machine.
    const big = "x".repeat(600_000);
    for (let i = 10; i < 20; i++) mirrorEvent(core, m, { type: "created", terminal: `t${i}`, data: { address: `t${i}`, title: big } });
    expect(core.mirrorBytes.get(m.id)!).toBeLessThanOrEqual(MAX_MIRROR_TOTAL_BYTES);
    expect(core.mirrors.get(m.id)!.size).toBeLessThan(10);
    expect(mirrorEvents(core, m, new Line(recorder(), {}), new Uint8Array(MAX_MIRROR_LINE_BYTES + 1).fill(120))).toBe(false);
  });
});

describe("lines, supervisors and the relay over scripted machines", () => {
  test("states: unreachable, needs_login with its slow backoff, a different core, needs_update", async () => {
    const m = new FakeMachine("a".repeat(32), "away");
    m.refuse = new Error("dial tcp 127.0.0.1:1: connection refused");
    const core = await coreWith([m], { machines: [machine(m.id, "away")] });
    const hc = await HcConnection.open(core.connect());
    const state = async () => (await hc.call("machine.list")).machines[0];
    const down = await eventually(async () => ((await state()).state === "unreachable" ? state() : undefined));
    expect(down.why).toBe("cannot reach away: dial tcp 127.0.0.1:1: connection refused");
    const since = down.since_ms;
    await new Promise((r) => setTimeout(r, 60));
    expect((await state()).since_ms).toBe(since); // kept while it stays down
    await expect(hc.call("terminal.get", { terminal: "away/t1" })).rejects.toMatchObject({ kind: "unavailable", message: `away is unreachable: ${down.why}` });

    m.refuse = Object.assign(new Error("ssh: unable to authenticate"), { kind: "needs_login" });
    await eventually(async () => (await state()).state === "needs_login");
    await expect(hc.call("terminal.get", { terminal: "away/t1" })).rejects.toMatchObject({ kind: "unavailable", message: "away needs a login typed by a person" });

    // machine.connect dials now, past the login backoff: a different core answers.
    m.refuse = undefined;
    (m as any).id = "b".repeat(32);
    const view = await hc.call("machine.connect", { machine: "away" });
    expect(view.state).toBe("unreachable");
    expect(view.why).toBe(`a different core answers there ("${"b".repeat(32)}")`);
    await core.stop();
  });

  test("an old machine: needs_update, and older-hc errors", async () => {
    const m = new FakeMachine("a".repeat(32), "away");
    m.features = ["framed", "attach", "events"];
    const core = await coreWith([m], { machines: [machine(m.id, "away")] });
    const hc = await HcConnection.open(core.connect());
    await eventually(async () => (await hc.call("machine.list")).machines[0].state === "connected");
    await expect(hc.call("terminal.run", { on: "away" })).rejects.toMatchObject({ kind: "needs_update", message: "away's hc is older and can't pick its own shell" });
    await expect(hc.call("terminal.keys", { terminal: "away/t1", keys: ["enter"] })).rejects.toMatchObject({ kind: "needs_update", message: "away's hc is older and has no terminal.keys" });
    await core.stop();
  });

  test("a dropped line: lost notice, connecting, redial, reattach on the same channel, missed", async () => {
    const m = new FakeMachine("a".repeat(32), "away");
    let channel = 20;
    m.handlers.set("terminal.attach", (p) => ({ channel: ++channel, terminal: record(p.terminal), resize_notifications: false, automatic_input: true, size_control: false }));
    m.handlers.set("terminal.get", (p) => record(p.terminal));
    const core = await coreWith([m], { machines: [machine(m.id, "away")] });
    const hc = await HcConnection.open(core.connect());
    await eventually(async () => (await hc.call("machine.list")).machines[0].state === "connected");
    const feed = await hc.subscribe({});
    const snapshots: any[] = [];
    feed.onSnapshot((s) => snapshots.push(s));
    feed.onEvent(() => {});
    const stream = await hc.attach({ terminal: "away/t1", cols: 30, rows: 10 });
    let text = "";
    stream.onData((b) => (text += dec.decode(b)));
    expect(m.requests("terminal.attach")[0].params).toMatchObject({ terminal: "t1", cols: 30, rows: 10 });
    const first = m.link;
    first.close();
    await eventually(() => text.includes("lost"));
    expect(text).toBe("\x18\r\x1b[0m\x1b[2K[line lost]");
    await eventually(() => m.links.length === 2 && m.requests("terminal.attach").length === 2);
    const again = m.requests("terminal.attach")[1];
    expect(again.params).toMatchObject({ terminal: "t1", history: 0, resumed: true });
    m.send(22, wire.DATA, "back");
    await eventually(() => text.endsWith("back"));
    await eventually(() => snapshots.length > 0); // documents_missed on the new subscription
    // A call waiting while the line was down finds the new one.
    expect((await hc.call("terminal.get", { terminal: "away/t1" })).address).toBe("away/t1");
    await core.stop();
  });

  test("a wait on a lost line waits again on the new line, for what is left of its deadline", async () => {
    const m = new FakeMachine("a".repeat(32), "away");
    let waits = 0;
    m.handlers.set("terminal.wait", () => {
      waits++;
      if (waits === 1) {
        setTimeout(() => m.link.close(), 5);
        return NO_REPLY;
      }
      return { ended: true, status: "idle", turn: 3 };
    });
    const core = await coreWith([m], { machines: [machine(m.id, "away")] });
    const hc = await HcConnection.open(core.connect());
    await eventually(async () => (await hc.call("machine.list")).machines[0].state === "connected");
    expect(await hc.call("terminal.wait", { terminal: "away/t1", timeout: 5 })).toEqual({ ended: true, status: "idle", turn: 3 });
    expect(m.requests("terminal.wait").at(-1).params).toMatchObject({ terminal: "t1", caller: null });
    // route.rs:405: what is left of the whole deadline, machine_timeout included.
    const left = m.requests("terminal.wait").at(-1).params.timeout;
    expect(left).toBeGreaterThan(5);
    expect(left).toBeLessThanOrEqual(5 + core.core.timing.machineTimeoutMs / 1000);
    await core.stop();
  });

  test("a machine's requests are refused, its notes dropped", async () => {
    const m = new FakeMachine("a".repeat(32), "away");
    const core = await coreWith([m], { machines: [machine(m.id, "away")] });
    await m.until(() => m.requests("events.subscribe").length > 0);
    m.send(0, wire.DATA, JSON.stringify({ jsonrpc: "2.0", id: 77, method: "terminal.send", params: { terminal: "t1", text: "x" } }));
    m.send(0, wire.DATA, JSON.stringify({ jsonrpc: "2.0", method: "notes", params: { parent: "t1", text: "x" } }));
    const reply = await m.until(() => m.frames.map((f) => (f.channel === 0 ? JSON.parse(dec.decode(f.payload)) : {})).find((x) => x.id === 77 && x.error));
    expect(reply.error.data.kind).toBe("denied");
    expect(reply.error.message).toBe("away may only reach the terminals here that started its own");
    await core.stop();
  });

  test("attach relays size frames by what the stream negotiated", async () => {
    const m = new FakeMachine("a".repeat(32), "away");
    m.handlers.set("terminal.attach", (p) => ({ channel: 5, terminal: record(p.terminal), resize_notifications: p.resize_notifications === true, automatic_input: false, size_control: false }));
    const core = await coreWith([m], { machines: [machine(m.id, "away")] });
    const conn = new wire.Conn();
    await eventually(() => core.core.lines.get(m.id)?.state === "connected");
    const reply: any = await attach(core.core, conn, core.core.machines[0]!, { terminal: "t1", observe: true, resize_notifications: true, cols: 80, rows: 24 });
    expect(reply).toMatchObject({ channel: 1, resize_notifications: true, size_control: false, automatic_input: false, terminal: { address: "away/t1" } });
    conn.outbox.resume(1);
    m.send(5, wire.SIZE_CONTROL, new Uint8Array([1, 0, 1, 0, 1])); // not negotiated: dropped
    m.send(5, wire.RESIZE, new Uint8Array([100, 0, 40, 0]));
    m.send(5, wire.DATA, "paint");
    await eventually(() => conn.outbox.queued(1) === 5);
    expect(conn.outbox.nextFrame()).toEqual(wire.encode(1, wire.RESIZE, new Uint8Array([100, 0, 40, 0])));
    expect(dec.decode(payload(conn.outbox.nextFrame()!))).toBe("paint");
    await core.stop();
  });
});
