// herdr-core's wire.rs tests (wire.rs:359-538), ported.

import { describe, expect, test } from "bun:test";
import { CHUNK, CLOSE, DATA, FrameError, FrameReader, HEADER, MAX_CONTROL, MAX_PENDING, Outbox, RESIZE, SIZE_CONTROL, WINDOW, encode } from "../../src/core/wire.ts";

const b = (s: string) => new TextEncoder().encode(s);
const fill = (n: number, c: number) => new Uint8Array(n).fill(c);
const body = (f: Uint8Array) => f.subarray(HEADER);
const drain = (out: Outbox) => {
  while (out.nextFrame()) {
    /* sent */
  }
};

describe("wire.rs", () => {
  test("resize replaces stalled and partially sent paints atomically", () => {
    const out = new Outbox();
    out.open(1);
    out.data(1, fill(WINDOW + 10, 97));
    drain(out);
    out.repaint(1, RESIZE, new Uint8Array([80, 0, 24, 0]));
    out.data(1, b("paint A"));
    out.repaint(1, RESIZE, new Uint8Array([90, 0, 30, 0]));
    out.data(1, fill(CHUNK * 2, 98));
    expect(out.nextFrame()).toBeUndefined(); // no size transition ahead of stalled DATA
    out.credit(1, CHUNK);
    const size = out.nextFrame()!;
    expect(size[4]).toBe(RESIZE);
    expect([...body(size)]).toEqual([90, 0, 30, 0]);
    expect(out.nextFrame()![4]).toBe(DATA);
    out.repaint(1, RESIZE, new Uint8Array([100, 0, 40, 0]));
    expect(out.data(1, new Uint8Array(MAX_PENDING + 1))).toBe(false);
    out.data(1, b("\x18latest"));
    expect(out.nextFrame()).toBeUndefined();
    out.credit(1, 100);
    const latest = out.nextFrame()!;
    expect(latest[4]).toBe(RESIZE);
    expect([...body(latest)]).toEqual([100, 0, 40, 0]);
    expect(body(out.nextFrame()!)).toEqual(b("\x18latest"));
    expect(out.nextFrame()).toBeUndefined();
  });

  test("size control keeps transitions between data and sends on silence", () => {
    const out = new Outbox();
    out.open(1);
    out.data(1, b("old"));
    out.sizeMarker(1, SIZE_CONTROL, new Uint8Array([80, 0, 24, 0, 1]));
    out.data(1, b("new"));
    out.sizeMarker(1, SIZE_CONTROL, new Uint8Array([80, 0, 24, 0, 0]));
    out.finish(1);
    for (const [kind, payload] of [
      [DATA, b("old")],
      [SIZE_CONTROL, new Uint8Array([80, 0, 24, 0, 1])],
      [DATA, b("new")],
      [SIZE_CONTROL, new Uint8Array([80, 0, 24, 0, 0])],
      [CLOSE, new Uint8Array()],
    ] as const) {
      const f = out.nextFrame()!;
      expect([f[4], [...body(f)]]).toEqual([kind, [...payload]]);
    }
  });

  test("a relay keeps charged bytes before their resize boundary", () => {
    const out = new Outbox();
    out.open(1);
    out.data(1, fill(WINDOW + 10, 97));
    drain(out);
    out.sizeMarker(1, RESIZE, new Uint8Array([90, 0, 30, 0]));
    out.data(1, b("paint"));
    expect(out.queued(1)).toBe(15); // upstream bytes must not lose their eventual CREDIT
    expect(out.nextFrame()).toBeUndefined();
    out.credit(1, 15);
    expect(body(out.nextFrame()!)).toEqual(fill(10, 97));
    expect(out.nextFrame()![4]).toBe(RESIZE);
    expect(body(out.nextFrame()!)).toEqual(b("paint"));
    expect(out.nextFrame()).toBeUndefined();
  });

  test("an attach stream waits for its reply before announcing the grid", () => {
    const out = new Outbox();
    out.openPaused(1);
    out.repaint(1, RESIZE, new Uint8Array([80, 0, 24, 0]));
    out.data(1, b("paint"));
    expect(out.nextFrame()).toBeUndefined();
    out.control(encode(0, DATA, b("attach reply")));
    out.resume(1);
    expect(body(out.nextFrame()!)).toEqual(b("attach reply"));
    expect(out.nextFrame()![4]).toBe(RESIZE);
    expect(out.nextFrame()![4]).toBe(DATA);
  });

  test("a paused stream that is finishing does not close before its reply", () => {
    const out = new Outbox();
    out.openPaused(1);
    out.finish(1, b("{}"));
    expect(out.nextFrame()).toBeUndefined();
    out.resume(1);
    expect(out.nextFrame()![4]).toBe(CLOSE);
  });

  test("round trips and rejects oversized frames", () => {
    const frame = encode(7, DATA, b("hi"));
    const [f] = new FrameReader().push(frame);
    expect([f!.channel, f!.kind, f!.payload]).toEqual([7, DATA, b("hi")]);
    const huge = new Uint8Array(HEADER);
    new DataView(huge.buffer).setUint32(5, 0xffffffff, true);
    expect(() => new FrameReader().push(huge)).toThrow(FrameError);
    // A frame split anywhere still reads whole.
    const r = new FrameReader();
    expect(r.push(frame.subarray(0, 4))).toEqual([]);
    expect(r.push(frame.subarray(4)).map((x) => x.payload)).toEqual([b("hi")]);
  });

  test("replies past the cap drop everything and take nothing more", () => {
    const out = new Outbox();
    out.control(new Uint8Array(MAX_CONTROL / 2));
    expect(out.nextFrame()).toBeDefined(); // what is sent stops counting
    out.control(new Uint8Array(MAX_CONTROL / 2));
    out.control(new Uint8Array(MAX_CONTROL / 2));
    expect(out.overflowed).toBe(false);
    out.control(new Uint8Array(1));
    out.control(new Uint8Array(1));
    expect(out.overflowed).toBe(true);
    expect(out.nextFrame()).toBeUndefined();
  });

  test("a program that ends still delivers its last output first", () => {
    const out = new Outbox();
    out.open(1);
    expect(out.data(1, fill(WINDOW, 97))).toBe(true);
    expect(out.data(1, b("FINAL"))).toBe(true);
    out.finish(1, b("{}"));
    const kinds = () => {
      const all: [number, number][] = [];
      for (let f = out.nextFrame(); f; f = out.nextFrame()) all.push([f[4]!, f.byteLength - HEADER]);
      return all;
    };
    expect(kinds().every(([k]) => k === DATA)).toBe(true); // no CLOSE while output waits for credit
    out.credit(1, 5);
    expect(kinds()).toEqual([
      [DATA, 5],
      [CLOSE, 2],
    ]);
  });

  test("a line stream that falls behind still delivers whole lines", () => {
    const out = new Outbox();
    out.open(1);
    const line = new Uint8Array(100).fill(120);
    line[99] = 10;
    let overflowed = false;
    const sent: number[] = [];
    for (let i = 0; i < MAX_PENDING / line.length + 10_000; i++) {
      if (!out.dataLines(1, line)) {
        overflowed = out.data(1, b("MISSED\n"));
        break;
      }
      for (let f = out.nextFrame(); f; f = out.nextFrame()) sent.push(...body(f));
    }
    expect(overflowed).toBe(true);
    out.credit(1, Number.MAX_SAFE_INTEGER / 2);
    for (let f = out.nextFrame(); f; f = out.nextFrame()) for (const x of body(f)) sent.push(x);
    const text = new TextDecoder().decode(new Uint8Array(sent));
    expect(text.endsWith("MISSED\n")).toBe(true);
    expect(text.split("\n").slice(0, -1).every((l) => l === "MISSED" || l.length === 99)).toBe(true); // a line was cut
  });

  test("a stalled stream never blocks control or other streams", () => {
    const out = new Outbox();
    out.open(1);
    out.open(2);
    expect(out.data(1, fill(WINDOW * 2, 97))).toBe(true);
    let sent = 0;
    for (let f = out.nextFrame(); f; f = out.nextFrame()) sent += f.byteLength - HEADER;
    expect(sent).toBe(WINDOW);
    out.control(encode(0, DATA, b("reply")));
    expect(out.data(2, b("other viewer"))).toBe(true);
    expect(body(out.nextFrame()!)).toEqual(b("reply"));
    expect(body(out.nextFrame()!)).toEqual(b("other viewer"));
    expect(out.nextFrame()).toBeUndefined();
    // Streams take turns rather than one starving the other.
    out.credit(1, 100);
    expect(out.data(2, b("more"))).toBe(true);
    const first = out.nextFrame()!;
    const second = out.nextFrame()!;
    expect([...first.subarray(0, 4)]).not.toEqual([...second.subarray(0, 4)]);
    // Too far behind: the backlog is dropped so the caller can repaint.
    expect(out.data(1, fill(MAX_PENDING, 98))).toBe(false);
  });
});
